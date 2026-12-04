import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { PACKS, packById, packBonusPercent, creditsToTenths, tenthsToCredits, SHEET_DEBIT_TENTHS } from "../lib/billing-config.js";
import {
  getBalanceTenths, creditTopup, debit, refundDebit, listTxns, claimFreeSheet, freeSheetUsed,
} from "../lib/billing-store.js";

class MemoryRedis {
  constructor() { this.kv = new Map(); this.lists = new Map(); }
  async get(k) { return this.kv.has(k) ? this.kv.get(k) : null; }
  async set(k, v) { this.kv.set(k, String(v)); return "OK"; }
  async setNx(k, v) { if (this.kv.has(k)) return false; this.kv.set(k, String(v)); return true; }
  async incrBy(k, n) { const next = (Number(this.kv.get(k)) || 0) + Math.trunc(n); this.kv.set(k, String(next)); return next; }
  async lpush(k, v) { const a = this.lists.get(k) || []; a.unshift(v); this.lists.set(k, a); return a.length; }
  async lrange(k, start, stop) { const a = this.lists.get(k) || []; return a.slice(start, stop + 1); }
  async ltrim(k, start, stop) { const a = this.lists.get(k) || []; this.lists.set(k, a.slice(start, stop + 1)); return "OK"; }
}

const ACCT = "owner";
const fresh = () => new MemoryRedis();

describe("pack table (decided 2026-12-04)", () => {
  test("four packs at the decided prices and credits", () => {
    assert.deepEqual(
      PACKS.map((p) => [p.id, p.priceUsd, p.credits]),
      [["p20", 20, 20], ["p40", 40, 46], ["p75", 75, 94], ["p150", 150, 200]],
    );
  });
  test("bonus percentages are 0 / 15 / 25 / 33", () => {
    assert.deepEqual(PACKS.map(packBonusPercent), [0, 15, 25, 33]);
  });
  test("packById finds known packs and rejects unknown ones", () => {
    assert.equal(packById("p40").credits, 46);
    assert.equal(packById("nope"), null);
  });
});

describe("tenths math", () => {
  test("half credits are exact", () => {
    assert.equal(creditsToTenths(0.5), 5);
    assert.equal(SHEET_DEBIT_TENTHS, 5);
    assert.equal(tenthsToCredits(5), 0.5);
    assert.equal(creditsToTenths(10.5), 105);
    assert.equal(tenthsToCredits(creditsToTenths(46)), 46);
  });
});

describe("ledger", () => {
  test("topup credits the balance and records a txn", async () => {
    const r = fresh();
    const res = await creditTopup(r, ACCT, packById("p40"), "sess_1", 1000);
    assert.equal(res.credited, true);
    assert.equal(res.balanceTenths, 460);
    assert.equal(await getBalanceTenths(r, ACCT), 460);
    const txns = await listTxns(r, ACCT);
    assert.equal(txns.length, 1);
    assert.equal(txns[0].kind, "topup");
    assert.equal(txns[0].tenths, 460);
    assert.equal(txns[0].balanceAfter, 460);
  });

  test("a replayed topup (same session ref) does not double-credit", async () => {
    const r = fresh();
    await creditTopup(r, ACCT, packById("p20"), "sess_9", 1000);
    const again = await creditTopup(r, ACCT, packById("p20"), "sess_9", 2000);
    assert.equal(again.credited, false);
    assert.equal(await getBalanceTenths(r, ACCT), 200);
  });

  test("debit draws down; insufficient balance is refused and never goes negative", async () => {
    const r = fresh();
    await creditTopup(r, ACCT, packById("p20"), "sess_1", 1000);
    const ok = await debit(r, ACCT, 70, "video", "job_1", 1100); // a 10s video = 7 credits
    assert.equal(ok.ok, true);
    assert.equal(ok.balanceTenths, 130);
    const no = await debit(r, ACCT, 105 + 100, "video", "job_2", 1200);
    assert.equal(no.ok, false);
    assert.equal(no.reason, "insufficient");
    assert.equal(await getBalanceTenths(r, ACCT), 130);
  });

  test("half-credit sheet debit works in tenths", async () => {
    const r = fresh();
    await creditTopup(r, ACCT, packById("p20"), "sess_1", 1000);
    const res = await debit(r, ACCT, SHEET_DEBIT_TENTHS, "sheet", "sheet_2", 1100);
    assert.equal(res.ok, true);
    assert.equal(tenthsToCredits(res.balanceTenths), 19.5);
  });

  test("refund restores a debit exactly once", async () => {
    const r = fresh();
    await creditTopup(r, ACCT, packById("p20"), "sess_1", 1000);
    await debit(r, ACCT, 55, "video", "job_7", 1100); // an 8s video = 5.5 credits
    const back = await refundDebit(r, ACCT, "job_7", 1200);
    assert.equal(back.refunded, true);
    assert.equal(back.balanceTenths, 200);
    const twice = await refundDebit(r, ACCT, "job_7", 1300);
    assert.equal(twice.refunded, false);
    assert.equal(await getBalanceTenths(r, ACCT), 200);
  });

  test("refund of an unknown ref fails cleanly", async () => {
    const r = fresh();
    const res = await refundDebit(r, ACCT, "nope", 1000);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "unknown_ref");
  });

  test("accounts are isolated", async () => {
    const r = fresh();
    await creditTopup(r, "agent-a", packById("p150"), "sess_a", 1000);
    assert.equal(await getBalanceTenths(r, "agent-a"), 2000);
    assert.equal(await getBalanceTenths(r, "agent-b"), 0);
  });
});

describe("free first character sheet", () => {
  test("claimable exactly once per account", async () => {
    const r = fresh();
    assert.equal(await freeSheetUsed(r, ACCT), false);
    assert.equal(await claimFreeSheet(r, ACCT), true);
    assert.equal(await freeSheetUsed(r, ACCT), true);
    assert.equal(await claimFreeSheet(r, ACCT), false);
  });
});
