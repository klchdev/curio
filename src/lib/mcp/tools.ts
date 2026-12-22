import { db } from "../../db";
import { games, userGames, gameRecords, users } from "../../db/schema";
import { and, eq, sql } from "drizzle-orm";
import {
  getStats,
  getTasteProfile,
  getActiveSlots,
  getReviewCorpus,
  searchLibrary,
  getGameTimeline,
  getRecommendationCandidates,
  getLatestRecommendations,
  getHistory,
  getFirstPassPick,
  getStoredPlaytime,
  saveImpression,
  setTier,
} from "../queries";
import { getCachedDeepDive } from "../deep-dive-store";
import { queueEntryAnalysis } from "../entry-analysis";
import { isValidTier, isValidVerdict } from "../vocab";
import { errorText } from "../query-errors";
import { t } from "../strings";

/**
 * What Curio shows a model about one person.
 *
 * Everything here is the person's own data, read with the same queries the
 * pages use, so the MCP view can't drift from what the site shows. No tool
 * calls the person's LLM key: the client on the other end is a model already,
 * it reads the journal itself instead of paying twice for someone else's
 * summary of it.
 *
 * Two tools write — a journal entry and a tier — and only into the journal,
 * the same way the impression sheet does.
 */

type Args = Record<string, unknown>;

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
  run: (userId: number, args: Args) => Promise<unknown>;
}

const VERDICTS = ["finished", "endless", "playing", "dropped", "later"];
const TIERS = ["S", "A", "B", "C", "D", "F"];
const RATING_NOTE =
  "rating 1-5 is not a school mark but 'how glad I am I tried it': 1 waste of time, 2 rather not worth it, 3 fine, 4 rather glad, 5 glad I tried it.";

class ToolError extends Error {}

function str(args: Args, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function int(args: Args, key: string, fallback: number, max: number): number {
  const value = Number(args[key]);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), max);
}

const hours = (minutes: number) => Math.round((minutes / 60) * 10) / 10;

/** A game by its Curio id or by part of its title, limited to this person's library and journal. */
async function resolveGame(userId: number, args: Args) {
  const id = Number(args.game_id);
  if (Number.isInteger(id) && id > 0) {
    const row = await db
      .select({ id: games.id, title: games.title })
      .from(games)
      .leftJoin(userGames, and(eq(userGames.gameId, games.id), eq(userGames.userId, userId)))
      .leftJoin(gameRecords, and(eq(gameRecords.gameId, games.id), eq(gameRecords.userId, userId)))
      .where(and(eq(games.id, id), sql`(${userGames.id} is not null or ${gameRecords.id} is not null)`))
      .limit(1)
      .then((rows) => rows[0]);
    if (!row) throw new ToolError(`No game with id ${id} in this library or journal.`);
    return row;
  }

  const title = str(args, "title");
  if (!title) throw new ToolError("Pass game_id or title.");

  const found = await searchLibrary(userId, title);
  if (found.length === 0) throw new ToolError(`Nothing in the library matches "${title}".`);
  const exact = found.find((g) => g.title.toLowerCase() === title.toLowerCase());
  if (!exact && found.length > 1) {
    return {
      ambiguous: found.map((g) => ({ game_id: g.gameId, title: g.title, hours: g.hours })),
    } as const;
  }
  const pick = exact ?? found[0]!;
  return { id: pick.gameId, title: pick.title };
}

