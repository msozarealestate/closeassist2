// Weekly Seller Report (flag WEEKLY_SELLER_REPORT_ENABLED, off by default).
//   POST /api/seller-report { action }   owner only (gate "owner")
//   GET  /api/seller-report              optional Vercel Cron draft run,
//                                        Authorization bearer CRON_SECRET
//                                        (same check as /api/mls-sync).
//                                        No cron entry exists yet — see
//                                        docs/WEEKLY_SELLER_REPORT.md for
//                                        the proposed entry; Miguel's
//                                        approval is needed before adding it.
// Reads only our local MRED replica; never calls MLS Grid and never sends
// MLS data to an AI model (fixed templates only). Nothing reaches a seller
// automatically: Miguel approves every report, and email goes out only on
// his explicit "send" action for an approved report, through
// lib/email-send.js (dry-run until an email provider is configured).
// Flag off: POST answers 404 and the cron GET returns { skipped }.
import {
  sellerReportEnabled, DEFAULTS, SellerReportError,
  listSellerListings, addSellerListing, updateSellerListing, removeSellerListing,
  generateReport, generateAll, runScheduled, scheduledState,
  getReport, listReports, saveNotes, approveReport, requireApproved, saveReport,
} from "../lib/seller-report.js";
import { renderReportHtml, renderReportText, reportSubject } from "../lib/seller-report-render.js";
import { planReportVideo } from "../lib/seller-report-video.js";
import { createEmailSender, emailMode } from "../lib/email-send.js";
import { getSyncState } from "../lib/mls-grid.js";
import { IDX_AGENTS } from "../lib/idx-agents.js";
import { cronAuthorized } from "./mls-sync.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, defaultDeps } from "../lib/present-http.js";

export const config = { maxDuration: 60 };

const ACTIONS = [
  "config", "listings", "add_listing", "update_listing", "remove_listing",
  "generate", "get", "list", "preview", "save_notes", "approve",
  "export", "send", "status", "video_plan",
];

