// Listing Video part 2: captions, story cards, branding profile, camera moves,
// honest photo fixes, export pack (ZIP), share page, floor-plan "coming soon".
// All providers are stubs/fakes; global fetch throws.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createVideoStudioHandler } from "../api/video-studio.js";
import { createVideoHandler } from "../api/video.js";
import { normalizeListing } from "../lib/listing-facts.js";
import { checkFairHousing } from "../lib/fair-housing.js";
import { checkFacts } from "../lib/listing-facts.js";
import { SAMPLE_LISTING } from "../lib/launch-kit.js";
import { PLATFORMS, PLATFORM_IDS, templateCaptions, writeCaptions, checkCaption, captionBlocks } from "../lib/video-captions.js";
import { normalizeBranding, BrandError, MAX_BRAND_IMAGE_BYTES } from "../lib/video-branding.js";
import { createStubProviders, createStudioProviders, ComingSoonError } from "../lib/video-studio-providers.js";
import { noopCredits } from "../lib/video-studio-http.js";
import { voiceoverCapFrom, stagingCapFrom, captionsCapFrom, MOTIONS } from "../lib/video-studio-config.js";
import { buildPrompt, motionNote } from "../lib/video-prompt.js";
import { validateVideoRequest, ValidationError } from "../lib/video-validate.js";
import { resolveStudio, buildStudioPlan } from "../lib/video-export.js";
import { signReceipt, sha256 } from "../lib/video-staging.js";
import { verifyShareToken, readShare } from "../lib/share-store.js";
import { saveJob } from "../lib/video-store.js";
import { CARD_W, CARD_H, CARD_TYPES, cardText, drawStoryCard, drawEndSlate } from "../public/js/story-cards.mjs";
import { applyTone, applySkyColor, isSkyPixel, straightenScale, cleanFix, isNoop, LIMITS } from "../public/js/photo-fixes.mjs";
import { createZip, crc32 } from "../public/js/zip.mjs";
import { makeDeps, mockReq, mockRes, validBody, ownerToken, guestToken, JPEG, PNG, SECRET } from "./helpers.js";

const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = () => { throw new Error("NETWORK CALL IN TEST"); }; });
after(() => { globalThis.fetch = realFetch; });

const L = () => normalizeListing(SAMPLE_LISTING);
const KV = { KV_REST_API_URL: "https://redis.example", KV_REST_API_TOKEN: "t" };
const pngBytes = (extra = 60) => Buffer.concat([PNG, Buffer.alloc(extra, 3)]);
const jpgBytes = (extra = 60) => Buffer.concat([JPEG, Buffer.alloc(extra, 3)]);
const durl = (buf, mime) => `data:${mime};base64,${buf.toString("base64")}`;

function deps({ env = {}, allowAgents = false, providers, storageOk = true } = {}) {
  const made = makeDeps({ env: { ...KV, ...env }, storageOk });
  Object.assign(made.deps, { allowAgents, providers: providers || createStubProviders(), voiceoverCap: () => voiceoverCapFrom(made.deps.env), stagingCap: () => stagingCapFrom(made.deps.env), captionsCap: () => captionsCapFrom(made.deps.env), credits: noopCredits });
  return made;
}
async function call(d, body, opts = {}) { const res = mockRes(); await createVideoStudioHandler(d)(mockReq({ body, ...opts }), res); return res; }
const sample = () => ({ ...SAMPLE_LISTING });

