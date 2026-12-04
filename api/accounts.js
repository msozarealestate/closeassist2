// CloseAssist agent accounts endpoint: approval-gated sign-up, agent
// login, and the owner's roster administration. See lib/accounts-http.js.
import { handleAccounts } from "../lib/accounts-http.js";

export const config = { maxDuration: 30 };

export default async function handler(req, res) {
  try {
    await handleAccounts(req, res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ error: "Accounts failed unexpectedly. Nothing was changed." });
  }
}
