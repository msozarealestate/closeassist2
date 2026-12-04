// Stripe webhook endpoint for CloseAssist billing. Stripe calls this
// directly; authenticity is the webhook signature over the RAW body,
// so Vercel's JSON body parser must stay off for this route.
import { handleBillingWebhook } from "../lib/billing-http.js";

export const config = { api: { bodyParser: false } };

export default async function handler(req, res) {
  try {
    await handleBillingWebhook(req, res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ error: "Webhook failed." });
  }
}