describe("social captions", () => {
  test("template captions for all six platforms pass fair-housing + facts checks, EN and ES, within limits", () => {
    const l = L();
    for (const lang of ["en", "es"]) {
      const caps = templateCaptions(l, lang, { name: "Sample Agent", phone: "(555) 010-0000" });
      assert.deepEqual(Object.keys(caps).sort(), [...PLATFORM_IDS].sort());
      for (const id of PLATFORM_IDS) {
        assert.ok(caps[id].length > 20 && caps[id].length <= PLATFORMS[id].limit, `${lang} ${id}`);
        const f = checkCaption(id, caps[id], l);
        assert.deepEqual(f.filter((x) => x.severity === "block" || x.kind === "fair_housing"), [], `${lang} ${id}: ${caps[id]}`);
      }
    }
    assert.equal(PLATFORM_IDS.length, 6);
    assert.ok(templateCaptions(l, "en").x.length <= 280);
  });
  test("captions state only the entered facts", () => {
    const c = templateCaptions(L(), "en");
    assert.match(c.instagram, /4 bedrooms/); assert.match(c.instagram, /\$389,000/);
    assert.doesNotMatch(Object.values(c).join(" "), /pool|granite|renovat|lake view|%/i);
    assert.doesNotMatch(c.instagram, /sample/i);
  });
  test("checkCaption flags fair-housing, invented facts, percentages; length is a caution", () => {
    const l = L();
    const ids = (t, p = "instagram") => checkCaption(p, t, l).map((f) => f.id);
    assert.ok(ids("Perfect for families!").includes("familial"));
    assert.ok(ids("New pool and granite!").includes("feature_not_in_listing"));
    assert.ok(ids("Priced 12% under market").includes("percent_not_in_listing"));
    assert.ok(ids("x".repeat(300), "x").includes("too_long"));
    assert.equal(captionBlocks(checkCaption("x", "x".repeat(300), l)), false);
  });
  test("AI drafts: clean ones kept per platform; bad or too-long ones replaced by the template", async () => {
    const l = L(), tpl = templateCaptions(l, "en");
    const gen = (o) => async () => JSON.stringify({ ...tpl, ...o });
    const good = await writeCaptions(l, { generate: gen({ tiktok: "Just listed on Example Lane! 4 bedrooms. #JustListed" }) });
    assert.equal(good.sources.tiktok, "ai");
    const bad = await writeCaptions(l, { generate: gen({ instagram: "Perfect for young families near the church", x: "y".repeat(400), whatsapp: "Brand new pool, 5 bedrooms" }) });
    for (const id of ["instagram", "x", "whatsapp"]) { assert.equal(bad.sources[id], "template", id); assert.equal(bad.captions[id], tpl[id]); }
    assert.equal(captionBlocks(Object.values(bad.flags).flat()), false);
    assert.equal((await writeCaptions(l, { generate: async () => "junk" })).reason, "ai_bad_output");
    assert.equal((await writeCaptions(l, { generate: async () => { throw new Error("x"); } })).reason, "ai_error");
    assert.equal((await writeCaptions(l, {})).reason, "ai_not_configured");
  });
  test("API: template, stub AI, edited-caption check, per-agent cap (default 20, owner uncapped)", async () => {
    const { deps: d } = deps();
    const t = await call(d, { action: "captions", listing: sample(), lang: "en" });
    assert.equal(t.body.source, "template"); assert.equal(Object.keys(t.body.captions).length, 6);
    const ai = await call(d, { action: "captions", ai: true, listing: sample(), lang: "es" });
    assert.equal(ai.body.source, "ai"); assert.match(ai.body.captions.instagram, /recámaras/);
    const c = await call(d, { action: "check_caption", platform: "x", listing: sample(), text: "Perfect for families" });
    assert.ok(c.body.flags.some((f) => f.kind === "fair_housing")); assert.equal(c.body.limit, 280);
    assert.equal((await call(d, { action: "check_caption", platform: "myspace", listing: sample(), text: "x" })).body.code, "bad_platform");
    const a = deps({ allowAgents: true, env: { VIDEO_CAPTIONS_DAILY_CAP: "2" } });
    const run = () => call(a.deps, { action: "captions", ai: true, listing: sample() }, { token: guestToken() });
    assert.equal((await run()).body.source, "ai"); assert.equal((await run()).body.source, "ai");
    const over = await run(); assert.equal(over.statusCode, 200); assert.equal(over.body.reason, "daily_cap"); assert.equal(over.body.source, "template");
    assert.equal((await call(a.deps, { action: "captions", ai: true, listing: sample() }, { token: ownerToken() })).body.source, "ai");
    assert.equal(captionsCapFrom({}), 20);
  });
});

