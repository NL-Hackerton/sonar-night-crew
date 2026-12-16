import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderStatus, readStatus } from "../scripts/status.mjs";

function tmp() {
  return mkdtempSync(join(tmpdir(), "crew-status-"));
}

test("readStatus reads the shift, checkpoints and ledger status from disk", () => {
  const dir = tmp();
  try {
    const stateDir = join(dir, "state");
    const runsDir = join(dir, "state", "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(
      join(stateDir, "shift.json"),
      JSON.stringify({ shiftId: "shift-1", startedAt: "2026-01-01T00:00:00Z", restarts: 2 }),
    );

    writeFileSync(
      join(runsDir, "big-js-A-1.json"),
      JSON.stringify({
        itemId: "big-js:A-1",
        phase: "after_superstep",
        input: { item: { id: "big-js:A-1", issueKey: "A-1" } },
        checkpoint: { phase: "after_superstep", completedNodeIds: ["input", "guard"], nextNodeIds: ["prepare"] },
        savedAt: "2026-01-01T00:00:00Z",
      }),
    );
    writeFileSync(
      join(runsDir, "big-js-A-2.json"),
      JSON.stringify({
        itemId: "big-js:A-2",
        phase: "finished",
        input: { item: { id: "big-js:A-2", issueKey: "A-2" } },
        checkpoint: { phase: "finished", completedNodeIds: ["input", "triage", "final"], nextNodeIds: [] },
        savedAt: "2026-01-01T00:01:00Z",
      }),
    );
    writeFileSync(join(runsDir, "morning-report.md"), "# report");

    const ledgerPath = join(dir, "ledger.jsonl");
    writeFileSync(
      ledgerPath,
      [
        JSON.stringify({ issueKey: "A-1", target: "big-js", status: "verifying" }),
        JSON.stringify({ issueKey: "A-2", target: "big-js", status: "merged" }),
      ].join("\n") + "\n",
    );

    const status = readStatus({ stateDir, runsDir, ledgerPath });
    assert.equal(status.shiftId, "shift-1");
    assert.equal(status.startedAt, "2026-01-01T00:00:00Z");
    assert.equal(status.restarts, 2);
    assert.deepEqual(
      status.items.map((item) => item.itemId),
      ["big-js:A-1", "big-js:A-2"],
    );
    assert.deepEqual(status.items[0], {
      itemId: "big-js:A-1",
      phase: "after_superstep",
      completed: ["input", "guard"],
      next: ["prepare"],
      ledger: "verifying",
    });
    assert.equal(status.items[1].ledger, "merged");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readStatus tolerates a missing shift state and ledger", () => {
  const dir = tmp();
  try {
    const runsDir = join(dir, "state", "runs");
    const status = readStatus({ stateDir: join(dir, "state"), runsDir, ledgerPath: join(dir, "ledger.jsonl") });
    assert.equal(status.shiftId, "");
    assert.equal(status.restarts, 0);
    assert.deepEqual(status.items, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renderStatus prints a compact table with the shift header", () => {
  const out = renderStatus({
    shiftId: "shift-1",
    startedAt: "2026-01-01T00:00:00Z",
    restarts: 1,
    items: [
      { itemId: "big-js:A-1", phase: "after_superstep", completed: ["guard"], next: ["prepare"], ledger: "verifying" },
    ],
  });
  assert.match(out, /Shift: shift-1/);
  assert.match(out, /Started: 2026-01-01T00:00:00Z/);
  assert.match(out, /Restarts: 1/);
  assert.match(out, /Item\s+Phase\s+Completed\s+Next\s+Ledger/);
  assert.match(out, /big-js:A-1/);
  assert.match(out, /guard/);
  assert.match(out, /prepare/);
  assert.match(out, /verifying/);
});
