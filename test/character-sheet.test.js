// Character Sheet tests: layout spec, consent gate, billing (free first
// sheet once, 0.5 credit after, refund on failure), flag-off 404, account
// scoping, and the standalone page's separation from the agent app.
// No network, no paid calls: stub/fake generators and in-memory Redis.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  FLAG, SHEET_PROMPT, buildSheetRequest, validateSheetRequest,
  createStubSheetGenerator, characterSheetEnabled,
} from "../lib/character-sheet.js";
import { createCharacterSheetHandler } from "../api/character-sheet.js";
import { packById, SHEET_DEBIT_TENTHS } from "../lib/billing-config.js";
import { creditTopup, getBalanceTenths, freeSheetUsed } from "../lib/billing-store.js";
import { ProviderCallError } from "../lib/ai-providers.js";
import { sign } from "../lib/auth.js";
import { MemoryRedis, mockReq, mockRes, SECRET, JPEG, PNG, GIF } from "./helpers.js";

const b64 = (buf) => ({ data: buf.toString("base64") });
const goodPhotos = () => ({ front: b64(JPEG), face: b64(PNG) });
const goodBody = (over = {}) => ({ action: "create", consent: true, outfitLabel: "Navy blazer", photos: goodPhotos(), ...over });

function sheetDeps({ env = {}, redis = new MemoryRedis(), generator = createStubSheetGenerator(), uploads = [] } = {}) {
  let n = 0;
  const deps = {
    env: { APP_SECRET: SECRET, [FLAG]: "1", ...env },
    storageConfig: () => ({ ok: true, missing: [], redisUrl: "x", redisToken: "x", blobToken: "x" }),
    makeRedis: () => redis,
    makeBlob: () => ({ putAsset: async (path, bytes, contentType) => { uploads.push({ path, bytes, contentType }); return `https://blob.example/${path}`; } }),
    makeGenerator: () => generator,
    now: () => 1_796_400_000_000,
    newId: () => `cs_t${++n}`,
  };
  return { deps, redis, generator, uploads };
}

async function call(deps, body, token) {
  const handler = createCharacterSheetHandler(deps);
  const res = mockRes();
  await handler(mockReq(token ? { body, token } : { body }), res);
  return res;
}

describe("layout request (the approved sheet spec)", () => {
  test("prompt carries the three-panel 16:9 grey-background layout and constraints", () => {
    const p = SHEET_PROMPT;
    assert.match(p, /16:9/);
    assert.match(p, /2752x1536/);
    assert.match(p, /three panels side by side/);
    assert.match(p, /medium-grey/);
    assert.match(p, /full body from the front/);
    assert.match(p, /full body from the back/);
    assert.match(p, /close-up of the face and shoulders/);
    assert.match(p, /same face, hair, facial hair, skin tone, age, build and outfit/);
    assert.match(p, /exactly as they appear/);
    assert.match(p, /Photorealistic/);
    assert.match(p, /No text, no labels, no watermark, no props, no other people/);
  });

  test("request body uses the staging image shape at 16:9 with every reference photo", () => {
    const images = [
      { bytes: JPEG, mime_type: "image/jpeg" },
      { bytes: PNG, mime_type: "image/png" },
      { bytes: JPEG, mime_type: "image/jpeg" },
    ];
    const body = buildSheetRequest({ model: "gemini-nano-banana-2.1", images });
    assert.equal(body.model, "gemini-nano-banana-2.1");
    assert.equal(body.response_format.type, "image");
    assert.equal(body.response_format.aspect_ratio, "16:9");
    assert.equal(body.input[0].type, "text");
    assert.equal(body.input[0].text, SHEET_PROMPT);
    assert.equal(body.input.length, 1 + images.length);
    assert.equal(body.input[1].type, "image");
    assert.equal(body.input[1].mime_type, "image/jpeg");
  });
});

