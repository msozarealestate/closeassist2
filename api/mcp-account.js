// CloseAssist MCP ACCOUNT connector endpoint — the URL agents put in
// Claude (custom connector) and ChatGPT (developer mode):
//   https://closeassist.app/api/mcp-account
//
// Unlike the legacy /api/mcp (key-based drafting tools, unchanged),
// this endpoint is OAuth-first: ANY request without a valid bearer
// token — including initialize and tools/list — answers 401 with a
// WWW-Authenticate header pointing at this resource's metadata, which
// is what makes the client start the OAuth 2.1 sign-in flow. With a
// valid token it serves ONLY the account tools (lib/mcp-account-tools.js),
// scoped to the token's one account. Behind
// MCP_ACCOUNT_CONNECTOR_ENABLED — 404 when off.

import { connectorEnabled, authenticate, hitRateLimit, wwwAuthenticateHeader } from "../lib/mcp-oauth.js";
import { ACCOUNT_TOOLS, ACCOUNT_TOOL_MAP } from "../lib/mcp-account-tools.js";
import { defaultMcpDeps } from "./mcp.js";
import { dayOf } from "../lib/crm-core.js";

export const config = { maxDuration: 60 };

function ok(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function err(id, code, message) {
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } };
}

export function createMcpAccountHandler(deps = defaultMcpDeps()) {
  return async function handler(req, res) {
    // CORS scoped to what the MCP/OAuth specs need; WWW-Authenticate
    // must be readable cross-origin or browser-based clients cannot
    // see the 401 challenge and start sign-in.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, mcp-session-id");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate");
    if (!connectorEnabled(deps.env)) return res.status(404).json({ error: "Not found.", code: "not_found" });
    if (req.method === "OPTIONS") return res.status(204).end();

    const cfg = deps.storageConfig();
    if (!cfg.ok) return res.status(503).json({ error: "Connector storage is not connected yet.", code: "not_configured" });
    const redis = deps.makeRedis(cfg);

    const headers = {};
    for (const k of Object.keys(req.headers || {})) headers[k.toLowerCase()] = req.headers[k];
    const auth = String(headers["authorization"] || "");
    const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    const session = token ? await authenticate(redis, token, deps.now()) : null;
    if (!session) {
      res.setHeader("WWW-Authenticate", wwwAuthenticateHeader());
      return res.status(401).json(err(null, -32001, "Connect your CloseAssist account (OAuth sign-in) and try again."));
    }

    if (req.method === "GET") {
      return res.status(200).json({
        name: "closeassist",
        version: "1.0.0",
        transport: "mcp-streamable-http",
        resource: "https://closeassist.app/api/mcp-account",
        tools: ACCOUNT_TOOLS.map((t) => t.name),
        note: "Account connector: these tools work only on the connected account's own data.",
      });
    }
    if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });

    let body;
    try { body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {}); }
    catch { return res.status(400).json(err(null, -32700, "Parse error.")); }

    const messages = Array.isArray(body) ? body : [body];
    const replies = [];
    let forcedStatus = 0;
    for (const m of messages) {
      const { id, method, params } = m || {};
      if (id === undefined || id === null) continue; // notification: no reply (202 below if nothing else)
      if (!method) { replies.push(err(id, -32600, "Invalid request.")); continue; }
      if (method === "ping") { replies.push(ok(id, {})); continue; }
      if (method === "initialize") {
        replies.push(ok(id, {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "closeassist", version: "1.0.0" },
        }));
        continue;
      }
      if (method === "tools/list") {
        replies.push(ok(id, {
          tools: ACCOUNT_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })),
        }));
        continue;
      }
      if (method === "tools/call") {
        const name = params && params.name;
        const args = (params && params.arguments) || {};
        const tool = ACCOUNT_TOOL_MAP[name];
        if (!tool) { replies.push(err(id, -32602, "Unknown tool: " + name + ".")); continue; }
        const allowed = await hitRateLimit(redis, "tools", session.account, { limit: 600, windowSeconds: 3600, now: deps.now() });
        if (!allowed) { forcedStatus = 429; replies.push(err(id, -32002, "Rate limit reached for this account. Try again later.")); continue; }
        try {
          const text = await tool.run({
            redis, account: session.account, env: deps.env, now: deps.now(),
            today: dayOf(deps.now()), newId: deps.newId, startVideo: deps.startVideo,
          }, args);
          replies.push(ok(id, { content: [{ type: "text", text }] }));
        } catch (e) {
          replies.push(err(id, -32603, e.message || "Tool failed."));
        }
        continue;
      }
      replies.push(err(id, -32601, "Method not found: " + method + "."));
    }
    if (replies.length === 0) return res.status(202).end(); // notifications only
    res.setHeader("Content-Type", "application/json");
    return res.status(forcedStatus || 200).json(replies.length === 1 ? replies[0] : replies);
  };
}

export default createMcpAccountHandler();