export const TOOLS: ToolDef[] = [
  {
    name: "get_overview",
    title: "Overview of the player",
    description:
      "Start here. Library and journal stats, the taste profile (complaints and praise the player repeats across games, with how many games each covers) and the games currently under a roulette contract.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(userId) {
      const [user, stats, taste, active] = await Promise.all([
        db
          .select({ username: users.username, lastLibrarySync: users.lastLibrarySync })
          .from(users)
          .where(eq(users.id, userId))
          .then((rows) => rows[0]),
        getStats(userId),
        getTasteProfile(userId, 40),
        getActiveSlots(userId),
      ]);
      return {
        player: user?.username,
        library_synced_at: user?.lastLibrarySync,
        stats: {
          library_games: stats.totalLibrary,
          journal_games: stats.totalGames,
          unplayed_pool: stats.poolSize,
          finished: stats.finishedCount,
          endless: stats.endlessCount,
          playing: stats.playingCount,
          dropped: stats.droppedCount,
          later: stats.laterCount,
          imported_from_steam: stats.steamCount,
          average_rating: stats.avgRating,
          wall_of_shame: stats.wallOfShame,
        },
        taste_profile: taste.map((tag) => ({ label: tag.label, kind: tag.kind, games: tag.games })),
        active_contracts: active.map((a) => ({
          game_id: a.game.id,
          title: a.game.title,
          started_at: a.slot.startedAt,
          minutes_since_start: Math.max(0, (a.currentPlaytime ?? 0) - a.slot.playtimeOnStart),
        })),
        rating_scale: RATING_NOTE,
      };
    },
  },
  {
    name: "get_journal",
    title: "Journal of played games",
    description:
      "Every game the player has written about: tier, verdict, rating, Steam hours and the full thread of their own entries stamped with the hour they were written at, plus tags extracted from them (+praise / −complaint). Filter to keep the answer short. " +
      RATING_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        verdict: { type: "string", enum: VERDICTS, description: "Only games with this verdict." },
        tier: { type: "string", enum: TIERS, description: "Only games in this tier." },
        title: { type: "string", description: "Only titles containing this text." },
        with_text: { type: "boolean", description: "Include the entries' text (default true)." },
        limit: { type: "integer", description: "At most this many games (default 60, max 400)." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async run(userId, args) {
      const verdict = str(args, "verdict");
      const tier = str(args, "tier");
      const title = str(args, "title")?.toLowerCase();
      const withText = args.with_text !== false;
      const limit = int(args, "limit", 60, 400);

      const corpus = (await getReviewCorpus(userId))
        .filter((g) => !g.isDemo)
        .filter((g) => !verdict || g.verdict === verdict)
        .filter((g) => !tier || g.tier === tier)
        .filter((g) => !title || g.title.toLowerCase().includes(title));

      return {
        total: corpus.length,
        games: corpus.slice(0, limit).map((g) => ({
          title: g.title,
          tier: g.tier,
          verdict: g.verdict,
          rating: g.rating,
          hours: g.elsewhere ? null : g.hours,
          played_elsewhere: g.elsewhere || undefined,
          tags: g.labels.length ? g.labels : undefined,
          entries: withText ? g.note : undefined,
        })),
      };
    },
  },
  {
    name: "get_game",
    title: "One game in detail",
    description:
      "Everything Curio knows about one game for this player: store info, Steam playtime, the journal thread entry by entry, the advisor's latest take and a cached deep dive into Steam reviews if one was run. Find it by game_id or by title.",
    inputSchema: {
      type: "object",
      properties: {
        game_id: { type: "integer", description: "Curio's game id (from other tools)." },
        title: { type: "string", description: "Part of the title, if the id is unknown." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async run(userId, args) {
      const game = await resolveGame(userId, args);
      if ("ambiguous" in game) return { note: "Several games match, call again with game_id.", matches: game.ambiguous };

      const [info, record, timeline, pick, dive, minutes] = await Promise.all([
        db
          .select({
            steamAppId: games.steamAppId,
            genres: games.genres,
            description: games.shortDescription,
            releaseDate: games.releaseDate,
            isDemo: games.isDemo,
          })
          .from(games)
          .where(eq(games.id, game.id))
          .then((rows) => rows[0]),
        db
          .select({ verdict: gameRecords.verdict, tier: gameRecords.tier, rating: gameRecords.rating, origin: gameRecords.origin })
          .from(gameRecords)
          .where(and(eq(gameRecords.userId, userId), eq(gameRecords.gameId, game.id)))
          .then((rows) => rows[0]),
        getGameTimeline(userId, game.id),
        getFirstPassPick(userId, game.id),
        getCachedDeepDive(userId, game.id),
        getStoredPlaytime(userId, game.id),
      ]);

      return {
        game_id: game.id,
        title: game.title,
        steam_url: info ? `https://store.steampowered.com/app/${info.steamAppId}` : undefined,
        genres: info?.genres,
        description: info?.description,
        release_date: info?.releaseDate,
        is_demo: info?.isDemo || undefined,
        steam_hours: hours(minutes),
        record: record
          ? { ...record, played_elsewhere: record.origin === "elsewhere" || undefined, origin: undefined }
          : null,
        entries: timeline.map((e) => ({
          kind: e.kind === "advisor" ? "advisor (Curio's words, not the player's)" : e.kind,
          written_at: e.createdAt,
          at_hours: hours(e.playtimeMinutes),
          text: e.text,
          verdict: e.verdict,
          rating: e.rating,
          tier: e.tier,
        })),
        advisor_pick: pick,
        deep_dive: dive
          ? {
              fit: dive.fit,
              tier: dive.tier,
              summary: dive.summary,
              for_you: dive.forYou,
              against: dive.against,
              complaints: dive.complaints,
              steam_reviews_read: dive.reviewsUsed,
            }
          : null,
      };
    },
  },
  {
    name: "search_library",
    title: "Search the Steam library",
    description: "Find games in the player's Steam library by part of the title. Returns ids, hours and whether the journal has a record.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "At least 2 characters." } },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async run(userId, args) {
      const query = str(args, "query") ?? "";
      if (query.length < 2) throw new ToolError("query needs at least 2 characters.");
      const found = await searchLibrary(userId, query);
      return found.map((g) => ({
        game_id: g.gameId,
        title: g.title,
        hours: g.hours,
        in_journal: g.hasRecord,
        verdict: g.verdict,
      }));
    },
  },
  {
    name: "get_backlog",
    title: "Unplayed backlog",
    description:
      "Games in the library the player has barely touched and hasn't written about: genres, store description, release date, hours. Use it to suggest what to play next. Filter by genre or text to keep it short.",
    inputSchema: {
      type: "object",
      properties: {
        genre: { type: "string", description: "Only games whose genres contain this (e.g. RPG, Strategy)." },
        query: { type: "string", description: "Only games whose title or description contains this." },
        limit: { type: "integer", description: "At most this many (default 80, max 700)." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async run(userId, args) {
      const genre = str(args, "genre")?.toLowerCase();
      const query = str(args, "query")?.toLowerCase();
      const limit = int(args, "limit", 80, 700);

      const pool = (await getRecommendationCandidates(userId))
        .filter((g) => !genre || (g.genres ?? "").toLowerCase().includes(genre))
        .filter(
          (g) =>
            !query ||
            g.title.toLowerCase().includes(query) ||
            (g.description ?? "").toLowerCase().includes(query)
        );

      return {
        total: pool.length,
        games: pool.slice(0, limit).map((g) => ({
          game_id: g.gameId,
          title: g.title,
          hours: g.hours,
          genres: g.genres,
          release_date: g.releaseDate,
          description: g.description,
        })),
      };
    },
  },
  {
    name: "get_recommendations",
    title: "Curio's latest advice",
    description:
      "The latest tier list Curio built over the unplayed backlog: tier, the reason in the player's terms, how grounded the model was, and the deep-dive verdict where one exists. Games already decided since the run are left out.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(userId) {
      const run = await getLatestRecommendations(userId);
      if (!run) return { note: "No advice run yet — the player starts one on the Recommendations page." };
      return {
        made_at: run.createdAt,
        model: run.model,
        taste_summary: run.profile,
        picks: run.items.map((item) => ({
          game_id: item.gameId,
          title: item.title,
          tier: item.tier,
          reason: item.reason,
          grounding: item.grounding,
          deep_dive: item.deepFit ? { fit: item.deepFit, tier: item.deepTier } : undefined,
          hours: item.hours,
        })),
      };
    },
  },
  {
    name: "get_recent_activity",
    title: "Recent journal activity",
    description: "The newest journal entries and roulette skips, newest first — what the player has been playing and thinking lately.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", description: "At most this many items (default 25, max 200)." } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async run(userId, args) {
      const limit = int(args, "limit", 25, 200);
      const timeline = (await getHistory(userId)).slice(0, limit);
      return timeline.map((item) =>
        item.type === "reviewed"
          ? {
              type: item.kind === "advisor" ? "advisor note" : "entry",
              date: item.date,
              game_id: item.gameId,
              title: item.gameTitle,
              at_hours: hours(item.playtimeMinutes),
              text: item.note,
              verdict: item.verdict,
              rating: item.rating,
              tier: item.tier,
            }
          : {
              type: "skip",
              date: item.date,
              game_id: item.gameId,
              title: item.gameTitle,
              reason: item.reasonText,
            }
      );
    },
  },
  {
    name: "add_journal_entry",
    title: "Write a journal entry",
    description:
      "Add an entry to the player's journal for one game, in their own words — only when the player asked to record it. The playtime stamp comes from Steam automatically. A game with no record yet needs a verdict. Optionally updates verdict, tier and rating. " +
      RATING_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        game_id: { type: "integer" },
        title: { type: "string", description: "Part of the title, if the id is unknown." },
        text: { type: "string", description: "The entry, in the player's words. At least 10 characters." },
        verdict: { type: "string", enum: VERDICTS },
        tier: { type: "string", enum: TIERS },
        rating: { type: "integer", minimum: 1, maximum: 5 },
        played_elsewhere: {
          type: "boolean",
          description: "Played outside Steam, so Steam hours mean nothing. Only for a game with no record yet.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    async run(userId, args) {
      const game = await resolveGame(userId, args);
      if ("ambiguous" in game) return { note: "Several games match, call again with game_id.", matches: game.ambiguous };

      const text = str(args, "text") ?? "";
      const verdict = str(args, "verdict");
      const tier = str(args, "tier");
      const rating = args.rating == null ? undefined : Number(args.rating);
      if (verdict && !isValidVerdict(verdict)) throw new ToolError(`verdict must be one of ${VERDICTS.join(", ")}.`);
      if (tier && !isValidTier(tier)) throw new ToolError(`tier must be one of ${TIERS.join(", ")}.`);
      if (rating !== undefined && (!Number.isInteger(rating) || rating < 1 || rating > 5)) {
        throw new ToolError("rating must be an integer 1-5.");
      }

      const record = await db
        .select({ verdict: gameRecords.verdict, tier: gameRecords.tier, rating: gameRecords.rating })
        .from(gameRecords)
        .where(and(eq(gameRecords.userId, userId), eq(gameRecords.gameId, game.id)))
        .then((rows) => rows[0]);

      if (!record && !verdict) {
        throw new ToolError(`"${game.title}" has no journal record yet, so the first entry needs a verdict (${VERDICTS.join(", ")}).`);
      }

      const result = await saveImpression(userId, {
        mode: record ? "entry" : "retro",
        gameId: game.id,
        note: text,
        verdict: (verdict as never) ?? undefined,
        tier: (tier as never) ?? undefined,
        rating,
        currentPlaytime: await getStoredPlaytime(userId, game.id),
        elsewhere: !record && args.played_elsewhere === true,
        previous: record ?? undefined,
      });

      if ("error" in result) throw new ToolError(errorText(t("en"), result.error));
      if (result.entryId) queueEntryAnalysis(result.entryId);
      return { ok: true, game_id: game.id, title: game.title, new_record: !record };
    },
  },
  {
    name: "set_tier",
    title: "Move a game to another tier",
    description: "Set (or clear with null) the tier of a game already in the journal — only when the player asked for it.",
    inputSchema: {
      type: "object",
      properties: {
        game_id: { type: "integer" },
        title: { type: "string", description: "Part of the title, if the id is unknown." },
        tier: { type: ["string", "null"], enum: [...TIERS, null] },
      },
      required: ["tier"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    async run(userId, args) {
      const game = await resolveGame(userId, args);
      if ("ambiguous" in game) return { note: "Several games match, call again with game_id.", matches: game.ambiguous };

      const tier = args.tier === null ? null : str(args, "tier");
      if (tier !== null && !isValidTier(tier)) throw new ToolError(`tier must be one of ${TIERS.join(", ")} or null.`);

      const result = await setTier(userId, game.id, tier);
      if ("error" in result) throw new ToolError(errorText(t("en"), result.error));
      return { ok: true, game_id: game.id, title: game.title, tier };
    },
  },
];

export { ToolError };
