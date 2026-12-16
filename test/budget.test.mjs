import { test } from "node:test";
import assert from "node:assert/strict";
import { Budget, DEFAULT_MODEL_CALL_USD, sumTirionUsd } from "../src/budget.mjs";
import { Ledger } from "../src/ledger.mjs";

test("sumTirionUsd sums usd and cost fields and ignores others", () => {
  assert.equal(
    sumTirionUsd([{ usd: 0.5 }, { cost: 0.25 }, { usd: "not a number" }, { other: 1 }]),
    0.75,
  );
  assert.equal(sumTirionUsd([]), 0);
});

test("Budget totals ledger Tirion spend and model call estimates", () => {
  const ledger = {
    all: () => [{ usd: 0.4 }, { usd: 0.1 }],
  };
  const budget = new Budget({ budgetUSD: 3, ledger, modelCallCostUSD: 0.01, modelCalls: 2 });
  assert.equal(budget.tirionUsd(), 0.5);
  assert.equal(budget.modelUsd(), 0.02);
  assert.equal(budget.spentUsd(), 0.52);
});

test("canSpend compares spent plus the next amount against the budget", () => {
  const budget = new Budget({
    budgetUSD: 1,
    ledger: { all: () => [{ usd: 0.6 }] },
    modelCalls: 0,
  });
  assert.equal(budget.canSpend(0.4), true);
  assert.equal(budget.canSpend(0.41), false);
  assert.equal(budget.canSpend(), true);
});

test("addModelCall counts crew model calls", () => {
  const budget = new Budget({ budgetUSD: 1, ledger: { all: () => [] } });
  assert.equal(budget.addModelCall(), 1);
  assert.equal(budget.addModelCall(3), 4);
  assert.equal(budget.modelUsd(), 4 * DEFAULT_MODEL_CALL_USD);
});

test("Budget rejects bad numbers", () => {
  assert.throws(() => new Budget({ budgetUSD: -1, ledger: { all: () => [] } }), /budgetUSD/);
  assert.throws(
    () => new Budget({ budgetUSD: 1, ledger: { all: () => [] }, modelCallCostUSD: -1 }),
    /modelCallCostUSD/,
  );
});

test("Budget reads real ledger records through Ledger.all", () => {
  const ledger = new Ledger({ path: "/nonexistent/ledger.jsonl" });
  const budget = new Budget({ budgetUSD: 1, ledger });
  assert.equal(budget.tirionUsd(), 0);
});
