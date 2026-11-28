import { handleMcpPostBody } from "@/lib/agentic/mcp";
import { VARY_VALUE } from "@/lib/agentic/markdown";
import { clientKey, problemResponse, withRateLimitHeaders } from "@/lib/api-response";
import { checkRateLimit } from "@/lib/rate-limit";
import { readTextBody } from "@/lib/http/read-json-body";
import { getBaseUrl } from "@/lib/agentic/site";

export const dynamic = "force-dynamic";

/**
 * MCP (Model Context Protocol) endpoint over Streamable HTTP. Agents perform
 * the live handshake here: POST an `initialize` JSON-RPC request, then
 * `tools/list` and `tools/call`.
 */
export async function POST(request: Request) {
  const limit = 60;
  const rate = await checkRateLimit(clientKey(request, "mcp"), limit, 60_000);
  if (!rate.allowed) {
    return withRateLimitHeaders(
      problemResponse(429, "MCP_RATE_LIMITED", "MCP requests are temporarily rate limited.", "Wait for Retry-After seconds, then try again.", request),
      limit,
      rate
    );
  }

  const suppliedSessionId = request.headers.get("mcp-session-id");
  if (suppliedSessionId && !/^[A-Za-z0-9._~-]{1,128}$/.test(suppliedSessionId)) {
    return problemResponse(400, "MCP_INVALID_SESSION", "The MCP session id is invalid.", "Use the session id returned by initialize.", request);
  }
  const sessionId = suppliedSessionId ?? crypto.randomUUID();
  const origin = getBaseUrl();
  const body = await readTextBody(request, 256_000);
  if (!body.ok) {
    return problemResponse(
      body.reason === "too_large" ? 413 : 400,
      body.reason === "too_large" ? "MCP_BODY_TOO_LARGE" : "MCP_INVALID_BODY",
      body.reason === "too_large" ? "MCP request is too large." : "MCP request body is invalid.",
      "Send a valid JSON-RPC request under 256 KB.",
      request
    );
  }
  const result = await handleMcpPostBody(body.value, {
    sessionId,
    origin,
    fetcher: (input, init) => fetch(input, { ...init, cache: "no-store" })
  });

  const headers: Record<string, string> = {
    Vary: VARY_VALUE,
    "Mcp-Session-Id": sessionId,
    "MCP-Protocol-Version": "2025-06-18"
  };

  if (!result.body) return new Response(null, { status: 202, headers });
  return Response.json(result.body, { status: result.status, headers });
}

const METHOD_NOT_ALLOWED = (request: Request, allow: string) => {
  const response = problemResponse(405, "MCP_METHOD_NOT_ALLOWED", `Method not allowed; use ${allow}.`, "Send a JSON-RPC request with POST.", request);
  response.headers.set("Allow", allow);
  return response;
};

/** Server-initiated SSE streams are not offered; advertise POST-only. */
export function GET(request: Request) {
  return METHOD_NOT_ALLOWED(request, "POST");
}

export function DELETE(request: Request) {
  return METHOD_NOT_ALLOWED(request, "POST");
}
