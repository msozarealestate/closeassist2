// Account-aware MCP tools for the CloseAssist connector. These run
// ONLY for OAuth-connected agent sessions (see lib/mcp-oauth.js) and
// ONLY against the connected account's own data — every read/write is
// scoped through the existing store functions, which already enforce
// per-account visibility (crm-store canSee / c2c-store canSee).
//
// No drafting happens here: the tools return the agent's data as
// structured text and the connecting model (ChatGPT or Claude) writes
// any prose. No Anthropic key is needed for these tools.
//
// NO MLS DATA: nothing in this file reads MLS Grid / MRED listings,
// comps, or listing search, and no tool returns MLS listing fields
// (a deal's agent-entered MLS *number* is also withheld). CloseAssist
// does not have the MLS Grid AI Use Addendum yet.

import { listDeals, getDeal } from "./c2c-store.js";
import { computeTimeline, dealSummary, milestoneStatus, DISCLAIMER } from "./c2c-deadlines.js";
import { listPeople, getPerson, logActivity, savePersonRaw } from "./crm-store.js";
import { matches, fullName, normalizeTasks, dayOf, TASK_TYPES } from "./crm-core.js";
import { videoCredits, chargeVideo, refundVideo, SHORT_SECONDS, LONG_SECONDS } from "./video-pricing.js";

// The only clip lengths CloseAssist offers — the priced ladder in
// lib/video-pricing.js (short clips + stitched full-length videos).
// start_listing_video validates against this list at BOTH the quote
// step and the confirm step, so an unpriced length can never reach
// the safety-net price formula or the ledger.
export const VIDEO_LENGTHS = [...SHORT_SECONDS, ...LONG_SECONDS];

function checkedVideoSeconds(value) {
  const seconds = Number(value) || 8;
  if (!VIDEO_LENGTHS.includes(seconds)) {
    throw new Error(`duration_seconds must be one of the offered lengths: ${VIDEO_LENGTHS.join(", ")} seconds. Got ${value}.`);
  }
  return seconds;
}
import { getBalanceTenths } from "./billing-store.js";
import { tenthsToCredits } from "./billing-config.js";
import { providersLive } from "./video-studio-providers.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const SPEND = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const str = (v, n) => String(v ?? "").trim().slice(0, n);

// Deal output deliberately excludes the private notes field and the
// agent-entered MLS number — the connector never carries MLS fields.
function dealView(deal, today) {
  const timeline = computeTimeline({ contractDate: deal.contractDate, closingDate: deal.closingDate, overrides: deal.milestones });
  const summary = dealSummary(timeline, today, deal.tasks);
  if (summary.next) summary.next = { ...summary.next, label: summary.next.label && summary.next.label.en ? summary.next.label.en : summary.next.label };
  return {
    id: deal.id,
    side: deal.side,
    address: deal.property.address,
    city: deal.property.city,
    zip: deal.property.zip,
    price: deal.price || null,
    contractDate: deal.contractDate,
    closingDate: deal.closingDate || null,
    deadlines: timeline.map((m) => ({ key: m.key, label: m.label && m.label.en ? m.label.en : m.label, date: m.date, status: milestoneStatus(m, today), done: !!m.done, na: !!m.na })),
    checklist: {
      tasksDone: (deal.tasks || []).filter((t) => t.status === "done").length,
      tasksTotal: (deal.tasks || []).length,
      tasks: (deal.tasks || []).map((t) => ({ title: t.title, status: t.status, due: t.due || null, side: t.side })),
      documents: (deal.documents || []).map((d) => ({ name: d.name, status: d.status })),
    },
    summary,
  };
}

function personView(p) {
  return {
    id: p.id,
    name: fullName(p),
    stage: p.stage,
    emails: p.emails || [],
    phones: p.phones || [],
    source: p.source || "",
    tags: p.tags || [],
    nextTaskDue: (p.tasks || []).filter((t) => !t.done && t.due).map((t) => t.due).sort()[0] || null,
    openTasks: (p.tasks || []).filter((t) => !t.done).length,
  };
}