describe("validation + consent", () => {
  test("missing consent is rejected with the likeness code", () => {
    assert.throws(
      () => validateSheetRequest({ photos: goodPhotos() }),
      (e) => e.code === "ack_consent" && e.status === 400,
    );
    assert.throws(
      () => validateSheetRequest({ consent: false, photos: goodPhotos() }),
      (e) => e.code === "ack_consent",
    );
  });

  test("handler rejects a create without consent before generating or charging", async () => {
    const { deps, redis, generator } = sheetDeps();
    await creditTopup(redis, "owner", packById("p20"), "sess_consent", 1000);
    const res = await call(deps, { action: "create", photos: goodPhotos() });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "ack_consent");
    assert.equal(generator.calls.generate, 0);
    assert.equal(await getBalanceTenths(redis, "owner"), 200);
    assert.equal(await freeSheetUsed(redis, "owner"), false);
  });

  test("required photos are enforced; optional ones are not", () => {
    assert.throws(() => validateSheetRequest({ consent: true, photos: { face: b64(PNG) } }), (e) => e.code === "missing_front_photo");
    assert.throws(() => validateSheetRequest({ consent: true, photos: { front: b64(JPEG) } }), (e) => e.code === "missing_face_photo");
    const ok = validateSheetRequest({ consent: true, photos: goodPhotos() });
    assert.equal(ok.orderedImages.length, 2);
    const full = validateSheetRequest({
      consent: true, outfitLabel: "  Tan   suit ",
      photos: { ...goodPhotos(), leftProfile: b64(JPEG), rightProfile: b64(JPEG), outfit: b64(JPEG) },
    });
    assert.equal(full.orderedImages.length, 5);
    assert.equal(full.outfitLabel, "Tan suit");
  });

  test("non-image uploads are rejected by the shared decoder", () => {
    assert.throws(
      () => validateSheetRequest({ consent: true, photos: { front: b64(GIF), face: b64(PNG) } }),
      (e) => e.code === "bad_image_type",
    );
  });
});

describe("billing: free first sheet, 0.5 credit after, refunds", () => {
  test("first sheet is free exactly once; the second charges 0.5 credit", async () => {
    const { deps, redis, uploads } = sheetDeps();
    await creditTopup(redis, "owner", packById("p20"), "sess_free", 1000);

    const first = await call(deps, goodBody());
    assert.equal(first.statusCode, 200);
    assert.equal(first.body.free, true);
    assert.equal(first.body.balanceCredits, 20);
    assert.equal(await getBalanceTenths(redis, "owner"), 200);
    assert.equal(uploads.length, 1);
    assert.match(uploads[0].path, /^character-sheets\/owner\//);

    const second = await call(deps, goodBody({ outfitLabel: "Tan suit" }));
    assert.equal(second.statusCode, 200);
    assert.equal(second.body.free, false);
    assert.equal(second.body.balanceCredits, 19.5);
    assert.equal(await getBalanceTenths(redis, "owner"), 200 - SHEET_DEBIT_TENTHS);
  });

  test("a paid sheet with no balance is refused before generating", async () => {
    const { deps, generator } = sheetDeps();
    const first = await call(deps, goodBody());
    assert.equal(first.statusCode, 200);
    const second = await call(deps, goodBody({ outfitLabel: "Tan suit" }));
    assert.equal(second.statusCode, 402);
    assert.equal(second.body.code, "insufficient_credits");
    assert.equal(generator.calls.generate, 1);
  });

  test("generation failure refunds the 0.5 credit charge", async () => {
    const failing = { stub: false, async generate() { throw new ProviderCallError("The sheet service returned no picture."); } };
    const { deps, redis } = sheetDeps({ generator: failing });
    await creditTopup(redis, "owner", packById("p20"), "sess_refund", 1000);
    // Burn the free sheet with a working generator first.
    const okDeps = { ...deps, makeGenerator: () => createStubSheetGenerator() };
    const first = await call(okDeps, goodBody());
    assert.equal(first.statusCode, 200);
    assert.equal(await getBalanceTenths(redis, "owner"), 200);

    const failed = await call(deps, goodBody({ outfitLabel: "Tan suit" }));
    assert.equal(failed.statusCode, 502);
    assert.equal(await getBalanceTenths(redis, "owner"), 200, "the debit was refunded in full");
  });

  test("a failed FREE generation does not burn the free sheet", async () => {
    const failing = { stub: false, async generate() { throw new ProviderCallError("boom"); } };
    const { deps, redis } = sheetDeps({ generator: failing });
    const failed = await call(deps, goodBody());
    assert.equal(failed.statusCode, 502);
    assert.equal(await freeSheetUsed(redis, "owner"), false);
    const okDeps = { ...deps, makeGenerator: () => createStubSheetGenerator() };
    const retry = await call(okDeps, goodBody());
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.free, true);
  });
});

describe("feature flag", () => {
  test("flag helper reads CHARACTER_SHEET_ENABLED like the other flags", () => {
    assert.equal(characterSheetEnabled({}), false);
    assert.equal(characterSheetEnabled({ [FLAG]: "0" }), false);
    assert.equal(characterSheetEnabled({ [FLAG]: "1" }), true);
    assert.equal(characterSheetEnabled({ [FLAG]: "true" }), true);
  });

  test("with the flag off the API answers 404 for every action", async () => {
    const { deps } = sheetDeps({ env: { [FLAG]: "" } });
    // sheetDeps sets the flag to "1" by default; strip it back off here.
    deps.env = { APP_SECRET: SECRET };
    for (const body of [goodBody(), { action: "list" }, { action: "download", id: "x" }]) {
      const res = await call(deps, body);
      assert.equal(res.statusCode, 404);
      assert.equal(res.body.code, "not_found");
    }
  });
});

