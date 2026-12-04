// CloseAssist billing endpoint: pack list, balance, checkout creation.
// App-authenticated (signed x-app-token); see lib/billing-http.js.
import { handleBilling } from "../lib/billing-http.js";

export default async function handler(req, res) {
  try {
    await handleBilling(req, res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ error: "Billing failed unexpectedly. Nothing was charged." });
  }
}
