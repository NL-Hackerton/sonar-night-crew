import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  durationMinutes,
  factsFromLedger,
  findIssueByTitle,
  formatReportTime,
  isSmokeShift,
  oneLineReason,
  parseReportArgs,
  publishReport,
  reasonCell,
  rebuildReport,
  recordsInShift,
  renderHtml,
  renderMarkdown,
  reportDate,
  reportDirForShift,
  reportPaths,
  reportTitle,
  sonarProjectUrl,
  timelineFromJsonl,
  writeReportFiles,
} from "../src/report.mjs";

function fakeLedger(records) {
  return {
    currentState: () => new Map(records.map((record) => [record.issueKey, record])),
    all: () => records,
  };
}

test("durationMinutes computes whole minutes and guards bad input", () => {
  assert.equal(durationMinutes("2026-01-01T00:00:00Z", "2026-01-01T01:30:00Z"), 90);
  assert.equal(durationMinutes(undefined, "2026-01-01T00:00:00Z"), 0);
  assert.equal(durationMinutes("2026-01-01T01:00:00Z", "2026-01-01T00:00:00Z"), 0);
});

test("reportDate and reportTitle and reportPaths are stable", () => {
  assert.equal(reportDate(new Date(2026, 0, 2, 12, 0, 0)), "2026-01-02");
  assert.equal(reportDate(new Date("2026-12-16T22:17:00Z"), "Asia/Seoul"), "2026-12-17");
  assert.equal(reportTitle("2026-01-02", "shift-1"), "Morning report 2026-01-02 (shift-1)");
  const paths = reportPaths("/tmp/runs", "2026-01-02", "shift-1");
  assert.match(paths.md, /morning-report-2026-01-02-shift-1\.md$/);
  assert.match(paths.html, /morning-report-2026-01-02-shift-1\.html$/);
});

test("formatReportTime renders the local time with its zone", () => {
  assert.equal(formatReportTime("2026-12-16T22:17:00Z", "Asia/Seoul"), "07:17 KST");
  assert.equal(formatReportTime("2026-12-16T22:17:00Z", "UTC"), "22:17 UTC");
  assert.equal(formatReportTime(""), "");
});

test("smoke and dev shifts are detected and write reports under runs/dev", () => {
  assert.equal(isSmokeShift("smoke-6"), true);
  assert.equal(isSmokeShift("dev-1"), true);
  assert.equal(isSmokeShift("shift-1"), false);
  assert.equal(reportDirForShift("/tmp/runs", "smoke-6"), "/tmp/runs/dev");
  assert.equal(reportDirForShift("/tmp/runs/dev", "smoke-6"), "/tmp/runs/dev");
  assert.equal(reportDirForShift("/tmp/runs", "shift-1"), "/tmp/runs");
});

test("parseReportArgs reads a shift id and rejects a missing one", () => {
  assert.deepEqual(parseReportArgs(["--shift-id", "smoke-5"]), { shiftId: "smoke-5" });
  assert.throws(() => parseReportArgs([]), /--shift-id/);
  assert.throws(() => parseReportArgs(["--shift-id", " "]), /--shift-id/);
});

test("timelineFromJsonl reads start, end, gates, restarts and the restart count", () => {
  const log = [
    JSON.stringify({ ts: "2026-01-01T00:00:00Z", event: "shift started" }),
    JSON.stringify({ ts: "2026-01-01T00:05:00Z", event: "shift resumed (started 00:00, restart #1)" }),
    JSON.stringify({ ts: "2026-01-01T00:06:00Z", event: "resumed big-js:A-1 at step verify (completed: triage, guard, fix)", itemId: "big-js:A-1", completed: ["triage", "guard", "fix"], next: ["verify"] }),
    JSON.stringify({ ts: "2026-01-01T01:00:00Z", event: "shift gates", gates: [{ target: "big-js", status: "OK", sha: "abc" }] }),
    JSON.stringify({ ts: "2026-01-01T01:30:00Z", event: "shift finished" }),
  ].join("\n");
  assert.deepEqual(timelineFromJsonl(log), {
    startedAt: "2026-01-01T00:00:00Z",
    endedAt: "2026-01-01T01:30:00Z",
    gates: [{ target: "big-js", status: "OK", sha: "abc" }],
    restarts: [{ itemId: "big-js:A-1", step: "verify", completed: ["triage", "guard", "fix"] }],
    restartCount: 1,
  });
});