describe("account scoping", () => {
  test("sheets are listed per account and cannot be downloaded by another account", async () => {
    const { deps } = sheetDeps();
    const made = await call(deps, goodBody());
    assert.equal(made.statusCode, 200);
    const id = made.body.sheet.id;

    const mine = await call(deps, { action: "list" });
    assert.equal(mine.body.sheets.length, 1);
    assert.equal(mine.body.sheets[0].outfit, "Navy blazer");
    assert.equal(mine.body.freeSheetAvailable, false);

    const other = sign(SECRET, undefined, "guest");
    const otherList = await call(deps, { action: "list" }, other);
    assert.equal(otherList.body.sheets.length, 0);
    const stolen = await call(deps, { action: "download", id }, other);
    assert.equal(stolen.statusCode, 404);

    const dl = await call(deps, { action: "download", id });
    assert.equal(dl.statusCode, 200);
    assert.match(dl.body.sheet.url, /^https:\/\/blob\.example\/character-sheets\/owner\//);
  });

  test("one sheet per outfit: regenerating an outfit replaces its record", async () => {
    const { deps } = sheetDeps();
    await creditTopup(deps.makeRedis(), "owner", packById("p20"), "sess_outfit", 1000);
    await call(deps, goodBody());
    await call(deps, goodBody()); // same outfit label again
    const list = await call(deps, { action: "list" });
    assert.equal(list.body.sheets.length, 1);
    await call(deps, goodBody({ outfitLabel: "Tan suit" }));
    const list2 = await call(deps, { action: "list" });
    assert.equal(list2.body.sheets.length, 2);
  });

  test("requests without a signed-in account are refused", async () => {
    const { deps } = sheetDeps();
    const handler = createCharacterSheetHandler(deps);
    const res = mockRes();
    await handler(mockReq({ body: { action: "list" }, token: null }), res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, "auth_required");
  });
});

describe("standalone page separation", () => {
  test("the page is self-contained and never points into the agent app", async () => {
    const html = await readFile(new URL("../public/character-sheet.html", import.meta.url), "utf8");
    // It has its own auth + maker + gallery, on this page only.
    assert.match(html, /\/api\/accounts/);
    assert.match(html, /\/api\/character-sheet/);
    assert.match(html, /waiting for the owner's approval/);
    assert.match(html, /Front full-body photo/);
    assert.match(html, /Face close-up/);
    assert.match(html, /Left profile/);
    assert.match(html, /Right profile/);
    assert.match(html, /outfit/i);
    assert.match(html, /agreed to have an AI likeness/);
    // No redirect and no link into the agent desk or its data features.
    assert.doesNotMatch(html, /app\.html/i);
    assert.doesNotMatch(html, /crm/i);
    assert.doesNotMatch(html, /dotloop/i);
    assert.doesNotMatch(html, /mls/i);
    assert.doesNotMatch(html, /location\s*\.\s*(href|replace|assign)/);
    assert.doesNotMatch(html, /\/api\/(crm|dotloop|video|tours|idx)/);
  });

  test("the page resizes photos in the browser before upload", async () => {
    const html = await readFile(new URL("../public/character-sheet.html", import.meta.url), "utf8");
    // Same approach as public/video.html: longest edge ~1600 px, JPEG out,
    // drawn through a canvas so only the size changes, never the content.
    assert.match(html, /MAX_EDGE = 1600/);
    assert.match(html, /Math\.min\(1, MAX_EDGE \/ Math\.max\(w, h\)\)/);
    assert.match(html, /drawImage\(img, 0, 0, c\.width, c\.height\)/);
    assert.match(html, /toDataURL\("image\/jpeg", 0\.85\)/);
    assert.match(html, /resized in your browser before upload/);
    // The photos are read through the resizing reader, not uploaded raw.
    assert.match(html, /await readFile\(el\("fFront"\)\)/);
    assert.match(html, /await readFile\(el\("fFace"\)\)/);
    assert.doesNotMatch(html, /readAsDataURL/);
    // An oversized combined request gets a clear message, not a silent fail.
    assert.match(html, /MAX_PAYLOAD = 4 \* 1024 \* 1024/);
    assert.match(html, /JSON\.stringify\(payload\)\.length > MAX_PAYLOAD/);
    assert.match(html, /still too large together, even after resizing/);
  });
});