describe("branding profile", () => {
  const good = () => ({ name: "Sample Agent", brokerage: "Sample Realty", phone: "(555) 010-0000", email: "agent@example.com", website: "example.com", colors: { primary: "#112233", accent: "#ABCDEF" }, headshot: durl(jpgBytes(), "image/jpeg"), logo: durl(pngBytes(), "image/png") });
  test("normalizes: https website, lowercase hex, defaults for bad colors, keeps images", () => {
    const b = normalizeBranding(good());
    assert.equal(b.website, "https://example.com"); assert.equal(b.colors.accent, "#abcdef");
    assert.equal(normalizeBranding({ ...good(), colors: { primary: "red", accent: "#12" } }).colors.primary, "#1f3a5f");
    assert.ok(b.headshot.startsWith("data:image/jpeg")); assert.ok(b.logo.startsWith("data:image/png"));
  });
  test("rejects fake images, huge images, non-images, bad email and web address", () => {
    assert.throws(() => normalizeBranding({ ...good(), headshot: durl(Buffer.from("not really a jpeg at all....."), "image/jpeg") }), BrandError);
    assert.throws(() => normalizeBranding({ ...good(), logo: durl(pngBytes(MAX_BRAND_IMAGE_BYTES + 10), "image/png") }), (e) => e.code === "brand_image_too_large");
    assert.throws(() => normalizeBranding({ ...good(), logo: "data:text/html;base64,PGI+" }), (e) => e.code === "bad_brand_image");
    assert.throws(() => normalizeBranding({ ...good(), email: "nope" }), (e) => e.code === "bad_email");
    assert.throws(() => normalizeBranding({ ...good(), website: "javascript:alert(1)" }), (e) => e.code === "bad_website");
  });
  test("API: save once, read back; each account has its own; no storage -> 503", async () => {
    const o = deps({ allowAgents: true });
    const set = await call(o.deps, { action: "brand_set", branding: good() });
    assert.equal(set.statusCode, 200);
    assert.equal((await call(o.deps, { action: "brand_get" })).body.branding.brokerage, "Sample Realty");
    assert.equal((await call(o.deps, { action: "brand_get" }, { token: guestToken() })).body.branding, null);
    assert.equal((await call(o.deps, { action: "brand_set", branding: { ...good(), email: "bad" } })).statusCode, 400);
    const none = deps({ storageOk: false });
    assert.equal((await call(none.deps, { action: "brand_get" })).statusCode, 503);
  });
});

