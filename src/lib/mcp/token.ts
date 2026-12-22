import { createHmac, timingSafeEqual } from "node:crypto";
import { SESSION_SECRET } from "astro:env/server";

/**
 * The key a person pastes into Claude (or any other MCP client) to let it read
 * their journal.
 *
 * It lives in the URL rather than in a header: a custom connector in Claude is
 * added by URL alone, and an OAuth server for one person's diary would be a
 * whole subsystem for a problem a long unguessable path already solves.
 *
 * Stateless, like the auth cookie: `userId.signature`, signed with the session
 * secret under its own prefix, so a cookie can never pass for a token or the
 * other way round. The price of having no table: a leaked link can't be revoked
 * on its own — rotating SESSION_SECRET revokes every link (and signs everyone
 * out). Bumping MCP_TOKEN_VERSION revokes only the links.
 */
const MCP_TOKEN_VERSION = 1;

function sign(userId: number): string {
  return createHmac("sha256", SESSION_SECRET)
    .update(`mcp:v${MCP_TOKEN_VERSION}:${userId}`)
    .digest("base64url");
}

export function mcpTokenFor(userId: number): string {
  return `${userId}.${sign(userId)}`;
}

export function userIdFromMcpToken(token: string): number | null {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;

  const userId = Number(token.slice(0, dot));
  if (!Number.isInteger(userId) || userId <= 0) return null;

  const given = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(userId));
  if (given.length !== expected.length) return null;
  return timingSafeEqual(given, expected) ? userId : null;
}

/** The public address of this instance, as the person's browser sees it. */
export function publicOrigin(request: Request, url: URL): string {
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  if (proto && host) return `${proto}://${host}`;
  if (proto) return `${proto}://${url.host}`;
  return url.origin;
}
