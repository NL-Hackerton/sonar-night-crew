import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runReportCommand } from "../scripts/report.mjs";

function tmp() {
  return mkdtempSync(join(tmpdir(), "crew-report-cmd-"));
}

const ledgerRecord = {
  issueKey: "A-1",
  target: "big-js",
  rule: "js:S1",
  status: "merged",
  prUrl: "https://x/1",
  sessionId: "s1",
  usd: 0.001,
  shiftId: "shift-1",
};

test("runReportCommand rebuilds, writes, publishes and logs the report", async () => {
  const dir = tmp();
  try {
    mkdirSync(dir, { recursive: true });
    const logPath = join(dir, "shift-1.jsonl");
    writeFileSync(
      logPath,
      [
        JSON.stringify({ ts: "2026-01-01T00:00:00Z", event: "shift started" }),
        JSON.stringify({ ts: "2026-01-01T01:00:00Z", event: "shift gates", gates: [{ target: "big-js", status: "OK", sha: "abc" }] }),
        JSON.stringify({ ts: "2026-01-01T01:30:00Z", event: "shift finished" }),
      ].join("\n") + "\n",
    );

    const ledger = {
      currentState: () => new Map([["A-1", ledgerRecord]]),
      all: () => [ledgerRecord],
    };
    const logs = [];
    const logger = { log(role, event, data = {}) { logs.push({ role, event, data }); } };
    const published = [];
    const publish = async (args) => {
      published.push(args);
      return { created: true, url: "https://x/9" };
    };

    const result = await runReportCommand({
      shiftId: "shift-1",
      runsDir: dir,
      ledger,
      logger,
      config: { toolDirs: [] },
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      publish,
      hasLog: (path) => path === logPath,
      readLog: (path) => (path === logPath ? readFileSync(path, "utf8") : ""),
    });

    assert.equal(result.facts.totals.merged, 1);
    assert.equal(result.facts.mainGates[0].status, "OK");
    assert.equal(result.published.url, "https://x/9");
    assert.equal(published[0].title, "Morning report 2026-01-01 (shift-1)");
    assert.ok(readFileSync(join(dir, "morning-report-2026-01-01-shift-1.md"), "utf8").includes("# Morning report 2026-01-01"));
    assert.ok(logs.some((line) => /morning report written: /.test(line.event)));
    assert.ok(logs.some((line) => /morning report published: https:\/\/x\/9/.test(line.event)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runReportCommand writes a smoke shift report under runs/dev and never publishes", async () => {
  const dir = tmp();
  try {
    const logPath = join(dir, "smoke-9.jsonl");
    writeFileSync(
      logPath,
      [
        JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", event: "shift started" }),
        JSON.stringify({ ts: "2026-01-01T01:30:00.000Z", event: "shift finished" }),
      ].join("\n") + "\n",
    );
    const ledger = { currentState: () => new Map(), all: () => [] };
    let publishCalls = 0;
    const result = await runReportCommand({
      shiftId: "smoke-9",
      runsDir: dir,
      ledger,
      config: { toolDirs: [] },
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      publish: async () => {
        publishCalls += 1;
        return { created: true, url: "https://x/9" };
      },
      hasLog: (path) => path === logPath,
      readLog: (path) => (path === logPath ? readFileSync(path, "utf8") : ""),
    });

    assert.equal(publishCalls, 0);
    assert.equal(result.published, null);
    assert.ok(result.paths.md.startsWith(join(dir, "dev")));
    assert.ok(readFileSync(join(dir, "dev", `morning-report-${result.facts.date}-smoke-9.md`), "utf8").includes("# Morning report"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runReportCommand rejects a missing shift log", async () => {
  const dir = tmp();
  try {
    await assert.rejects(
      runReportCommand({ shiftId: "nope", runsDir: dir, config: { toolDirs: [] }, publish: async () => ({}) }),
      /no shift log found for nope/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
