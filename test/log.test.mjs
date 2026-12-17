import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShiftLogger, collectSecretValues, redact } from "../src/log.mjs";

test("redact hides known token prefixes but keeps non-secret hex SHAs", () => {
  const sha = "a".repeat(40);
  const input = `ghp_abc123 sk-proj-xyz gsk_qwerty gho_tok glpat-deadbeef ${sha}`;
  const out = redact(input, []);
  assert.ok(!out.includes("ghp_abc123"));
  assert.ok(!out.includes("sk-proj-xyz"));
  assert.ok(!out.includes("gsk_qwerty"));
  assert.ok(!out.includes("gho_tok"));
  assert.ok(!out.includes("glpat-deadbeef"));
  assert.ok(out.includes(sha));
  assert.equal((out.match(/\[REDACTED\]/g) || []).length, 5);
});

test("redact replaces exactly the collected secret values", () => {
  const secret = "sonar-secret-value";
  const sha = "b".repeat(40);
  const out = redact(`token=${secret} sha=${sha}`, [secret]);
  assert.ok(!out.includes(secret));
  assert.ok(out.includes(sha));
  assert.match(out, /token=\[REDACTED\]/);
});

test("collectSecretValues reads only the named non-empty secret variables", () => {
  assert.deepEqual(collectSecretValues({}), []);
  assert.deepEqual(
    collectSecretValues({ SONAR_TOKEN: "tok", GH_TOKEN: "", GITHUB_TOKEN: "gh", EXTRA: "x" }),
    ["tok", "gh"],
  );
});

test("logger writes text line, jsonl record and echoes stdout", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-log-"));
  const shiftId = "shift-1";
  const fixed = new Date("2026-01-02T03:04:05.000Z");
  const stdout = { written: "", write(chunk) { this.written += chunk; } };
  const logger = new ShiftLogger({ runsDir: dir, shiftId, now: () => fixed, stdout });
  try {
    const record = logger.log("Scout", "scanning", { count: 1 });
    assert.equal(record.ts, "2026-01-02T03:04:05.000Z");
    assert.equal(record.shiftId, shiftId);
    assert.equal(record.role, "Scout");
    assert.equal(record.event, "scanning");
    assert.equal(record.count, 1);

    const text = readFileSync(join(dir, `${shiftId}.log`), "utf8");
    assert.match(text, /^\d{2}:\d{2}:\d{2}  Scout\s+scanning\n$/);

    const jsonl = readFileSync(join(dir, `${shiftId}.jsonl`), "utf8");
    const parsed = JSON.parse(jsonl.trim());
    assert.deepEqual(parsed, {
      ts: "2026-01-02T03:04:05.000Z",
      shiftId,
      role: "Scout",
      event: "scanning",
      count: 1,
    });

    assert.match(stdout.written, /Scout\s+scanning/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("logger.jsonl writes only the JSONL record, no human line or stdout", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-log-jsonl-"));
  const fixed = new Date("2026-01-02T03:04:05.000Z");
  const stdout = { written: "", write(chunk) { this.written += chunk; } };
  const logger = new ShiftLogger({ runsDir: dir, shiftId: "shift-1", now: () => fixed, stdout });
  try {
    const record = logger.jsonl("Workflow", "checkpoint", { itemId: "big-js:A-1", completed: ["guard"] });
    assert.deepEqual(record, {
      ts: "2026-01-02T03:04:05.000Z",
      shiftId: "shift-1",
      role: "Workflow",
      event: "checkpoint",
      itemId: "big-js:A-1",
      completed: ["guard"],
    });
    assert.equal(existsSync(join(dir, "shift-1.log")), false);
    assert.equal(stdout.written, "");
    assert.ok(readFileSync(join(dir, "shift-1.jsonl"), "utf8").includes("checkpoint"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("logger redacts the exact env secret values and keeps commit SHAs visible", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-log-"));
  const secret = "sonar-secret-value";
  const sha = "c".repeat(40);
  const logger = new ShiftLogger({
    runsDir: dir,
    shiftId: "s",
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    stdout: { write() {} },
    env: { SONAR_TOKEN: secret },
  });
  try {
    logger.log("Fixer", `set token ${secret} sha ${sha}`, { secret: { secret }, sha });
    const text = readFileSync(join(dir, "s.log"), "utf8");
    const jsonl = readFileSync(join(dir, "s.jsonl"), "utf8");
    assert.ok(!text.includes(secret));
    assert.ok(!jsonl.includes(secret));
    assert.ok(text.includes(sha));
    assert.ok(jsonl.includes(sha));
    assert.ok(text.includes("[REDACTED]"));
    assert.ok(jsonl.includes("[REDACTED]"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("logger requires a shiftId", () => {
  assert.throws(() => new ShiftLogger({ shiftId: "" }), /shiftId is required/);
});