export function createSellerReportHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    const env = deps.env || process.env;
    const enabled = sellerReportEnabled(env);
    const isCron = req.method === "GET" && cronAuthorized(req, env);
    let body = {};
    if (isCron) {
      if (!enabled) return res.status(200).json({ skipped: "seller_report_off" });
    } else {
      // Flag off: the endpoint does not exist, exactly like before.
      if (!enabled) return res.status(404).json({ error: "Not found.", code: "not_found" });
      if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
      body = readBody(req);
      if (!body) return res.status(400).json({ error: "Bad request body.", code: "bad_body" });
      const account = await gate(req, res, deps, "owner");
      if (!account) return;
    }
    const cfg = deps.storageConfig();
    if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
    const redis = deps.makeRedis(cfg);
    const nowMs = deps.now ? deps.now() : Date.now();
    const agent = deps.agent || IDX_AGENTS["miguel-soza"];

    try {
      if (isCron) {
        // Drafts only, Tuesdays (America/Chicago) only. Never approves,
        // never sends — this path has no email sender at all.
        return res.status(200).json(await runScheduled(redis, { nowMs }));
      }
      const action = String(body.action || "");
      if (!ACTIONS.includes(action)) return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
      const listingId = String(body.listingId || "").trim();
      const week = String(body.week || "").trim() || undefined;

      if (action === "config") {
        const sync = await getSyncState(redis).catch(() => null);
        return res.status(200).json({
          enabled: true,
          email: emailMode(env),
          sync: sync ? { updatedAt: sync.updatedAt || null, phase: sync.phase || null, count: sync.count || 0 } : null,
          defaults: DEFAULTS,
          agent: { name: agent.name, brokerage: agent.brokerage },
          page: "/seller-report.html",
        });
      }
      if (action === "status") {
        return res.status(200).json({ enabled: true, email: emailMode(env), state: await scheduledState(redis) });
      }
      if (action === "listings") {
        const listings = await listSellerListings(redis);
        const out = [];
        for (const entry of listings) {
          const latest = await getReport(redis, entry.listingId);
          out.push({
            ...entry,
            latestReport: latest
              ? { week: latest.week, status: latest.status, generatedAt: latest.generatedAt, sentAt: latest.sentAt || null, sendDryRun: !!latest.sendDryRun }
              : null,
          });
        }
        return res.status(200).json({ listings: out });
      }
      if (action === "add_listing") {
        const entry = await addSellerListing(redis, body, nowMs);
        return res.status(200).json({ listing: entry });
      }
      if (action === "update_listing") {
        const entry = await updateSellerListing(redis, listingId, body, nowMs);
        return res.status(200).json({ listing: entry });
      }
      if (action === "remove_listing") {
        return res.status(200).json(await removeSellerListing(redis, listingId));
      }
      if (action === "generate") {
        if (listingId) {
          const listings = await listSellerListings(redis);
          const entry = listings.find((l) => l.listingId === listingId);
          if (!entry) throw new SellerReportError("That listing is not in My seller listings.", 404, "no_listing");
          if (entry.paused) throw new SellerReportError("That listing is paused. Unpause it before generating a report.", 409, "paused");
          const report = await generateReport(redis, entry, { nowMs, by: "manual" });
          return res.status(200).json({ report });
        }
        return res.status(200).json(await generateAll(redis, { nowMs, by: "manual" }));
      }
      if (action === "get") {
        const report = await getReport(redis, listingId, week);
        if (!report) throw new SellerReportError("No report found for that listing and week.", 404, "no_report");
        return res.status(200).json({ report });
      }
      if (action === "list") {
        if (listingId) return res.status(200).json({ reports: await listReports(redis, listingId) });
        const listings = await listSellerListings(redis);
        const reports = [];
        for (const entry of listings) reports.push(...(await listReports(redis, entry.listingId)));
        return res.status(200).json({ reports });
      }
      if (action === "preview") {
        // Owner-only preview of any status; export/send still require approval.
        const report = await getReport(redis, listingId, week);
        if (!report) throw new SellerReportError("No report found for that listing and week.", 404, "no_report");
        return res.status(200).json({
          report,
          html: renderReportHtml(report, { agent }),
          text: renderReportText(report, { agent }),
          subject: reportSubject(report),
        });
      }
      if (action === "save_notes") {
        const report = await saveNotes(redis, listingId, week, body, nowMs);
        return res.status(200).json({ report });
      }
      if (action === "approve") {
        const report = await approveReport(redis, listingId, week, nowMs);
        return res.status(200).json({ report });
      }
      if (action === "export") {
        const report = requireApproved(await getReport(redis, listingId, week), "export");
        return res.status(200).json({
          filename: `seller-report-${report.listingId}-${report.week}.html`,
          subject: reportSubject(report),
          html: renderReportHtml(report, { agent, printable: true }),
          text: renderReportText(report, { agent }),
        });
      }
      if (action === "video_plan") {
        // Phase 2 stub: plan only, no provider is called.
        const report = await getReport(redis, listingId, week);
        if (!report) throw new SellerReportError("No report found for that listing and week.", 404, "no_report");
        return res.status(200).json({ plan: planReportVideo(report) });
      }
      if (action === "send") {
        // The ONLY send path: Miguel's explicit Send click on an approved
        // report, to the seller email saved on the listing. A previous
        // dry-run "send" (nothing left the server) may be sent again once
        // email is configured; a real send cannot be repeated.
        const report = requireApproved(await getReport(redis, listingId, week), "send");
        if (report.status === "sent" && !report.sendDryRun) {
          throw new SellerReportError("That report was already sent.", 409, "already_sent");
        }
        const listings = await listSellerListings(redis);
        const entry = listings.find((l) => l.listingId === report.listingId);
        const to = entry && entry.sellerEmail;
        if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
          throw new SellerReportError("Add the seller's email on this listing before sending.", 400, "no_seller_email");
        }
        const sender = deps.makeEmailSender ? deps.makeEmailSender(redis) : createEmailSender({ env, redis });
        const result = await sender.send({
          to,
          subject: reportSubject(report),
          html: renderReportHtml(report, { agent, printable: true }),
          text: renderReportText(report, { agent }),
          replyTo: agent.email,
          tag: "seller-report",
        });
        if (!result || !result.ok) {
          throw new SellerReportError("The email provider refused the message; the report is still approved and unsent.", 502, "send_failed");
        }
        report.status = "sent";
        report.sentAt = nowMs;
        report.sendMode = result.mode;
        report.sendDryRun = result.mode === "dry_run";
        await saveReport(redis, report);
        return res.status(200).json({ report, dryRun: report.sendDryRun, mode: result.mode });
      }
      return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
    } catch (err) {
      if (err instanceof SellerReportError || (err && err.code && err.status)) {
        return res.status(err.status || 400).json({ error: err.message, code: err.code || "seller_report" });
      }
      console.error("seller-report error", err && err.message);
      return res.status(500).json({ error: "Something went wrong.", code: "error" });
    }
  };
}

export default async function handler(req, res) {
  try {
    return await createSellerReportHandler(defaultDeps(process.env))(req, res);
  } catch (err) {
    console.error("seller-report fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}
