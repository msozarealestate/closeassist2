// OAuth discovery metadata for the CloseAssist MCP account connector.
// The vercel.json rewrites point the four well-known paths at this
// handler with a ?doc= selector:
//   /.well-known/oauth-protected-resource                  → protected-resource
//   /.well-known/oauth-protected-resource/api/mcp-account  → protected-resource
//   /.well-known/oauth-authorization-server                → auth-server
//   /.well-known/openid-configuration                      → openid
// Behind MCP_ACCOUNT_CONNECTOR_ENABLED — 404 when off.
// Logic lives in lib/mcp-oauth.js.
import { createMetadataHandler } from "../lib/mcp-oauth.js";

export const config = { maxDuration: 15 };

export default createMetadataHandler();
