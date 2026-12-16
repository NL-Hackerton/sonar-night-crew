import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShiftLogger, redact } from "../src/log.mjs";

test("redact hides known token shapes", () => {
  const hex = "a".repeat(40);
  const input = `ghp_abc123 sk-proj-xyz gsk_qwerty glpat-deadbeef ${hex}`;
  const out = redact(input);
  assert.ok(!out.includes("ghp_abc123"));
  assert.ok(!out.includes("sk-proj-xyz"));
  assert.ok(!out.includes("gsk_qwerty"));
  assert.ok(!out.includes("glpat-deadbeef"));
  assert.ok(!out.includes(hex));
  assert.equal((out.match(/\[REDACTED\]/g) || []).length, 5);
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

test("logger redacts tokens in text and nested jsonl data", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-log-"));
  const logger = new ShiftLogger({
    runsDir: dir,
    shiftId: "s",
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    stdout: { write() {} },
  });
  try {
    const token = "a".repeat(40);
    logger.log("Fixer", `set token ${token}`, { secret: { token } });
    const text = readFileSync(join(dir, "s.log"), "utf8");
    const jsonl = readFileSync(join(dir, "s.jsonl"), "utf8");
    assert.ok(!text.includes(token));
    assert.ok(!jsonl.includes(token));
    assert.ok(text.includes("[REDACTED]"));
    assert.ok(jsonl.includes("[REDACTED]"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("logger requires a shiftId", () => {
  assert.throws(() => new ShiftLogger({ shiftId: "" }), /shiftId is required/);
});
