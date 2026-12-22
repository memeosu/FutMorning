// The match history as an MCP server (Model Context Protocol, Streamable HTTP) at /mcp, so any
// MCP client can use the tools in history.ts. https://modelcontextprotocol.io/specification
//
// Stateless: each POST is one JSON-RPC message answered with JSON, with no session and no
// server-sent stream, which the protocol allows and suits a Worker. It needs
// `Authorization: Bearer <MCP_API_KEY>`; without that secret set it's off.

import { TOOLS, runTool } from "./history.ts";
import type { Env } from "./types.ts";
import { tally } from "./usage.ts";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"]; // newest first

interface Rpc { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

const rpcError = (id: Rpc["id"], code: number, message: string, status = 200) =>
  Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, { status });

async function allowed(request: Request, env: Env) {
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(request.headers.get("authorization") || ""), digest(`Bearer ${env.MCP_API_KEY}`)]);
  let diff = 0; // the same time however much of it is right
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export async function mcpRequest(request: Request, env: Env): Promise<Response> {
  if (!env.MCP_API_KEY) return new Response("not found", { status: 404 });
  if (!(await allowed(request, env))) return new Response("unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } });
  // pages in a browser have no business here (the protocol asks servers to check, against DNS rebinding)
  if (request.headers.get("origin")) return new Response("forbidden", { status: 403 });
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
  const version = request.headers.get("mcp-protocol-version");
  if (version && !VERSIONS.includes(version)) return rpcError(null, -32600, `unsupported protocol version ${version}`, 400);
  const msg = await request.json<Rpc>().catch(() => null);
  if (!msg) return rpcError(null, -32700, "not JSON", 400);
  if (Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(null, -32600, "not a JSON-RPC request", 400);
  if (msg.id === undefined) return new Response(null, { status: 202 }); // a notification: nothing to answer

  const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion);
      return ok({
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} },
        serverInfo: { name: "futmorning", title: "FutMorning match history", version: "1.0.0" },
        instructions: "Results and team stats of finished football matches. Start with find_teams to see which teams and dates are covered.",
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters, annotations: { readOnlyHint: true, openWorldHint: false } })) });
    case "tools/call": {
      const name = String(msg.params?.name);
      if (!TOOLS.some((t) => t.name === name)) return rpcError(msg.id, -32602, `no tool called ${name}`);
      tally("mcp_calls");
      const out = await runTool(env, name, msg.params?.arguments);
      return ok({ content: [{ type: "text", text: out.text }], isError: out.error });
    }
    default:
      return rpcError(msg.id, -32601, `no method ${msg.method}`);
  }
}
