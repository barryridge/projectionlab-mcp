// Tests for V5 export normalization and API-key redaction.
// Run with: npm test   (builds first, then runs node --test against dist/)
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeExport, toRawPlans, todayRoster, looksLikeExport } from "../dist/normalize.js";
import { scrub } from "../dist/scrub.js";

// Minimal ProjectionLab V5 (app 5.0.1) envelope, same structure as a real export.
function v5Fixture() {
  return {
    schema: 1,
    exportedAt: 1797717221948,
    documents: {
      settings: {
        lastUpdated: 1797717221948,
        schema: 5,
        plugins: { apiKey: "00000000-0000-0000-0000-000000000000", enabled: true },
        plan: { activeId: "plan-b", baselineId: "plan-a" },
      },
      accountHistory: { "acc-check": { 2026: { schema: 5, kind: "account", balance: { "2026-11-30": 1 } } } },
      currentFinances: {
        schema: 5,
        lastUpdated: 1797705408851,
        location: {},
        household: { partnerStatus: "single", people: { me: {} } },
        accounts: {
          "acc-check": { id: "acc-check", kind: "account", type: "savings", name: "Checking", balance: 100, order: 1 },
          "acc-sav": { id: "acc-sav", kind: "account", type: "savings", name: "Savings", balance: 50, order: 0 },
          "acc-brk": { id: "acc-brk", kind: "account", type: "taxable", name: "Brokerage", balance: 1000, costBasis: 900, order: 0 },
          "acc-ira": { id: "acc-ira", kind: "account", type: "ira", name: "IRA", balance: 500, order: 1 },
          "car": { id: "car", kind: "real-asset", type: "car", name: "Car", value: 20000, purchasePrice: 50000, order: 0 },
          "pc": { id: "pc", kind: "real-asset", type: "other", name: "PC", value: 3000, order: 1 },
          "loan": { id: "loan", kind: "debt", type: "auto-loan", name: "Car Loan", balance: 7000, securedByAssetId: "car", order: 0 },
          "old": { id: "old", kind: "debt", type: "other", name: "Old debt", balance: 0, archivedOn: "2026-11-25", order: 1 },
        },
      },
      plans: [
        { id: "plan-b", name: "B", meta: { index: 1 }, lastUpdated: 1797703235641, accounts: { events: [] } },
        { id: "plan-a", name: "A", meta: { index: 0 }, lastUpdated: 1795651667420, accounts: { events: [] } },
      ],
    },
  };
}

test("detects V5 and legacy shapes", () => {
  assert.equal(looksLikeExport(v5Fixture()), true);
  assert.equal(looksLikeExport({ today: {} }), true);
  assert.equal(looksLikeExport({ foo: 1 }), false);
  assert.equal(normalizeExport({ today: {}, plans: [] })._format, "legacy");
});

test("V5 accounts are bucketed into legacy lists, archived records skipped", () => {
  const d = normalizeExport(v5Fixture());
  assert.equal(d._format, "v5");
  assert.deepEqual(d.today.savingsAccounts.map((a) => a.id), ["acc-sav", "acc-check"]); // sorted by order
  assert.deepEqual(d.today.investmentAccounts.map((a) => a.id), ["acc-brk", "acc-ira"]);
  assert.deepEqual(d.today.assets.map((a) => a.id), ["car", "pc"]);
  assert.deepEqual(d.today.debts.map((a) => a.id), ["loan"]);
  assert.equal(todayRoster(d).length, 7);
});

test("real assets expose amount = value and the secured loan's balance", () => {
  const car = normalizeExport(v5Fixture()).today.assets.find((a) => a.id === "car");
  assert.equal(car.amount, 20000);
  assert.equal(car.value, 20000);
  assert.equal(car.balance, 7000);
  assert.equal(car.loanId, "loan");
  const pc = normalizeExport(v5Fixture()).today.assets.find((a) => a.id === "pc");
  assert.equal(pc.balance, undefined);
});

test("active/main come from settings.plan; plans sorted by meta.index", () => {
  const d = normalizeExport(v5Fixture());
  assert.deepEqual(d.plans.map((p) => p.id), ["plan-a", "plan-b"]);
  assert.equal(d.plans.find((p) => p.active).id, "plan-b");
  assert.equal(d.plans.find((p) => p.main).id, "plan-a");
  assert.equal(d.activePlanId, "plan-b");
  assert.equal(d.mainPlanId, "plan-a");
  assert.equal(d.today.partnerStatus, "single");
});

test("meta.lastUpdated freshness token ignores settings.lastUpdated", () => {
  const d = normalizeExport(v5Fixture());
  assert.equal(d.meta.lastUpdated, 1797705408851);
  const f = v5Fixture();
  f.documents.settings.lastUpdated = 9e12;
  assert.equal(normalizeExport(f).meta.lastUpdated, 1797705408851);
});

test("toRawPlans strips synthetic fields on V5 only", () => {
  const d = normalizeExport(v5Fixture());
  for (const p of toRawPlans(d.plans, "v5")) {
    assert.equal("active" in p, false);
    assert.equal("main" in p, false);
  }
  const legacy = [{ id: "x", active: true }];
  assert.equal(toRawPlans(legacy, "legacy")[0].active, true);
});

test("scrub redacts the API key in raw V5, normalized V5 and legacy shapes", () => {
  const KEY = "00000000-0000-0000-0000-000000000000";
  const raw = scrub(v5Fixture());
  assert.equal(raw.documents.settings.plugins.apiKey, "[redacted]");
  assert.equal(JSON.stringify(raw).includes(KEY), false);

  const norm = scrub(normalizeExport(v5Fixture()));
  assert.equal(JSON.stringify(norm).includes(KEY), false);

  const legacy = scrub({ settings: { plugins: { apiKey: KEY } }, today: {} });
  assert.equal(legacy.settings.plugins.apiKey, "[redacted]");

  // scrub must not mutate its input
  const input = v5Fixture();
  scrub(input);
  assert.equal(input.documents.settings.plugins.apiKey, KEY);
});
