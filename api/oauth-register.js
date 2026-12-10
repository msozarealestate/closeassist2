// OAuth 2.1 dynamic client registration (RFC 7591) for the CloseAssist
// MCP account connector. Behind MCP_ACCOUNT_CONNECTOR_ENABLED — 404
// when off. Logic lives in lib/mcp-oauth.js.
import { createRegisterHandler } from "../lib/mcp-oauth.js";

export const config = { maxDuration: 15 };

export default createRegisterHandler();