test("rebuildReport builds facts and files from the ledger and log alone", () => {
  const log = [
    JSON.stringify({ ts: "2026-01-01T00:00:00Z", event: "shift started" }),
    JSON.stringify({ ts: "2026-01-01T01:00:00Z", event: "shift gates", gates: [{ target: "big-js", status: "OK", sha: "abc" }] }),
    JSON.stringify({ ts: "2026-01-01T01:30:00Z", event: "shift finished" }),
  ].join("\n");
  const rebuilt = rebuildReport({
    ledger: fakeLedger([{ issueKey: "A-1", target: "big-js", rule: "js:S1", status: "merged", prUrl: "https://x/1", sessionId: "s1", usd: 0.001, shiftId: "shift-1" }]),
    logText: log,
    shiftId: "shift-1",
  });
  assert.equal(rebuilt.date, "2026-01-01");
  assert.equal(rebuilt.facts.totals.merged, 1);
  assert.equal(rebuilt.facts.mainGates[0].status, "OK");
  assert.match(rebuilt.markdown, /# Morning report 2026-01-01/);
  assert.match(rebuilt.html, /Morning report 2026-01-01/);
});

test("rebuildReport dates the report from the local date of the shift start", () => {
  const start = new Date(2026, 0, 1, 0, 30);
  const end = new Date(2026, 0, 1, 1, 30);
  const log = [
    JSON.stringify({ ts: start.toISOString(), event: "shift started" }),
    JSON.stringify({ ts: end.toISOString(), event: "shift finished" }),
  ].join("\n");
  const rebuilt = rebuildReport({
    ledger: fakeLedger([]),
    logText: log,
    shiftId: "shift-1",
  });
  assert.equal(rebuilt.date, reportDate(start));
  assert.match(rebuilt.markdown, /\d{2}:\d{2} \S+/);
});

test("factsFromLedger splits merged, human, failed and skipped and totals cost", () => {
  const ledger = fakeLedger([
    { issueKey: "A-1", target: "big-js", rule: "js:S1", status: "merged", prUrl: "https://x/1", sessionId: "s1", usd: 0.001, shiftId: "shift-1" },
    { issueKey: "A-2", target: "big-js", rule: "js:S2", status: "human", reason: "gate failed", prUrl: "https://x/2", shiftId: "shift-1" },
    { issueKey: "A-3", target: "big-js", status: "failed", reason: "budget exhausted", shiftId: "shift-1" },
    { issueKey: "A-4", target: "big-js", rule: "js:S3", status: "skipped", reason: "not allow-listed", shiftId: "shift-1" },
  ]);
  const facts = factsFromLedger({
    ledger,
    mainGates: [{ target: "big-js", status: "OK", sha: "abc" }],
    restarts: [{ itemId: "big-js:A-2", step: "verify" }],
    startedAt: "2026-01-01T00:00:00Z",
    endedAt: "2026-01-01T01:00:00Z",
    shiftId: "shift-1",
    date: "2026-01-01",
  });
  assert.equal(facts.verdict, "Needs you");
  assert.equal(facts.needsYou.length, 1);
  assert.equal(facts.merged.length, 1);
  assert.equal(facts.failures.length, 1);
  assert.equal(facts.skips.length, 1);
  assert.equal(facts.totals.costUsd, 0.001);
  assert.equal(facts.totals.merged, 1);
  assert.equal(facts.totals.durationMinutes, 60);
});

test("factsFromLedger lists crew errors separately and flips the verdict", () => {
  const ledger = fakeLedger([
    { issueKey: "A-1", target: "big-js", status: "merged", shiftId: "shift-1" },
    { issueKey: "A-2", target: "big-js", status: "crew_error", reason: "tirion missing", crewErrorAttempts: 2, shiftId: "shift-1" },
  ]);
  const facts = factsFromLedger({ ledger, mainGates: [], restarts: [], shiftId: "shift-1" });
  assert.equal(facts.verdict, "Needs you");
  assert.deepEqual(facts.crewErrors, [
    { issueKey: "A-2", target: "big-js", reason: "tirion missing", attempts: 2 },
  ]);
  assert.equal(facts.totals.crewErrors, 1);
  assert.match(renderMarkdown(facts), /## Crew errors/);
  assert.match(renderHtml(facts), /Crew errors/);
});

test("factsFromLedger verdict is All clear without human or failed items", () => {
  const ledger = fakeLedger([
    { issueKey: "A-1", target: "big-js", status: "merged", shiftId: "shift-1" },
    { issueKey: "A-4", target: "big-js", status: "skipped", reason: "not allow-listed", shiftId: "shift-1" },
  ]);
  const facts = factsFromLedger({ ledger, mainGates: [], restarts: [], shiftId: "shift-1" });
  assert.equal(facts.verdict, "All clear");
});

test("renderMarkdown includes every required section and the narrative", () => {
  const facts = factsFromLedger({
    ledger: fakeLedger([
      { issueKey: "A-1", target: "big-js", rule: "js:S1", status: "merged", prUrl: "https://x/1", sessionId: "s1", usd: 0.001, shiftId: "shift-1" },
      { issueKey: "A-2", target: "big-js", status: "human", reason: "gate failed", prUrl: "https://x/2", shiftId: "shift-1" },
      { issueKey: "A-3", target: "big-js", status: "failed", reason: "budget exhausted", shiftId: "shift-1" },
      { issueKey: "A-4", target: "big-js", status: "skipped", reason: "not allow-listed", shiftId: "shift-1" },
    ]),
    mainGates: [{ target: "big-js", status: "OK", sha: "abc123" }],
    restarts: [{ itemId: "big-js:A-2", step: "verify" }],
    startedAt: new Date(2026, 0, 1, 7, 17).toISOString(),
    endedAt: new Date(2026, 0, 1, 8, 17).toISOString(),
    shiftId: "shift-1",
    date: "2026-01-01",
  });
  const markdown = renderMarkdown(facts, "The night was quiet.");
  assert.match(markdown, /# Morning report 2026-01-01/);
  assert.match(markdown, /The night was quiet\./);
  for (const heading of ["Needs you", "Merged", "Failures", "Skipped", "Restarts", "Main gates", "Totals"]) {
    assert.match(markdown, new RegExp(`## ${heading}`));
  }
  assert.match(markdown, /A-1/);
  assert.match(markdown, /abc123/);
  assert.match(markdown, /07:17 \S+/);
});

test("renderHtml is a single page with inline CSS and no external assets", () => {
  const facts = factsFromLedger({
    ledger: fakeLedger([
      { issueKey: "A-1", target: "big-js", status: "merged", prUrl: "https://x/1", sessionId: "s1", usd: 0.001, prNumber: 7, shiftId: "shift-1" },
    ]),
    mainGates: [{ target: "big-js", status: "OK", sha: "abc", sonarProjectKey: "nightshift-crew_big-js" }],
    restarts: [],
    shiftId: "shift-1",
    date: "2026-01-01",
  });
  const html = renderHtml(facts, "Quiet night.");
  assert.match(html, /<style>/);
  assert.match(html, /<table>/);
  assert.match(html, /Needs you/);
  assert.match(html, /Quiet night\./);
  assert.ok(!/<link|src=/i.test(html));
});

test("writeReportFiles writes both files and returns their paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-report-"));
  try {
    const paths = writeReportFiles({
      runsDir: dir,
      date: "2026-01-02",
      shiftId: "shift-1",
      markdown: "# report",
      html: "<html></html>",
    });
    assert.equal(readFileSync(paths.md, "utf8"), "# report");
    assert.equal(readFileSync(paths.html, "utf8"), "<html></html>");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findIssueByTitle returns an exact-title match or null", async () => {
  const run = async (cmd, args) => {
    assert.equal(cmd, "gh");
    assert.equal(args[0], "issue");
    return {
      code: 0,
      stdout: JSON.stringify([
        { number: 5, title: "Morning report 2026-01-01 (shift-1)", url: "https://x/5" },
        { number: 6, title: "other", url: "https://x/6" },
      ]),
      stderr: "",
    };
  };
  const found = await findIssueByTitle("o/r", "Morning report 2026-01-01 (shift-1)", run);
  assert.deepEqual(found, { number: 5, title: "Morning report 2026-01-01 (shift-1)", url: "https://x/5" });
  assert.equal(await findIssueByTitle("o/r", "missing", run), null);
});

test("publishReport reuses an existing issue or creates a new one", async () => {
  const existing = { number: 5, title: "t", url: "https://x/5" };
  const reused = await publishReport({
    repo: "o/r",
    title: "t",
    body: "b",
    run: async () => ({ code: 0, stdout: JSON.stringify([existing]), stderr: "" }),
  });
  assert.deepEqual(reused, { created: false, number: 5, url: "https://x/5" });

  let created = false;
  let createArgs = null;
  let createInput = null;
  const fresh = await publishReport({
    repo: "o/r",
    title: "t",
    body: "report body",
    run: async (cmd, args, opts) => {
      if (args[1] === "list") return { code: 0, stdout: "[]", stderr: "" };
      created = true;
      createArgs = args;
      createInput = opts.input;
      return { code: 0, stdout: "https://github.com/o/r/issues/7\n", stderr: "" };
    },
  });
  assert.equal(created, true);
  assert.ok(createArgs.includes("--body-file") && createArgs.includes("-"));
  assert.ok(!createArgs.includes("--body"));
  assert.equal(createInput, "report body");
  assert.deepEqual(fresh, { created: true, url: "https://github.com/o/r/issues/7" });
});

test("recordsInShift keeps matching shiftId records and drops other shifts", () => {
  const records = [
    { issueKey: "A-1", shiftId: "shift-1", status: "merged" },
    { issueKey: "A-2", shiftId: "shift-2", status: "merged" },
    { issueKey: "A-3", status: "skipped", ts: "2026-01-01T00:30:00Z" },
    { issueKey: "A-4", status: "skipped", ts: "2026-01-02T00:30:00Z" },
    { issueKey: "A-5", status: "skipped" },
  ];
  assert.deepEqual(
    recordsInShift(records, { shiftId: "shift-1", startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T01:00:00Z" })
      .map((record) => record.issueKey),
    ["A-1", "A-3"],
  );
});

test("recordsInShift falls back to the time window for legacy records without shiftId", () => {
  const records = [
    { issueKey: "A-1", ts: "2026-01-01T00:30:00Z", status: "merged" },
    { issueKey: "A-2", ts: "2026-01-01T01:30:00Z", status: "merged" },
  ];
  assert.deepEqual(
    recordsInShift(records, { startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T01:00:00Z" })
      .map((record) => record.issueKey),
    ["A-1"],
  );
});

test("oneLineReason and reasonCell keep one line, cut to 200 chars and escape pipes", () => {
  assert.equal(oneLineReason("a\nb  c"), "a b c");
  assert.equal(oneLineReason("x".repeat(250)).length, 200);
  assert.equal(reasonCell("a|b\nsecond"), "a\\|b second");
});

test("sonarProjectUrl builds the SonarQube Cloud overview link", () => {
  assert.equal(sonarProjectUrl("nightshift-crew_big-js"), "https://sonarcloud.io/project/overview?id=nightshift-crew_big-js");
  assert.equal(sonarProjectUrl(""), "");
  assert.equal(sonarProjectUrl(undefined), "");
});

test("renderHtml shows a summary bar and links PRs and SonarQube projects", () => {
  const facts = factsFromLedger({
    ledger: fakeLedger([
      { issueKey: "A-1", target: "big-js", status: "merged", prUrl: "https://x/1", prNumber: 7, sessionId: "s1", usd: 0.001, shiftId: "shift-1" },
      { issueKey: "A-2", target: "big-js", status: "human", reason: "gate failed", prUrl: "https://x/2", prNumber: 8, shiftId: "shift-1" },
    ]),
    mainGates: [{ target: "big-js", status: "OK", sha: "abc", sonarProjectKey: "nightshift-crew_big-js" }],
    restarts: [],
    shiftId: "shift-1",
    date: "2026-01-01",
  });
  const html = renderHtml(facts, "");
  assert.match(html, /class="summary"/);
  assert.match(html, /href="https:\/\/x\/1"/);
  assert.match(html, /href="https:\/\/x\/2"/);
  assert.match(html, /href="https:\/\/sonarcloud\.io\/project\/overview\?id=nightshift-crew_big-js"/);
  assert.match(html, /<h2>Needs you<\/h2>/);
  assert.match(html, /<h2>Merged<\/h2>/);
  assert.match(html, /<h2>Totals<\/h2>/);
});

test("factsFromLedger carries the restart count and renders it in the Restarts section", () => {
  const facts = factsFromLedger({
    ledger: fakeLedger([]),
    mainGates: [],
    restarts: [{ itemId: "big-js:A-2", step: "verify", completed: ["guard", "fix"] }],
    restartCount: 2,
    shiftId: "shift-1",
    date: "2026-01-01",
  });
  assert.equal(facts.restartCount, 2);
  assert.match(renderMarkdown(facts), /Shift restarted 2 times\./);
  assert.match(renderMarkdown(facts), /## Restarts/);
  assert.match(renderHtml(facts), /Shift restarted 2 times\./);
});

test("renderMarkdown escapes pipes and keeps reason cells on one line", () => {
  const facts = factsFromLedger({
    ledger: fakeLedger([
      { issueKey: "A-2", target: "big-js", status: "skipped", reason: "needs x|y\nand more", shiftId: "shift-1" },
    ]),
    mainGates: [],
    restarts: [],
    shiftId: "shift-1",
    date: "2026-01-01",
  });
  const markdown = renderMarkdown(facts);
  assert.match(markdown, /needs x\\\|y and more/);
  assert.ok(!markdown.includes("needs x|y"));
});
