// OAuth 2.1 revocation endpoint (RFC 7009) for the CloseAssist MCP
// account connector, plus the account-side "disconnect" action that
// kills every connector token for the signed-in agent's account.
// Behind MCP_ACCOUNT_CONNECTOR_ENABLED — 404 when off.
// Logic lives in lib/mcp-oauth.js.
import { createRevokeHandler } from "../lib/mcp-oauth.js";

export const config = { maxDuration: 15 };

export default createRevokeHandler();
