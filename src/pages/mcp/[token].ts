import type { APIRoute } from "astro";
import { userIdFromMcpToken } from "../../lib/mcp/token";
import { handleMcpPost, mcpMethodNotAllowed, mcpPreflight } from "../../lib/mcp/server";

/**
 * The MCP endpoint: `/mcp/<token>`, the link from the settings page.
 *
 * The token in the path is the whole authentication — see lib/mcp/token.ts.
 * A wrong one answers 404 rather than 401: to anyone guessing, a valid-looking
 * path and a nonexistent one should be indistinguishable.
 */
export const POST: APIRoute = async ({ params, request }) => {
  const userId = userIdFromMcpToken(params.token ?? "");
  if (!userId) return new Response("Not found", { status: 404 });
  return handleMcpPost(userId, request);
};

export const GET: APIRoute = ({ params }) =>
  userIdFromMcpToken(params.token ?? "") ? mcpMethodNotAllowed() : new Response("Not found", { status: 404 });

export const DELETE: APIRoute = GET;
export const OPTIONS: APIRoute = () => mcpPreflight();