describe("story cards (canvas, 9:16)", () => {
  function fakeCtx() {
    const log = [];
    const ctx = new Proxy({}, { get(_, k) {
      if (k === "log") return log;
      if (k === "measureText") return (t) => ({ width: String(t).length * 22 });
      if (k === "createLinearGradient") return () => ({ addColorStop() {} });
      return (...a) => { log.push([String(k), ...a]); };
    }, set(_, k, v) { log.push(["set:" + String(k), v]); return true; } });
    return ctx;
  }
  const texts = (ctx) => ctx.log.filter((x) => x[0] === "fillText").map((x) => x[1]);
  const branding = { name: "Sample Agent", brokerage: "Sample Realty", phone: "(555) 010-0000", website: "https://example.com", colors: { primary: "#112233", accent: "#e0703c" } };
  const imgs = { headshot: { width: 256, height: 256 }, logo: { width: 400, height: 120 } };

  test("1080×1920 and four card types with the right title", () => {
    assert.deepEqual([CARD_W, CARD_H], [1080, 1920]); assert.equal(CARD_W / CARD_H, 9 / 16);
    assert.deepEqual(CARD_TYPES, ["just_listed", "open_house", "price_improved", "sold"]);
    const l = L();
    assert.equal(cardText("just_listed", l, "en").title, "Just Listed");
    assert.equal(cardText("open_house", l, "en").title, "Open House");
    assert.equal(cardText("price_improved", l, "en").title, "Price Improved");
    assert.equal(cardText("sold", l, "en").title, "Sold");
    assert.equal(cardText("sold", l, "es").title, "Vendida");
  });
  test("every card shows the agent's headshot, logo, name, brokerage, phone, and website", () => {
    for (const type of CARD_TYPES) {
      const ctx = fakeCtx();
      drawStoryCard(ctx, { type, lang: "en", listing: L(), branding, images: imgs, photo: { width: 1600, height: 1067 } });
      const t = texts(ctx).join(" | ");
      for (const w of ["Sample Agent", "Sample Realty", "(555) 010-0000", "example.com"]) assert.match(t, new RegExp(w.replace(/[()]/g, "\\$&")), `${type} ${w}`);
      assert.ok(ctx.log.filter((x) => x[0] === "drawImage").length >= 3, `${type}: photo + headshot + logo`);
      assert.match(t, new RegExp(cardText(type, L(), "en").title.toUpperCase()));
      assert.match(t, /SAMPLE – not a real property/);
    }
  });
  test("a card on a virtually staged photo carries the staged label; others do not", () => {
    const a = fakeCtx(); drawStoryCard(a, { type: "just_listed", lang: "en", listing: L(), branding, images: imgs, stagedLabel: "Virtually staged" });
    assert.ok(texts(a).includes("Virtually staged"));
    const b = fakeCtx(); drawStoryCard(b, { type: "just_listed", lang: "en", listing: L(), branding, images: imgs });
    assert.ok(!texts(b).includes("Virtually staged"));
  });
  test("a real (non-sample) listing carries no SAMPLE tag; open house without a date asks for one", () => {
    const real = normalizeListing({ ...SAMPLE_LISTING, source: "manual", openHouse: null });
    const ctx = fakeCtx(); drawStoryCard(ctx, { type: "open_house", lang: "en", listing: real, branding, images: imgs });
    assert.doesNotMatch(texts(ctx).join("|"), /SAMPLE/); assert.match(texts(ctx).join("|"), /Add the open house date and time/);
    assert.equal(cardText("open_house", real, "en").needs, "openHouse");
  });
  test("card wording passes the fair-housing and no-invented-facts checkers in EN and ES", () => {
    const l = L();
    for (const lang of ["en", "es"]) for (const type of CARD_TYPES) {
      const t = cardText(type, l, lang), s = [t.title, ...t.lines].join(". ");
      assert.deepEqual(checkFairHousing(s), [], `${lang} ${type}`);
      assert.deepEqual(checkFacts(s, l).filter((f) => f.severity === "block"), [], `${lang} ${type}: ${s}`);
    }
  });
  test("end slate draws the brand colors and contact; works without optional images", () => {
    const ctx = fakeCtx(); drawEndSlate(ctx, { lang: "en", listing: L(), branding, images: imgs });
    assert.ok(ctx.log.some((x) => x[0] === "set:fillStyle" && x[1] === "#112233"));
    assert.match(texts(ctx).join("|"), /\(555\) 010-0000/);
    const bare = fakeCtx(); assert.doesNotThrow(() => drawStoryCard(bare, { type: "just_listed", lang: "en", listing: L(), branding: {}, images: {} }));
  });
});

describe("honest photo fixes", () => {
  const px = (...p) => new Uint8ClampedArray(p);
  test("limits: brightness ±30, exposure ±1 stop, straighten ±5°; sky color off by default", () => {
    assert.deepEqual(LIMITS, { brightness: [-30, 30], exposure: [-1, 1], straighten: [-5, 5] });
    assert.deepEqual(cleanFix({ brightness: 99, exposure: -9, straighten: 40 }), { brightness: 30, exposure: -1, straighten: 5, sky_color: false });
    assert.equal(isNoop({}), true); assert.equal(isNoop({ sky_color: true }), false);
  });
  test("tone is a per-pixel mapping: same input -> same output, alpha untouched, zero change is a no-op", () => {
    const a = px(100, 120, 140, 255, 100, 120, 140, 7, 10, 10, 10, 255);
    const orig = Uint8ClampedArray.from(a);
    applyTone(a, {}); assert.deepEqual([...a], [...orig]);
    applyTone(a, { brightness: 10, exposure: 0.5 });
    assert.deepEqual([...a.slice(0, 3)], [...a.slice(4, 7)]); assert.equal(a[3], 255); assert.equal(a[7], 7);
    assert.ok(a[0] > 100 && a[2] > 140);
    const dark = px(100, 100, 100, 255); applyTone(dark, { exposure: -1 }); assert.equal(dark[0], 50);
  });
  test("sky color only touches pixels that are already sky-colored in the upper half", () => {
    const w = 2, h = 4, d = new Uint8ClampedArray(w * h * 4);
    const set = (x, y, r, g, b) => d.set([r, g, b, 255], (y * w + x) * 4);
    set(0, 0, 120, 160, 220); // sky, top half
    set(1, 0, 225, 215, 190); // beige wall in the top half
    set(0, 3, 120, 160, 220); // blue-ish thing in the bottom half (e.g. a rug)
    set(1, 3, 80, 80, 80);
    const before = Uint8ClampedArray.from(d);
    applySkyColor(d, w, h);
    assert.notDeepEqual([...d.slice(0, 3)], [...before.slice(0, 3)]);
    assert.deepEqual([...d.slice(4)], [...before.slice(4)]);
    assert.equal(isSkyPixel(225, 215, 190, 0, 4), false);
  });
  test("straighten scale hides the blank corners", () => {
    assert.equal(straightenScale(1600, 1067, 0), 1);
    assert.ok(straightenScale(1600, 1067, 3) > 1 && straightenScale(1600, 1067, 3) < 1.1);
  });
});

