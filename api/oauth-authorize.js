// OAuth 2.1 authorization endpoint for the CloseAssist MCP account
// connector. GET validates the client + PKCE and redirects the agent's
// browser to the static consent page (public/oauth-authorize.html);
// POST approves (after the agent logs in there) and issues the code.
// Behind MCP_ACCOUNT_CONNECTOR_ENABLED — 404 when off.
// Logic lives in lib/mcp-oauth.js.
import { createAuthorizeHandler } from "../lib/mcp-oauth.js";

export const config = { maxDuration: 15 };

export default createAuthorizeHandler();
