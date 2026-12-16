const DEFAULT_MODEL_CALL_USD = 0.01;

/** Sum the Tirion cost (USD) recorded across ledger records. */
export function sumTirionUsd(records) {
  let total = 0;
  for (const record of records ?? []) {
    if (typeof record.usd === "number") total += record.usd;
    else if (typeof record.cost === "number") total += record.cost;
  }
  return total;
}

/**
 * The shift's running cost: Tirion spend already recorded in the ledger plus
 * the crew's own model calls (a flat estimate each). `canSpend(next)` answers
 * whether one more step of `next` USD stays inside the shift budget.
 */
export class Budget {
  constructor({
    budgetUSD,
    ledger,
    modelCallCostUSD = DEFAULT_MODEL_CALL_USD,
    modelCalls = 0,
  } = {}) {
    if (typeof budgetUSD !== "number" || !Number.isFinite(budgetUSD) || budgetUSD < 0) {
      throw new Error("budgetUSD must be a number >= 0");
    }
    if (typeof modelCallCostUSD !== "number" || !Number.isFinite(modelCallCostUSD) || modelCallCostUSD < 0) {
      throw new Error("modelCallCostUSD must be a number >= 0");
    }
    this.budgetUSD = budgetUSD;
    this.ledger = ledger;
    this.modelCallCostUSD = modelCallCostUSD;
    this.modelCalls = modelCalls;
  }

  tirionUsd() {
    return sumTirionUsd(this.ledger.all());
  }

  modelUsd() {
    return this.modelCalls * this.modelCallCostUSD;
  }

  spentUsd() {
    return this.tirionUsd() + this.modelUsd();
  }

  addModelCall(count = 1) {
    this.modelCalls += count;
    return this.modelCalls;
  }

  canSpend(next = 0) {
    return this.spentUsd() + next <= this.budgetUSD;
  }
}

export { DEFAULT_MODEL_CALL_USD };
