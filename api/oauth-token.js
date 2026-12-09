// OAuth 2.1 token endpoint (authorization_code + PKCE, refresh_token)
// for the CloseAssist MCP account connector. Behind
// MCP_ACCOUNT_CONNECTOR_ENABLED — 404 when off.
// Logic lives in lib/mcp-oauth.js.
import { createTokenHandler } from "../lib/mcp-oauth.js";

export const config = { maxDuration: 15 };

export default createTokenHandler();
