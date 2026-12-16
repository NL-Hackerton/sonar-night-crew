import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_LEDGER_PATH = resolve(ROOT, "state", "ledger.jsonl");

export const STATUSES = Object.freeze([
  "queued",
  "triaged",
  "fixing",
  "verifying",
  "reworking",
  "merged",
  "skipped",
  "human",
  "failed",
  "crew_error",
]);

export class Ledger {
  constructor({ path = DEFAULT_LEDGER_PATH, now = () => new Date(), shiftId } = {}) {
    this.path = path;
    this.now = now;
    this.shiftId = shiftId;
  }

  /** Append one JSONL line atomically; returns the stored record. */
  append(record) {
    if (typeof record !== "object" || record === null || Array.isArray(record)) {
      throw new Error("record must be an object");
    }
    if (typeof record.issueKey !== "string" || record.issueKey.length === 0) {
      throw new Error("issueKey is required");
    }
    if (typeof record.target !== "string" || record.target.length === 0) {
      throw new Error("target is required");
    }
    if (!STATUSES.includes(record.status)) {
      throw new Error(`invalid status: ${record.status}`);
    }

    const entry = { ts: this.now().toISOString(), ...record };
    if (typeof this.shiftId === "string" && this.shiftId.length > 0) {
      entry.shiftId = this.shiftId;
    }
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
    return entry;
  }

  #records() {
    if (!existsSync(this.path)) return [];
    const text = readFileSync(this.path, "utf8");
    const records = [];
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      records.push(JSON.parse(line));
    }
    return records;
  }

  /** Map issueKey -> merged fields from every record, latest wins. */
  currentState() {
    const state = new Map();
    for (const record of this.#records()) {
      const previous = state.get(record.issueKey) ?? {};
      state.set(record.issueKey, { ...previous, ...record });
    }
    return state;
  }

  /** All raw records whose status matches. */
  byStatus(status) {
    return this.#records().filter((record) => record.status === status);
  }

  /** Every raw record, oldest first. */
  all() {
    return this.#records();
  }
}