export const ACCOUNT_TOOLS = [
  {
    name: "list_my_deals",
    description: "List the connected agent's own contract-to-close deals with their deadline status and checklist progress. Read-only; returns only the connected account's deals.",
    annotations: READ,
    inputSchema: { type: "object", properties: {} },
    run: async (ctx) => {
      const deals = await listDeals(ctx.redis, ctx.account);
      if (!deals.length) return "You have no deals in CloseAssist yet.";
      const views = deals.map((d) => dealView(d, ctx.today));
      return "Your deals:\n" + JSON.stringify(views, null, 1) + "\n\n" + DISCLAIMER.en;
    },
  },
  {
    name: "get_deal",
    description: "Get one of the connected agent's deals by id: full deadline timeline and checklist (task and document status). Read-only; a deal that is not theirs reads as not found.",
    annotations: READ,
    inputSchema: {
      type: "object",
      properties: { deal_id: { type: "string", description: "Deal id from list_my_deals" } },
      required: ["deal_id"],
    },
    run: async (ctx, a) => {
      const deal = await getDeal(ctx.redis, String(a.deal_id || ""), ctx.account);
      return JSON.stringify(dealView(deal, ctx.today), null, 1) + "\n\n" + DISCLAIMER.en;
    },
  },
  {
    name: "followups_due_today",
    description: "List the connected agent's CRM follow-up tasks that are due today or overdue, with the contact for each. Read-only.",
    annotations: READ,
    inputSchema: { type: "object", properties: {} },
    run: async (ctx) => {
      const people = await listPeople(ctx.redis, ctx.account);
      const due = [];
      for (const p of people) {
        for (const t of p.tasks || []) {
          if (!t.done && t.due && t.due <= ctx.today) {
            due.push({ contact: fullName(p), contact_id: p.id, stage: p.stage, task: t.title, type: t.type, due: t.due, overdue: t.due < ctx.today });
          }
        }
      }
      due.sort((x, y) => (x.due < y.due ? -1 : x.due > y.due ? 1 : 0));
      if (!due.length) return "No follow-ups are due today. Nice and clear.";
      return `Follow-ups due (${due.length}):\n` + JSON.stringify(due, null, 1);
    },
  },
  {
    name: "search_contacts",
    description: "Search the connected agent's own CRM contacts by name, email, phone, area, or tag. Read-only; never returns another agent's contacts.",
    annotations: READ,
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Name, email, phone digits, area, or tag to match" } },
      required: ["query"],
    },
    run: async (ctx, a) => {
      const people = await listPeople(ctx.redis, ctx.account);
      const hits = people.filter((p) => matches(p, { q: String(a.query || "") }, { nowMs: ctx.now }));
      if (!hits.length) return "No contacts match that search.";
      return `Contacts (${hits.length}):\n` + JSON.stringify(hits.slice(0, 25).map(personView), null, 1);
    },
  },
  {
    name: "add_note_to_contact",
    description: "Add a note to one of the connected agent's CRM contacts. This CHANGES the agent's data — the client will ask the user to confirm before it runs.",
    annotations: WRITE,
    inputSchema: {
      type: "object",
      properties: {
        contact_id: { type: "string", description: "Contact id from search_contacts" },
        note: { type: "string", description: "The note text" },
      },
      required: ["contact_id", "note"],
    },
    run: async (ctx, a) => {
      const text = str(a.note, 4000);
      if (!text) throw new Error("Write the note first.");
      const p = await getPerson(ctx.redis, String(a.contact_id || ""), ctx.account);
      await logActivity(ctx.redis, p.id, { ts: ctx.now, type: "note", by: ctx.account, text: "Note: " + text });
      p.updatedAt = ctx.now;
      await savePersonRaw(ctx.redis, p);
      return `Note added to ${fullName(p)}.`;
    },
  },
  {
    name: "create_task",
    description: "Create a follow-up task on one of the connected agent's CRM contacts. This CHANGES the agent's data — the client will ask the user to confirm before it runs.",
    annotations: WRITE,
    inputSchema: {
      type: "object",
      properties: {
        contact_id: { type: "string", description: "Contact id from search_contacts" },
        title: { type: "string", description: "What to do, e.g. 'Call about the appraisal'" },
        due: { type: "string", description: "Due date YYYY-MM-DD (defaults to today)" },
        type: { type: "string", enum: TASK_TYPES, description: "Task kind", default: "todo" },
      },
      required: ["contact_id", "title"],
    },
    run: async (ctx, a) => {
      const title = str(a.title, 160);
      if (!title) throw new Error("Give the task a title.");
      const p = await getPerson(ctx.redis, String(a.contact_id || ""), ctx.account);
      const due = /^\d{4}-\d{2}-\d{2}$/.test(String(a.due || "")) ? String(a.due) : ctx.today;
      const type = TASK_TYPES.includes(a.type) ? a.type : "todo";
      p.tasks = normalizeTasks([...(p.tasks || []), { type, title, due }]);
      p.updatedAt = ctx.now;
      await savePersonRaw(ctx.redis, p);
      await logActivity(ctx.redis, p.id, { ts: ctx.now, type: "task", by: ctx.account, text: `Task added: ${title} (due ${due})` });
      return `Task created for ${fullName(p)}: "${title}" due ${due}.`;
    },
  },
  {
    name: "start_listing_video",
    description: "Start a CloseAssist listing video for the connected agent. SPENDS CREDITS — the client will ask the user to confirm. Two-step: call WITHOUT confirm first to get the exact credit cost and show it to the user; only call again with confirm=true after the user agrees in the chat. Paid AI stays stubbed unless the owner has turned live providers on.",
    annotations: SPEND,
    inputSchema: {
      type: "object",
      properties: {
        duration_seconds: { type: "number", description: "Clip length in seconds (4, 5, 6, 8, 10, 15, 30, 45, or 60)", default: 8 },
        direction: { type: "string", description: "What the video should show — rooms, order, mood" },
        confirm: { type: "boolean", description: "Must be true to actually start (and charge). Leave false/absent to get the price quote first.", default: false },
      },
      required: ["direction"],
    },
    run: async (ctx, a) => {
      const seconds = checkedVideoSeconds(a.duration_seconds);
      const cost = videoCredits(seconds);
      if (!a.confirm) {
        const bal = tenthsToCredits(await getBalanceTenths(ctx.redis, ctx.account));
        return [
          `CONFIRMATION REQUIRED — nothing has been started or charged.`,
          `A ${seconds}-second listing video costs ${cost} credits. Your current balance is ${bal} credits.`,
          `Show this cost to the user and ask them to confirm. Only then call start_listing_video again with confirm=true and the same arguments.`,
        ].join("\n");
      }
      // Confirmed. Paid AI stays stubbed unless the owner already
      // turned AI_PROVIDERS_LIVE on; a stub render charges nothing
      // (same rule as the studio credit hook in lib/video-pricing.js).
      if (!providersLive(ctx.env)) {
        return `Confirmed. Listing video (${seconds}s) queued in stub mode — live AI providers are off on this CloseAssist install, so nothing was rendered and no credits were charged. The owner can turn providers on to render for real.`;
      }
      const jobId = "mcvideo_" + ctx.newId();
      const charged = await chargeVideo(ctx.redis, { account: ctx.account, duration: seconds, id: jobId, now: ctx.now });
      if (!charged) {
        const bal = tenthsToCredits(await getBalanceTenths(ctx.redis, ctx.account));
        return `That video costs ${cost} credits and your balance is ${bal}. Nothing was charged. Buy a credit pack in CloseAssist to continue.`;
      }
      try {
        const job = await ctx.startVideo({ account: ctx.account, jobId, seconds, direction: str(a.direction, 2000) });
        return `Listing video started (job ${job.id || jobId}) — ${cost} credits charged. It will appear in your CloseAssist video workspace when it is ready.`;
      } catch (e) {
        await refundVideo(ctx.redis, charged, jobId, ctx.now);
        throw new Error("The video could not be started; your credits were refunded. " + (e.message || ""));
      }
    },
  },
];

export const ACCOUNT_TOOL_MAP = Object.fromEntries(ACCOUNT_TOOLS.map((t) => [t.name, t]));
