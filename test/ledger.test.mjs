import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, STATUSES } from "../src/ledger.mjs";

function makeLedger() {
  const dir = mkdtempSync(join(tmpdir(), "crew-ledger-"));
  const ledger = new Ledger({
    path: join(dir, "ledger.jsonl"),
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });
  return { dir, ledger };
}

test("append writes one JSONL line and validates fields", () => {
  const { dir, ledger } = makeLedger();
  try {
    const record = ledger.append({
      issueKey: "A-1",
      target: "big-js",
      status: "queued",
      severity: "MAJOR",
    });
    assert.equal(record.ts, "2026-01-01T00:00:00.000Z");

    const lines = readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), record);

    assert.throws(
      () => ledger.append({ issueKey: "A-2", target: "big-js", status: "bogus" }),
      /invalid status/,
    );
    assert.throws(() => ledger.append({ target: "big-js", status: "queued" }), /issueKey/);
    assert.throws(() => ledger.append({ issueKey: "A-3", status: "queued" }), /target/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("append stamps the shiftId on every record when configured", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-ledger-"));
  const ledger = new Ledger({
    path: join(dir, "ledger.jsonl"),
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    shiftId: "shift-1",
  });
  try {
    const record = ledger.append({ issueKey: "A-1", target: "big-js", status: "queued" });
    assert.equal(record.shiftId, "shift-1");
    assert.equal(JSON.parse(readFileSync(join(dir, "ledger.jsonl"), "utf8")).shiftId, "shift-1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("currentState merges the latest record per issueKey", () => {
  const { dir, ledger } = makeLedger();
  try {
    ledger.append({ issueKey: "A-1", target: "big-js", status: "queued" });
    ledger.append({ issueKey: "A-1", target: "big-js", status: "fixing", branch: "nightshift/A-1" });
    ledger.append({ issueKey: "B-2", target: "bignumber-js", status: "queued" });

    const state = ledger.currentState();
    assert.equal(state.size, 2);
    assert.deepEqual(state.get("A-1"), {
      ts: "2026-01-01T00:00:00.000Z",
      issueKey: "A-1",
      target: "big-js",
      status: "fixing",
      branch: "nightshift/A-1",
    });
    assert.equal(state.get("B-2").status, "queued");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("byStatus returns only matching records", () => {
  const { dir, ledger } = makeLedger();
  try {
    ledger.append({ issueKey: "A-1", target: "big-js", status: "queued" });
    ledger.append({ issueKey: "A-1", target: "big-js", status: "merged" });
    ledger.append({ issueKey: "B-2", target: "big-js", status: "queued" });

    const queued = ledger.byStatus("queued");
    assert.equal(queued.length, 2);
    assert.ok(queued.every((r) => r.status === "queued"));
    assert.equal(ledger.byStatus("human").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all returns every raw record", () => {
  const { dir, ledger } = makeLedger();
  try {
    ledger.append({ issueKey: "A-1", target: "big-js", status: "queued" });
    ledger.append({ issueKey: "A-2", target: "big-js", status: "merged" });
    assert.equal(ledger.all().length, 2);
    assert.deepEqual(ledger.all().map((r) => r.issueKey), ["A-1", "A-2"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("STATUSES contains all required statuses", () => {
  assert.deepEqual(STATUSES, [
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
});
