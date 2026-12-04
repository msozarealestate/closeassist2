import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { createVideoHandler } from "../api/video.js";
import { createVideoJobHandler } from "../api/video-job.js";
import { fakeProvider, makeDeps, mockReq, mockRes, validBody, guestToken, ownerToken } from "./helpers.js";
import { creditTopup, getBalanceTenths } from "../lib/billing-store.js";
import { packById } from "../lib/billing-config.js";
import { loadJob } from "../lib/video-store.js";

const KV_ENV = { KV_REST_API_URL: "https://redis.example", KV_REST_API_TOKEN: "t" };

function agentDeps(opts = {}) {
  const made = makeDeps({ env: KV_ENV, ...opts });
  made.deps.allowAgents = true;
  return made;
}

async function startAs(deps, token, over = {}) {
  const res = mockRes();
  await createVideoHandler(deps)(mockReq({ token, body: validBody(over) }), res);
  return res;
}

describe("video billing gate", () => {
  test("guest is still blocked while the rollout switch is off", async () => {
    const { deps } = makeDeps({ env: KV_ENV });
    const res = await startAs(deps, guestToken());
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, "owner_only");
  });

  test("guest with no credits gets a 402 with the price and balance, and nothing starts", async () => {
    const { deps, provider } = agentDeps();
    const res = await startAs(deps, guestToken());
    assert.equal(res.statusCode, 402);
    assert.equal(res.body.code, "insufficient_credits");
    assert.equal(res.body.neededCredits, 5.5);
    assert.equal(res.body.balanceCredits, 0);
    assert.equal(provider.calls.start, 0);
  });

  test("a topped-up guest is debited the display credits and the job carries the billing record", async () => {
    const { deps, redis } = agentDeps();
    await creditTopup(redis, "guest", packById("p20"), "cs_seed", deps.now());
    const res = await startAs(deps, guestToken());
    assert.equal(res.statusCode, 202);
    assert.equal(await getBalanceTenths(redis, "guest"), 200 - 55);
    const job = await loadJob(redis, res.body.job_id);
    assert.equal(job.account, "guest");
    assert.equal(job.billing.account, "guest");
    assert.equal(job.billing.tenths, 55);
  });

  test("a provider start failure refunds the debit in full", async () => {
    const provider = fakeProvider({ start: async () => { throw new Error("Gemini refused."); } });
    const { deps, redis } = agentDeps({ provider });
    await creditTopup(redis, "guest", packById("p20"), "cs_seed", deps.now());
    const res = await startAs(deps, guestToken());
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.code, "provider_failed");
    assert.equal(await getBalanceTenths(redis, "guest"), 200);
  });

  test("a failed render refunds the credits once, via the job poll", async () => {
    const provider = fakeProvider({ get: async (id) => ({ id, status: "failed", error: "Render died." }) });
    const { deps, redis } = agentDeps({ provider });
    await creditTopup(redis, "guest", packById("p20"), "cs_seed", deps.now());
    const started = await startAs(deps, guestToken());
    assert.equal(started.statusCode, 202);
    assert.equal(await getBalanceTenths(redis, "guest"), 145);

    const poll = mockRes();
    await createVideoJobHandler(deps)(mockReq({ method: "GET", token: guestToken(), query: { id: started.body.job_id } }), poll);
    assert.equal(poll.body.status, "failed");
    assert.equal(await getBalanceTenths(redis, "guest"), 200);

    const again = mockRes();
    await createVideoJobHandler(deps)(mockReq({ method: "GET", token: guestToken(), query: { id: started.body.job_id } }), again);
    assert.equal(await getBalanceTenths(redis, "guest"), 200);
  });

  test("the owner is never debited, even with the rollout switch on", async () => {
    const { deps, redis } = agentDeps();
    const res = await startAs(deps, ownerToken());
    assert.equal(res.statusCode, 202);
    const job = await loadJob(redis, res.body.job_id);
    assert.equal(job.account, "owner");
    assert.equal(job.billing, undefined);
    assert.equal(await getBalanceTenths(redis, "owner"), 0);
  });

  test("a guest cannot poll the owner's job", async () => {
    const { deps } = agentDeps();
    const started = await startAs(deps, ownerToken());
    const poll = mockRes();
    await createVideoJobHandler(deps)(mockReq({ method: "GET", token: guestToken(), query: { id: started.body.job_id } }), poll);
    assert.equal(poll.statusCode, 404);
  });
});