describe("export pack ZIP", () => {
  test("valid archive: unzip -t passes, names/contents/CRCs round-trip", () => {
    const enc = new TextEncoder();
    const files = [
      { name: "photos/mls/photo-1.jpg", data: new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]) },
      { name: "captions.txt", data: enc.encode("Just listed! 🏡 Café") },
      { name: "empty.txt", data: new Uint8Array(0) },
    ];
    const zip = createZip(files, new Date("2026-12-05T12:00:00"));
    const f = path.join(os.tmpdir(), `pack-${process.pid}.zip`); fs.writeFileSync(f, zip);
    try {
      const out = execFileSync("unzip", ["-t", f]).toString();
      assert.match(out, /No errors detected/);
      assert.equal(execFileSync("unzip", ["-p", f, "captions.txt"]).toString(), "Just listed! 🏡 Café");
      assert.match(execFileSync("unzip", ["-l", f]).toString(), /photos\/mls\/photo-1\.jpg/);
    } finally { fs.rmSync(f, { force: true }); }
    assert.equal(crc32(enc.encode("123456789")), 0xcbf43926);
  });
});

describe("camera moves", () => {
  test("validation: per-photo moves, default auto, unknown or too many rejected", () => {
    const base = validBody({ images: [{ data: JPEG.toString("base64") }, { data: JPEG.toString("base64") }] });
    assert.deepEqual(validateVideoRequest(base).motions, ["auto", "auto"]);
    assert.deepEqual(validateVideoRequest({ ...base, motions: ["orbit"] }).motions, ["orbit", "auto"]);
    assert.deepEqual(validateVideoRequest({ ...base, motions: ["push_in", "pan"] }).motions, ["push_in", "pan"]);
    assert.throws(() => validateVideoRequest({ ...base, motions: ["zoom"] }), (e) => e instanceof ValidationError && e.code === "bad_motion");
    assert.throws(() => validateVideoRequest({ ...base, motions: ["pan", "pan", "pan"] }), (e) => e.code === "bad_motion");
    assert.deepEqual(Object.keys(MOTIONS), ["auto", "push_in", "pan", "orbit"]);
  });
  test("the Omni prompt names each photo's move and says moves never change anything; all-auto leaves the prompt unchanged", () => {
    const p = buildPrompt("Tour.", 3, { motions: ["push_in", "auto", "orbit"] });
    assert.match(p, /Photo 1: slow, steady push-in/); assert.match(p, /Photo 3: gentle, small orbit/); assert.doesNotMatch(p, /Photo 2:/);
    assert.match(p, /never change, add, or reveal anything/);
    assert.equal(buildPrompt("Tour.", 2, { motions: ["auto", "auto"] }), buildPrompt("Tour.", 2));
    assert.equal(motionNote([]), "");
  });
  test("/api/video: moves reach the (fake) provider prompt, the job, and the export metadata", async () => {
    const { deps: d, provider } = deps();
    const res = mockRes();
    await createVideoHandler(d)(mockReq({ body: validBody({ motions: ["pan"] }) }), res);
    assert.equal(res.statusCode, 202);
    assert.match(provider.calls.lastStart.prompt, /Photo 1: slow horizontal pan/);
    assert.deepEqual(res.body.export_metadata.camera_motion, [{ photo: 1, move: "pan" }]);
    const bad = mockRes(); await createVideoHandler(d)(mockReq({ body: validBody({ motions: ["spin"] }) }), bad);
    assert.equal(bad.statusCode, 400);
  });
});

