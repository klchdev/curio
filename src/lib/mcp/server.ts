import { TOOLS, ToolError } from "./tools";

/**
 * A stateless MCP server over Streamable HTTP, written by hand.
 *
 * The whole protocol surface a tool-only server needs is four methods —
 * initialize, ping, tools/list, tools/call — plus notifications that need no
 * answer. That is smaller than the SDK's transport glue, keeps the build free of
 * one more dependency, and every request stands on its own: no sessions to keep
 * across deploys, the same reasoning as the auth cookie.
 */

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "curio", title: "Curio", version: "1.0.0" };

const INSTRUCTIONS = `Curio is the player's own journal of the games they have played: several entries per game written as their opinion moved, each stamped with Steam playtime, plus verdicts, tiers and a "how glad I am I tried it" rating. Start with get_overview. To advise what to play next, read the journal (get_journal) for taste and the backlog (get_backlog) for options. Entries are in the player's language (usually Russian); entries of kind "advisor" are Curio's words, not the player's. Only write (add_journal_entry, set_tier) when the player asks.`;

type JsonRpcId = string | number | null;
interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

const ok = (id: JsonRpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });
const fail = (id: JsonRpcId, code: number, message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

async function handleOne(userId: number, msg: JsonRpcRequest): Promise<object | null> {
  // A notification (no id) never gets an answer
  const isNotification = msg.id === undefined;
  const id = msg.id ?? null;

  if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return isNotification ? null : fail(id, -32600, "Invalid request");
  }
  if (isNotification) return null;

  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return ok(id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }

    case "ping":
      return ok(id, {});

    case "tools/list":
      return ok(id, {
        tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title,
          description,
          inputSchema,
          annotations: { title, openWorldHint: false, ...annotations },
        })),
      });

    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const tool = TOOLS.find((candidate) => candidate.name === name);
      if (!tool) return fail(id, -32602, `Unknown tool: ${name}`);

      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const result = await tool.run(userId, args);
        return ok(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 1) }],
          isError: false,
        });
      } catch (error) {
        // A tool's own refusal goes back to the model as a result it can act on
        const message =
          error instanceof ToolError ? error.message : "Curio failed to answer this call.";
        if (!(error instanceof ToolError)) console.error(`[mcp] ${name} failed:`, error);
        return ok(id, { content: [{ type: "text", text: message }], isError: true });
      }
    }

    default:
      return fail(id, -32601, `Method not found: ${msg.method}`);
  }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Authorization",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

export function mcpPreflight(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

/** GET opens a server-to-client stream; a stateless server has nothing to send. */
export function mcpMethodNotAllowed(): Response {
  return new Response("Method Not Allowed", { status: 405, headers: { ...CORS, Allow: "POST, OPTIONS" } });
}

export async function handleMcpPost(userId: number, request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(fail(null, -32700, "Parse error"), { status: 400, headers: CORS });
  }

  const batch = Array.isArray(body);
  const messages = (batch ? body : [body]) as JsonRpcRequest[];
  const answers = (await Promise.all(messages.map((msg) => handleOne(userId, msg)))).filter(
    (answer): answer is object => answer !== null
  );

  // Notifications and responses only: accepted, nothing to say
  if (answers.length === 0) return new Response(null, { status: 202, headers: CORS });

  return Response.json(batch ? answers : answers[0], {
    headers: { ...CORS, "Cache-Control": "no-store" },
  });
}
