import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafeShiftId,
  pathInside,
  durationMinutes,
  factsFromLedger,
  findIssueByTitle,
  formatDuration,
  formatReportTime,
  formatShiftWindow,
  groupSkips,
  localizeTimes,
  renderNarrativeHtml,
  verdictState,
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

test("timelineFromJsonl ends a stopped shift at the stop and reads gates from the last patrol", () => {
  const gate = { target: "big-js", status: "OK", sha: "abc", sonarProjectKey: "k" };
  const log = [
    { ts: "2026-01-01T00:00:00Z", event: "shift started" },
    { ts: "2026-01-01T00:00:01Z", event: "resumed big-js:A at step fix (completed: triage)", itemId: "big-js:A", completed: ["triage"], next: ["fix"] },
    { ts: "2026-01-01T00:00:09Z", event: "resumed big-js:A at step  (completed: triage)", itemId: "big-js:A", completed: ["triage"], next: [] },
    { ts: "2026-01-01T03:00:00Z", event: `patrol: nothing to do, gates ${JSON.stringify([{ ...gate, status: "ERROR" }])}` },
    { ts: "2026-01-01T06:00:00Z", event: `patrol: nothing to do, gates ${JSON.stringify([gate])}` },
    { ts: "2026-01-01T07:00:00Z", event: "shift interrupted" },
  ].map((record) => JSON.stringify(record)).join("\n");
  const timeline = timelineFromJsonl(log);
  assert.equal(timeline.startedAt, "2026-01-01T00:00:00Z");
  assert.equal(timeline.endedAt, "2026-01-01T07:00:00Z");
  assert.deepEqual(timeline.gates, [gate]);
  assert.deepEqual(timeline.restarts, [{ itemId: "big-js:A", step: "fix", completed: ["triage"] }]);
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
  assert.equal(facts.verdict, "Crew errors to check");
  assert.deepEqual(facts.crewErrors, [
    { issueKey: "A-2", target: "big-js", reason: "tirion missing", attempts: 2 },
  ]);
  assert.equal(facts.totals.crewErrors, 1);
  assert.match(renderMarkdown(facts), /## Failures and crew errors/);
  assert.match(renderMarkdown(facts), /### Crew errors/);
  assert.match(renderHtml(facts), /Failures and crew errors/);
  assert.match(renderHtml(facts), /<h3>Crew errors<\/h3>/);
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
  for (const heading of ["Needs you", "Merged", "Skipped and why", "Failures and crew errors", "Restarts", "Main quality gate", "Cost and time"]) {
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
  assert.match(html, /<h2>Cost and time<\/h2>/);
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

test("formatDuration and formatShiftWindow render local windows", () => {
  assert.equal(formatDuration(390), "6 h 30 min");
  assert.equal(formatDuration(120), "2 h");
  assert.equal(formatDuration(9), "9 min");
  assert.equal(formatDuration(0), "0 min");
  assert.equal(
    formatShiftWindow("2026-12-16T23:26:00Z", "2026-12-17T05:56:00Z", "Asia/Seoul"),
    "08:26 – 14:56 KST (6 h 30 min)",
  );
  assert.equal(formatShiftWindow("", "", "Asia/Seoul"), "");
});

test("localizeTimes rewrites UTC timestamps and ranges into local time", () => {
  assert.equal(
    localizeTimes("over 2 minutes (23:09:26Z to 23:11:12Z).", "Asia/Seoul"),
    "over 2 minutes (08:09 KST to 08:11 KST).",
  );
  assert.equal(
    localizeTimes("Run window: 22:52–23:01 UTC on 2026-12-16.", "Asia/Seoul"),
    "Run window: 07:52 – 08:01 KST on 2026-12-16.",
  );
  assert.equal(
    localizeTimes("from 2026-12-16T22:17:41.815Z to 22:17:59.434Z", "Asia/Seoul"),
    "from 07:17 KST to 07:17 KST",
  );
  assert.equal(localizeTimes("already 08:09 KST", "Asia/Seoul"), "already 08:09 KST");
});

test("renderNarrativeHtml renders the markdown subset safely", () => {
  const html = renderNarrativeHtml(
    "**Merged:** issue `A-1` [PR #7](https://x/7) — https://x/8.\n\n- first <script>alert(1)</script>\n- second **bold**\n\n[bad](javascript:alert(1))",
  );
  assert.match(html, /<p><strong>Merged:<\/strong> issue <code>A-1<\/code> <a href="https:\/\/x\/7">PR #7<\/a>/);
  assert.match(html, /<a href="https:\/\/x\/8">https:\/\/x\/8<\/a>/);
  assert.match(html, /<ul><li>first &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/li><li>second <strong>bold<\/strong><\/li><\/ul>/);
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(!html.includes("<script>"));
});

test("renderNarrativeHtml leaves unclosed markers as text and keeps long input fast", () => {
  const html = renderNarrativeHtml("a `b **c [d](e f) [g]( h) * not a list");
  assert.equal(html, "<p>a `b **c [d](e f) [g]( h) * not a list</p>");
  const started = Date.now();
  renderNarrativeHtml("`".repeat(1) + "x".repeat(20000) + "[".repeat(2000) + "http://" + "a".repeat(20000));
  assert.ok(Date.now() - started < 1000);
});

test("assertSafeShiftId and pathInside refuse names that escape the runs directory", () => {
  assert.equal(assertSafeShiftId("night-2026-12-17b"), "night-2026-12-17b");
  for (const bad of ["../x", "a/b", "", "..", ".hidden", "a..b"]) {
    assert.throws(() => assertSafeShiftId(bad), /invalid shift id/);
  }
  assert.throws(() => reportPaths("runs", "2026-01-01", "../../etc"), /invalid shift id/);
  assert.equal(pathInside("/r", "x.md"), "/r/x.md");
  assert.throws(() => pathInside("/r", "../x.md"), /path escapes/);
});

test("groupSkips groups by reason with counts and verdictState colours the banner", () => {
  const groups = groupSkips([
    { issueKey: "A-1", reason: "not allow-listed" },
    { issueKey: "A-2", reason: "not allow-listed" },
    { issueKey: "A-3", reason: "already fixed" },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].reason, "not allow-listed");
  assert.equal(groups[0].count, 2);
  assert.deepEqual(groups[0].items.map((item) => item.issueKey), ["A-1", "A-2"]);
  assert.equal(verdictState({ failures: [], crewErrors: [], needsYou: [] }), "green");
  assert.equal(verdictState({ failures: [], crewErrors: [], needsYou: [{ issueKey: "A" }] }), "amber");
  assert.equal(verdictState({ failures: [{}], crewErrors: [], needsYou: [] }), "red");
  assert.equal(verdictState({ failures: [], crewErrors: [{}], needsYou: [] }), "red");
});

test("reports use the required section order, local times and grouped skips", () => {
  const facts = factsFromLedger({
    ledger: fakeLedger([
      { issueKey: "A-1", target: "big-js", rule: "js:S1", status: "merged", prUrl: "https://x/1", prNumber: 7, prGate: "OK", sessionId: "s1", usd: 0.001, shiftId: "dev-drill-2" },
      { issueKey: "A-2", target: "big-js", status: "skipped", reason: "not allow-listed", shiftId: "dev-drill-2" },
      { issueKey: "A-3", target: "big-js", status: "skipped", reason: "not allow-listed", shiftId: "dev-drill-2" },
      { issueKey: "A-4", target: "big-js", status: "skipped", reason: "already fixed", shiftId: "dev-drill-2" },
    ]),
    mainGates: [{ target: "big-js", status: "OK", sha: "32b31fd39ceabf1905aecad6d1912f1d12ce0231", sonarProjectKey: "nightshift-crew_big-js" }],
    restarts: [],
    startedAt: "2026-12-16T23:26:00Z",
    endedAt: "2026-12-17T05:56:00Z",
    shiftId: "dev-drill-2",
    date: "2026-12-17",
  });
  const markdown = renderMarkdown(facts, "Cost: 23:09:26Z.", { timeZone: "Asia/Seoul" });
  const html = renderHtml(facts, "**Merged:** `A-1` — https://x/1 (23:09:26Z).", { timeZone: "Asia/Seoul" });

  assert.match(markdown, /08:26 – 14:56 KST \(6 h 30 min\)/);
  assert.match(markdown, /Cost: 08:09 KST\./);
  assert.match(markdown, /\| not allow-listed \| 2 \| `A-2`, `A-3` \|/);
  assert.match(markdown, /\| already fixed \| 1 \| `A-4` \|/);
  assert.match(markdown, /\| PR gate \|/);
  assert.match(markdown, /\| 32b31fd \|/);

  assert.match(html, /<span class="shift-id">Shift dev-drill-2<\/span>/);
  assert.match(html, /<span class="shift-window">08:26 – 14:56 KST \(6 h 30 min\)<\/span>/);
  assert.match(html, /class="verdict verdict-green"/);
  assert.match(html, /<strong>Merged:<\/strong> <code>A-1<\/code>/);
  assert.match(html, /08:09 KST/);
  assert.match(html, /<span class="badge badge-ok">OK<\/span>/);
  assert.match(html, /<code title="32b31fd39ceabf1905aecad6d1912f1d12ce0231">32b31fd<\/code>/);
  const order = ["Needs you", "Merged", "Skipped and why", "Failures and crew errors", "Restarts", "Main quality gate", "Cost and time"];
  const positions = order.map((title) => html.indexOf(`<h2>${title}</h2>`));
  assert.ok(positions.every((pos) => pos >= 0));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  const mdPositions = order.map((title) => markdown.indexOf(`## ${title}`));
  assert.deepEqual([...mdPositions].sort((a, b) => a - b), mdPositions);
});