describe("photo fixes + end slate in the export plan", () => {
  const base = { secret: SECRET, account: "owner", duration: 8, ratio: "16:9" };
  test("fixes are recorded in the metadata with the policy and 'originals kept'", () => {
    const p = resolveStudio({ ...base, studio: { fixes: [{ photo: 1, brightness: 10, exposure: 0.3, straighten: -1.5 }, { photo: 2 }] }, images: [{ bytes: Buffer.from("a") }, { bytes: Buffer.from("b") }] });
    const f = p.export_metadata.photo_fixes;
    assert.equal(f.originals_kept, true); assert.match(f.policy, /Nothing is added, removed, replaced, or retouched/);
    assert.deepEqual(f.items, [{ photo: 1, brightness: 10, exposure: 0.3, straighten_deg: -1.5, sky_color: false }]);
  });
  test("out-of-range fixes and unknown photos are refused; sky color needs its own confirmation", () => {
    const imgs = [{ bytes: Buffer.from("a") }];
    for (const fx of [{ photo: 1, brightness: 50 }, { photo: 1, exposure: 2 }, { photo: 1, straighten: 9 }, { photo: 4, brightness: 5 }]) {
      assert.throws(() => resolveStudio({ ...base, studio: { fixes: [fx] }, images: imgs }), (e) => e.code === "bad_fix");
    }
    assert.throws(() => resolveStudio({ ...base, studio: { fixes: [{ photo: 1, sky_color: true }] }, images: imgs }), (e) => e.code === "ack_sky");
    const ok = resolveStudio({ ...base, studio: { fixes: [{ photo: 1, sky_color: true }], acknowledgements: { sky_color: true } }, images: imgs });
    assert.equal(ok.export_metadata.photo_fixes.items[0].sky_color, true);
  });
  test("end slate needs a saved branding profile and records only hashes of the images", () => {
    assert.throws(() => resolveStudio({ ...base, studio: { end_slate: true } }), (e) => e.code === "no_branding");
    const branding = normalizeBranding({ name: "Sample Agent", brokerage: "Sample Realty", phone: "(555) 010-0000", website: "example.com", headshot: durl(jpgBytes(), "image/jpeg") });
    const p = resolveStudio({ ...base, studio: { end_slate: true }, branding });
    assert.equal(p.finishing_plan.end_slate.position, "after_video");
    assert.equal(p.finishing_plan.end_slate.branding.phone, "(555) 010-0000");
    assert.match(p.finishing_plan.end_slate.branding.headshot_sha256, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(p), /base64/);
  });
  test("/api/video applies the agent's saved branding to the end slate", async () => {
    const { deps: d, redis } = deps();
    await call(d, { action: "brand_set", branding: { name: "Sample Agent", phone: "(555) 010-0000", website: "example.com" } });
    const res = mockRes();
    await createVideoHandler(d)(mockReq({ body: validBody({ studio: { end_slate: true } }) }), res);
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.finishing_plan.end_slate.branding.name, "Sample Agent");
    const noBrand = deps();
    const r2 = mockRes(); await createVideoHandler(noBrand.deps)(mockReq({ body: validBody({ studio: { end_slate: true } }) }), r2);
    assert.equal(r2.statusCode, 400); assert.equal(r2.body.code, "no_branding");
  });
});

describe("client share page", () => {
  async function seedJob(redis, over = {}) {
    const job = { id: "job-share-0001", account: "owner", status: "succeeded", videoUrl: "https://blob.example/raw.mp4", duration: 8, estimateCents: 56, createdAt: 1, ...over };
    await saveJob(redis, job, 1000); return job;
  }
  const withIds = (made) => { let n = 0; made.deps.newId = () => "share-id-000000" + String(++n).padStart(4, "0"); return made; };
  const pub = (d, body, opts) => call(d, { action: "publish", listing: sample(), lang: "en", ...body }, opts);
  test("publishes the job's video, facts, and the saved branding as a signed expiring link; sample is flagged", async () => {
    const { deps: d, redis } = withIds(deps());
    await call(d, { action: "brand_set", branding: { name: "Sample Agent", brokerage: "Sample Realty", phone: "(555) 010-0000", colors: { primary: "#112233" } } });
    await seedJob(redis);
    const r = await pub(d, { job_id: "job-share-0001", hero: durl(jpgBytes(), "image/jpeg") });
    assert.equal(r.statusCode, 200); assert.match(r.body.path, /^\/video-share\.html\?view=/);
    const v = verifyShareToken(SECRET, r.body.token, d.now());
    assert.equal(v.ok, true);
    const rec = await readShare(redis, v.id);
    const p = rec.presentation;
    assert.equal(p.kind, "video"); assert.equal(p.sample, true);
    assert.equal(p.video_url, "https://blob.example/raw.mp4"); assert.equal(p.branding.name, "Sample Agent");
    assert.ok(p.disclosures.some((x) => /AI-generated video/.test(x)));
    assert.equal(p.listing.address, "200 Example Lane (sample)");
  });
  test("a staged clip with no labeled export is not published; the page says it is held", async () => {
    const { deps: d, redis } = withIds(deps());
    const studio = buildStudioPlan({ duration: 8, photos: [{ index: 1, original_sha256: "a", staged_sha256: "b" }] });
    await seedJob(redis, { studio });
    const r = await pub(d, { job_id: "job-share-0001" });
    assert.equal(r.body.video_held, true);
    const rec = await readShare(redis, verifyShareToken(SECRET, r.body.token, d.now()).id);
    assert.equal(rec.presentation.video_url, ""); assert.equal(rec.presentation.virtually_staged, true);
    assert.ok(rec.presentation.disclosures.some((x) => /Virtually staged/.test(x)));
    await seedJob(redis, { studio: { ...studio, composed_url: "https://blob.example/labeled.mp4" } });
    const ok = await pub(d, { job_id: "job-share-0001" });
    const rec2 = await readShare(redis, verifyShareToken(SECRET, ok.body.token, d.now()).id);
    assert.equal(rec2.presentation.video_url, "https://blob.example/labeled.mp4");
  });
  test("someone else's job, bad cover photo, oversized page, and no storage are refused", async () => {
    const { deps: d, redis } = withIds(deps({ allowAgents: true }));
    await seedJob(redis, { account: "guest" });
    assert.equal((await pub(d, { job_id: "job-share-0001" })).statusCode, 404);
    assert.equal((await pub(d, { hero: "data:text/html;base64,AAAA" })).statusCode, 400);
    assert.equal((await pub(d, { hero: durl(jpgBytes(450 * 1024), "image/jpeg") })).statusCode, 413);
    assert.equal((await pub(deps({ storageOk: false }).deps, {})).statusCode, 503);
    const cover = await pub(d, { cover_staged: true });
    const rec = await readShare(redis, verifyShareToken(SECRET, cover.body.token, d.now()).id);
    assert.equal(rec.presentation.virtually_staged, true);
  });
});

describe("floor-plan walkthrough: coming soon", () => {
  test("the API answers 501 coming_soon and the provider never accepts anything", async () => {
    const { deps: d } = deps();
    const r = await call(d, { action: "floorplan", image: "data:image/png;base64,AAAA" });
    assert.equal(r.statusCode, 501); assert.equal(r.body.code, "coming_soon");
    await assert.rejects(() => createStubProviders().walk({}), ComingSoonError);
    await assert.rejects(() => createStudioProviders({ VIDEO_STUDIO_LIVE: "1" }).walk({}), (e) => e.code === "coming_soon");
  });
});

describe("options advertise part 2", () => {
  test("platforms, motions, fix limits, default colors; captions cap shown for agents", async () => {
    const o = deps({ allowAgents: true });
    const r = await call(o.deps, { action: "options" }, { token: guestToken() });
    assert.deepEqual(Object.keys(r.body.platforms), PLATFORM_IDS);
    assert.deepEqual(Object.keys(r.body.motions), ["auto", "push_in", "pan", "orbit"]);
    assert.deepEqual(r.body.fix_limits.brightness, [-30, 30]);
    assert.equal(r.body.caps.captions.cap, 20);
    assert.match(r.body.fix_policy, /original is kept/);
  });
});
