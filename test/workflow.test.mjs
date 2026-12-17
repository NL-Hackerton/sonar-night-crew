import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CREW_ERROR_DECISION,
  DEFAULT_DIFF_CAP,
  DEFAULT_REVIEW_DIFF_LINES,
  DEFAULT_RUNS_DIR,
  buildWorkflow,
  buildWorkflowInput,
  checkpointFilePath,
  checkpointSaver,
  checkpointSteps,
  configureToolJournal,
  createApp,
  createToolkit,
  diffCapFor,
  errorReason,
  errorStderr,
  fixImpl,
  fixPrompt,
  gateStatus,
  guardImpl,
  isCrewErrorResult,
  isFixDecision,
  lineRange,
  loadCheckpoint,
  mergeImpl,
  nextCrewErrorAttempt,
  prepareImpl,
  prBody,
  ranTirion,
  recordCrewError,
  reviewPrompt,
  reworkFailure,
  reworkImpl,
  runOrResume,
  saveCheckpoint,
  triagePrompt,
  verifyImpl,
} from "../src/workflow.mjs";
import { NOTE_AGENT_ID, REPORTER_AGENT_ID, REVIEWER_AGENT_ID, TRIAGE_AGENT_ID } from "../src/agents.mjs";
import { crewModel } from "../src/models.mjs";

const target = {
  name: "big-js",
  repo: "owner/repo",
  cloneDir: "/tmp/target",
  sonarProjectKey: "proj",
  sources: "src",
  tests: "test",
  testCommand: "npm test",
  buildCommand: null,
  constraints: "ES3 only",
  allowList: ["javascript:S7767"],
  alwaysHuman: ["javascript:S6534"],
};

const shift = { mcpConfigPath: "mcp.json", tirionTimeoutSeconds: 60 };

const issueItem = {
  id: "big-js:A-1",
  lane: "issue",
  target: "big-js",
  issueKey: "A-1",
  rule: "javascript:S7767",
  ruleName: "no unused",
  message: "remove this",
  file: "big.js",
  line: 12,
  excerpt: "var x = 1;",
};

function workflowInput(item = issueItem, overrides = {}) {
  return buildWorkflowInput({
    item,
    target,
    shift: { ...shift, ...overrides },
  });
}

function recordingLedger() {
  const records = [];
  return {
    records,
    append(record) {
      records.push(record);
      return record;
    },
    all: () => records,
  };
}

function recordingLogger() {
  const logs = [];
  return {
    logs,
    log(role, event, data = {}) {
      logs.push({ role, event, data });
    },
  };
}

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });

function fakeRun(handlers = {}) {
  return async (cmd, args, opts) => {
    const key = args.join(" ");
    if (handlers[key]) return handlers[key](cmd, args, opts);
    // A healthy clone resolves to its own directory.
    if (key === "rev-parse --show-toplevel") return ok(opts.cwd);
    return ok();
  };
}

test("diffCapFor uses the lane cap and falls back to the default", () => {
  assert.equal(diffCapFor({ diffCaps: { issue: 5 } }, "issue"), 5);
  assert.equal(diffCapFor({ diffCaps: { issue: 5 } }, "coverage"), DEFAULT_DIFF_CAP);
  assert.equal(diffCapFor({}, "issue"), DEFAULT_DIFF_CAP);
});

test("isFixDecision recognises only FIX", () => {
  assert.equal(isFixDecision({ decision: "FIX" }), true);
  for (const decision of ["SKIP", "HUMAN", "BUDGET", "FAILED", CREW_ERROR_DECISION, undefined]) {
    assert.equal(isFixDecision({ decision }), false);
  }
});

test("recordCrewError and nextCrewErrorAttempt track the retry count", () => {
  const ledger = recordingLedger();
  const logger = recordingLogger();
  assert.equal(nextCrewErrorAttempt(ledger, "A-1"), 1);
  ledger.append({ issueKey: "A-1", target: "big-js", status: "crew_error" });
  assert.equal(nextCrewErrorAttempt(ledger, "A-1"), 2);

  const result = recordCrewError({
    item: { id: "big-js:A-1", issueKey: "A-1", target: "big-js" },
    ledger,
    logger,
    role: "Fixer",
    error: new Error("boom"),
  });
  assert.equal(result.decision, CREW_ERROR_DECISION);
  assert.equal(result.crewError, true);
  assert.equal(result.reason, "boom");
  assert.equal(ledger.records.at(-1).crewErrorAttempts, 2);
  assert.equal(logger.logs.at(-1).role, "Fixer");
});

test("errorReason and errorStderr collapse multi-line output to the limits", () => {
  const error = new Error(`  first line  \nsecond line\n${"z".repeat(500)}`);
  error.stderr = `usage line\n${"y".repeat(5000)}`;
  assert.equal(errorReason(error), "first line");
  assert.equal(errorStderr(error).length, 4000);
  assert.match(errorStderr(error), /^usage line/);
});

test("recordCrewError keeps the message on one line and stores stderr only in the log", () => {
  const ledger = recordingLedger();
  const logger = recordingLogger();
  const error = new Error("must provide --title\nUsage: gh pr create");
  error.stderr = "x".repeat(5000);
  const result = recordCrewError({
    item: { id: "big-js:A-1", issueKey: "A-1", target: "big-js" },
    ledger,
    logger,
    role: "Verifier",
    error,
  });
  assert.equal(result.reason, "must provide --title");
  assert.equal(ledger.records.at(-1).reason, "must provide --title");
  assert.ok(!("stderr" in ledger.records.at(-1)));
  assert.equal(logger.logs.at(-1).event, "crew error for big-js:A-1: must provide --title");
  assert.equal(logger.logs.at(-1).data.stderr.length, 4000);
});

test("isCrewErrorResult detects a crew error in the final workflow output", () => {
  assert.equal(isCrewErrorResult({ output: { result: { decision: CREW_ERROR_DECISION } } }), true);
  assert.equal(isCrewErrorResult({ output: { result: { crewError: true } } }), true);
  assert.equal(isCrewErrorResult({ output: { result: { decision: "FIX" } } }), false);
  assert.equal(isCrewErrorResult(null), false);
});

test("ranTirion reads the fix/rework flag from the workflow output", () => {
  assert.equal(ranTirion({ output: { result: { ranTirion: true } } }), true);
  assert.equal(ranTirion({ output: { result: { ranTirion: false } } }), false);
  assert.equal(ranTirion({ output: { result: {} } }), false);
  assert.equal(ranTirion(null), false);
});

test("triagePrompt and fixPrompt include the lane-appropriate details", () => {
  const prompt = triagePrompt(issueItem, target);
  assert.match(prompt, /A-1/);
  assert.match(prompt, /javascript:S7767 \(no unused\)/);
  assert.match(prompt, /big\.js:12/);
  assert.match(prompt, /ES3 only/);

  const fix = fixPrompt(workflowInput(), { instruction: "drop the variable" });
  assert.match(fix, /drop the variable/);
  assert.match(fix, /A-1/);

  const coverageFix = fixPrompt(
    workflowInput({
      id: "big-js:coverage:big.js",
      lane: "coverage",
      target: "big-js",
      issueKey: "coverage:big.js",
      rule: "coverage",
      ruleName: "Coverage",
      message: "",
      file: "big.js",
      uncoveredLines: [3, 7],
    }),
    { instruction: "unused" },
  );
  assert.match(coverageFix, /Add tests only/);
  assert.match(coverageFix, /3, 7/);
});

test("reviewPrompt includes the issue or coverage details and constraints", () => {
  const issue = reviewPrompt(issueItem, target);
  assert.match(issue, /A-1/);
  assert.match(issue, /javascript:S7767 \(no unused\)/);
  assert.match(issue, /big\.js:12/);
  assert.match(issue, /ES3 only/);

  const coverage = reviewPrompt({ lane: "coverage", file: "big.js", uncoveredLines: [3, 7] }, target);
  assert.match(coverage, /uncovered lines of big\.js/);
  assert.match(coverage, /3, 7/);
});

test("prBody describes an issue fix and the quality-gate requirement", () => {
  const body = prBody({
    item: issueItem,
    target,
    tirion: { sessionId: "sess-1", usd: 0.5 },
  });
  assert.match(body, /Fixes SonarQube issue A-1/);
  assert.match(body, /Rule: javascript:S7767/);
  assert.match(body, /Message: remove this/);
  assert.match(body, /Location: big\.js:12/);
  assert.match(body, /https:\/\/sonarcloud\.io\/project\/issues\?id=proj&open=A-1/);
  assert.match(body, /Tirion session sess-1 \$0\.5/);
  assert.match(body, /required status check sonarqube\/quality-gate/);
});

test("prBody and lineRange describe coverage items by file and line range", () => {
  assert.equal(lineRange([]), "");
  assert.equal(lineRange([7]), "7");
  assert.equal(lineRange([3, 7]), "3-7");
  const body = prBody({
    item: { lane: "coverage", file: "big.js", uncoveredLines: [3, 7] },
    target,
    tirion: { sessionId: "sess-2", usd: 0.25 },
  });
  assert.match(body, /uncovered lines of big\.js \(lines 3-7\)/);
  assert.match(body, /Tirion session sess-2 \$0\.25/);
  assert.match(body, /required status check sonarqube\/quality-gate/);
});

test("gateStatus reads both response shapes", () => {
  assert.equal(gateStatus({ projectStatus: { status: "OK" } }), "OK");
  assert.equal(
    gateStatus({ component: { measures: [{ metric: "quality_gate_details", value: "ERROR" }] } }),
    "ERROR",
  );
  assert.equal(
    gateStatus({ component: { measures: [{ metric: "quality_gate_details", value: '{"level":"OK"}' }] } }),
    "OK",
  );
  assert.equal(gateStatus(null), undefined);
  assert.equal(gateStatus({}), undefined);
});

test("guardImpl covers coverage items and rule-guard overrides", () => {
  const ledger = recordingLedger();
  const logger = recordingLogger();

  const coverage = guardImpl(
    { input: workflowInput({ ...issueItem, lane: "coverage", uncoveredLines: [1] }), triage: "" },
    { ledger, logger },
  );
  assert.deepEqual(coverage, { decision: "FIX", reason: "coverage lane: add tests for uncovered lines", instruction: coverage.instruction, diffCap: DEFAULT_DIFF_CAP });
  assert.equal(ledger.records[0].status, "triaged");

  const skipped = guardImpl(
    { input: workflowInput({ ...issueItem, rule: "javascript:S9999" }), triage: "FIX: do it" },
    { ledger: recordingLedger(), logger: recordingLogger() },
  );
  assert.equal(skipped.decision, "SKIP");
  assert.match(skipped.reason, /not on the allow-list/);

  const humanInput = buildWorkflowInput({
    item: { ...issueItem, rule: "javascript:S6534" },
    target: { ...target, allowList: ["javascript:S7767", "javascript:S6534"], alwaysHuman: ["javascript:S6534"] },
    shift,
  });
  const human = guardImpl(
    { input: humanInput, triage: "FIX: do it" },
    { ledger: recordingLedger(), logger: recordingLogger() },
  );
  assert.equal(human.decision, "HUMAN");
});

test("guardImpl defers to the model when the rule is allowed and writes ledger statuses", () => {
  const ledger = recordingLedger();
  const fix = guardImpl({ input: workflowInput(), triage: "FIX: drop it" }, { ledger });
  assert.deepEqual(fix, { decision: "FIX", reason: "drop it", instruction: "drop it", diffCap: DEFAULT_DIFF_CAP });
  assert.equal(ledger.records.length, 1);

  const ledger2 = recordingLedger();
  guardImpl({ input: workflowInput(), triage: "SKIP: too risky" }, { ledger: ledger2 });
  assert.deepEqual(ledger2.records.map((r) => r.status), ["triaged", "skipped"]);

  const ledger3 = recordingLedger();
  guardImpl({ input: workflowInput(), triage: "HUMAN: public API" }, { ledger: ledger3 });
  assert.deepEqual(ledger3.records.map((r) => r.status), ["triaged", "human"]);
});

test("guardImpl skips a target skip rule before trusting the model", () => {
  const skippedTarget = { ...target, skipRules: ["javascript:S7767"], skipRulesReason: "ES3 only" };
  const input = buildWorkflowInput({ item: issueItem, target: skippedTarget, shift });
  const ledger = recordingLedger();
  const result = guardImpl({ input, triage: "FIX: do it" }, { ledger });
  assert.equal(result.decision, "SKIP");
  assert.equal(result.reason, "ES3 only");
  assert.deepEqual(ledger.records.map((r) => r.status), ["triaged", "skipped"]);
});

test("guardImpl routes a matching humanWhen message to HUMAN whatever the model said", () => {
  const humanTarget = {
    ...target,
    allowList: ["javascript:S7773"],
    humanWhen: [
      { rule: "javascript:S7773", messageIncludes: ["isNaN", "isFinite"], reason: "coercion change" },
    ],
  };
  const item = { ...issueItem, rule: "javascript:S7773", message: "Prefer Number.isNaN over isNaN" };
  const input = buildWorkflowInput({ item, target: humanTarget, shift });
  const ledger = recordingLedger();
  const result = guardImpl({ input, triage: "FIX: replace it" }, { ledger });
  assert.equal(result.decision, "HUMAN");
  assert.equal(result.reason, "coercion change");
  assert.deepEqual(ledger.records.map((r) => r.status), ["triaged", "human"]);
});

test("guardImpl defers to the model when the humanWhen message does not match", () => {
  const humanTarget = {
    ...target,
    allowList: ["javascript:S7773"],
    humanWhen: [{ rule: "javascript:S7773", messageIncludes: ["isNaN"], reason: "coercion change" }],
  };
  const item = { ...issueItem, rule: "javascript:S7773", message: "something unrelated" };
  const input = buildWorkflowInput({ item, target: humanTarget, shift });
  const result = guardImpl({ input, triage: "FIX: do it" }, {});
  assert.equal(result.decision, "FIX");
});

test("prepareImpl passes non-FIX through and otherwise clones and branches", async () => {
  const passthrough = { decision: "SKIP" };
  assert.deepEqual(await prepareImpl({ input: workflowInput(), previous: passthrough }, {}), passthrough);

  const run = fakeRun({
    "rev-parse --verify nightshift/A-1": () => ({ code: 128, stdout: "", stderr: "not found" }),
  });
  const result = await prepareImpl({ input: workflowInput(), previous: { decision: "FIX", instruction: "x" } }, { run });
  assert.equal(result.decision, "FIX");
  assert.equal(result.branch, "nightshift/A-1");
  assert.equal(result.hasCommits, false);
});

test("prepareImpl logs the prepare step under the Fixer role", async () => {
  const logger = recordingLogger();
  const run = fakeRun({
    "rev-parse --verify nightshift/A-1": () => ({ code: 128, stdout: "", stderr: "not found" }),
  });
  await prepareImpl({ input: workflowInput(), previous: { decision: "FIX", instruction: "x" } }, { run, logger });
  assert.equal(logger.logs[0].role, "Fixer");
  assert.match(logger.logs[0].event, /prepared big-js:A-1 on nightshift\/A-1/);
});

test("fixImpl passes non-FIX through and stops on budget", async () => {
  const passthrough = { decision: "SKIP" };
  assert.equal((await fixImpl({ input: workflowInput(), previous: passthrough }, {})).decision, "SKIP");

  const ledger = recordingLedger();
  const result = await fixImpl(
    { input: workflowInput(), previous: { decision: "FIX", instruction: "x" } },
    { ledger, budget: { canSpend: () => false } },
  );
  assert.equal(result.decision, "BUDGET");
  assert.equal(ledger.records[0].status, "failed");
  assert.equal(result.ranTirion, undefined);
});

test("fixImpl reuses an already-committed fix and commits the message", async () => {
  const ledger = recordingLedger();
  const logger = recordingLogger();
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args.join(" "));
    if (args[0] === "status") return ok(" M big.js\n");
    return ok();
  };
  const result = await fixImpl(
    { input: workflowInput(), previous: { decision: "FIX", instruction: "x", hasCommits: true } },
    { ledger, logger, run, tirion: async () => { throw new Error("should not run"); } },
  );
  assert.equal(result.committed, true);
  assert.ok(calls.some((c) => c.startsWith("commit -m nightshift: A-1 javascript:S7767")));
  assert.equal(result.ranTirion, undefined);
});

test("fixImpl resets, runs Tirion and records its session and cost", async () => {
  const ledger = recordingLedger();
  const run = fakeRun({
    "status --porcelain": () => ok(" M big.js\n"),
  });
  let tirionArgs;
  const tirion = async (args, deps) => {
    tirionArgs = { args, deps };
    return { sessionId: "sess-1", usd: 0.001, exitCode: 0 };
  };
  const result = await fixImpl(
    { input: workflowInput(), previous: { decision: "FIX", instruction: "drop it" } },
    { ledger, run, tirion },
  );
  assert.equal(result.committed, true);
  assert.equal(result.tirion.sessionId, "sess-1");
  assert.equal(result.ranTirion, true);
  assert.equal(tirionArgs.args.cwd, "/tmp/target");
  assert.equal(tirionArgs.deps.mcpConfigPath, "mcp.json");
  assert.equal(ledger.records[0].status, "fixing");
  assert.equal(ledger.records[0].usd, 0.001);
});

test("fixImpl records a crew error when Tirion throws", async () => {
  const ledger = recordingLedger();
  const run = fakeRun();
  const result = await fixImpl(
    { input: workflowInput(), previous: { decision: "FIX", instruction: "x" } },
    { ledger, run, tirion: async () => { throw new Error("boom"); } },
  );
  assert.equal(result.decision, "CREW_ERROR");
  assert.equal(result.crewError, true);
  assert.equal(result.ranTirion, true);
  assert.equal(ledger.records[0].status, "crew_error");
  assert.equal(ledger.records[0].reason, "boom");
  assert.equal(ledger.records[0].crewErrorAttempts, 1);
});

test("fixImpl records a crew error when Tirion exits non-zero", async () => {
  const ledger = recordingLedger();
  const logger = recordingLogger();
  const run = fakeRun();
  const tirion = async () => ({ sessionId: undefined, usd: 0, exitCode: 1, stdout: "", stderr: "missing DEEPSEEK_API_KEY\n" });
  const result = await fixImpl(
    { input: workflowInput(), previous: { decision: "FIX", instruction: "x" } },
    { ledger, logger, run, tirion },
  );
  assert.equal(result.decision, "CREW_ERROR");
  assert.equal(result.crewError, true);
  assert.equal(result.ranTirion, true);
  assert.equal(ledger.records[0].status, "fixing");
  assert.equal(ledger.records[1].status, "crew_error");
  assert.match(ledger.records[1].reason, /tirion failed exit 1: missing DEEPSEEK_API_KEY/);
  assert.ok(logger.logs.some((log) => /tirion failed big-js:A-1 exit 1/.test(log.event)));
});

test("fixImpl skips with reason no change when Tirion exits clean but changes nothing", async () => {
  const ledger = recordingLedger();
  const logger = recordingLogger();
  const run = fakeRun({ "status --porcelain": () => ok("") });
  const tirion = async () => ({ sessionId: "sess-1", usd: 0.001, exitCode: 0, stdout: "", stderr: "" });
  const result = await fixImpl(
    { input: workflowInput(), previous: { decision: "FIX", instruction: "x" } },
    { ledger, logger, run, tirion },
  );
  assert.equal(result.decision, "SKIP");
  assert.equal(result.reason, "no change");
  assert.equal(result.ranTirion, true);
  assert.equal(result.committed, false);
  assert.equal(ledger.records.at(-1).status, "skipped");
  assert.equal(ledger.records.at(-1).reason, "no change");
  assert.ok(logger.logs.some((log) => /made no change/.test(log.event)));
});

test("reworkFailure lists the failing checks", () => {
  const failure = reworkFailure({
    tests: "fail",
    testsTail: "AssertionError",
    gate: "FAIL",
    gateValue: "ERROR",
    newIssues: ["N-1"],
    withinCap: false,
    diff: { added: 10, removed: 5 },
  });
  assert.match(failure, /Tests failed/);
  assert.match(failure, /Quality gate: ERROR/);
  assert.match(failure, /N-1/);
  assert.match(failure, /15 lines/);
});

test("verifyImpl passes non-FIX through", async () => {
  const previous = { decision: "SKIP" };
  assert.equal((await verifyImpl({ input: workflowInput(), previous }, {})).decision, "SKIP");
});

test("verifyImpl runs the full PR gate path when tests pass", async () => {
  const ledger = recordingLedger();
  const logger = recordingLogger();
  let listCount = 0;
  const createCalls = [];
  const run = fakeRun({
    "diff --numstat origin/main...HEAD": () => ok("1\t1\tsrc/a.mjs\n"),
    test: () => ok("all tests passed\n"),
    "pr list --head nightshift/A-1 --state all --json number,state,url,isDraft": () => {
      listCount += 1;
      return listCount === 1
        ? ok("[]")
        : ok(JSON.stringify([{ number: 7, state: "OPEN", url: "https://github.com/o/r/pull/7", isDraft: true }]));
    },
    "pr create --base main --head nightshift/A-1 --title nightshift: A-1 javascript:S7767 --body-file - --draft": (cmd, args, opts) => {
      createCalls.push({ args, opts });
      return ok();
    },
    "rev-parse HEAD": () => ok("abc123\n"),
  });
  const scan = async (t, opts, deps) => ({ ceTaskId: "task1", dashboardUrl: "https://sonar/dashboard" });
  const sonar = {
    async waitForTask(id) { assert.equal(id, "task1"); },
    async qualityGate() { return { projectStatus: { status: "OK" } }; },
    async searchIssues() { return [{ key: "N-1" }]; },
  };

  const result = await verifyImpl(
    { input: workflowInput(), previous: { decision: "FIX", instruction: "x", branch: "nightshift/A-1" } },
    { ledger, logger, run, scan, sonar, token: "tok" },
  );

  assert.equal(result.tests, "pass");
  assert.equal(result.gate, "OK");
  assert.equal(result.withinCap, true);
  assert.deepEqual(result.newIssues, ["N-1"]);
  assert.equal(result.sha, "abc123");
  assert.equal(result.pr.number, 7);
  assert.equal(ledger.records[0].status, "verifying");
  assert.equal(createCalls.length, 1);
  assert.deepEqual(createCalls[0].args.slice(0, 6), ["pr", "create", "--base", "main", "--head", "nightshift/A-1"]);
  assert.ok(createCalls[0].opts.input.includes("Fixes SonarQube issue A-1"));
  assert.ok(createCalls[0].opts.input.includes("required status check sonarqube/quality-gate"));
});

test("verifyImpl records failing tests without pushing a PR", async () => {
  const ledger = recordingLedger();
  const run = fakeRun({
    "diff --numstat origin/main...HEAD": () => ok("1\t1\tsrc/a.mjs\n"),
    test: () => ({ code: 1, stdout: "", stderr: "boom" }),
  });
  const result = await verifyImpl(
    { input: workflowInput(), previous: { decision: "FIX", instruction: "x" } },
    { ledger, run, scan: async () => { throw new Error("must not scan"); }, sonar: {} },
  );
  assert.equal(result.tests, "fail");
  assert.equal(result.pr, undefined);
  assert.equal(ledger.records[0].tests, "fail");
});

test("verifyImpl returns the unified diff cut to the review cap", async () => {
  const lines = Array.from({ length: DEFAULT_REVIEW_DIFF_LINES + 10 }, (_, i) => `+line ${i}`);
  const run = fakeRun({
    "diff --numstat origin/main...HEAD": () => ok("1\t1\tsrc/a.mjs\n"),
    "diff origin/main...HEAD": () => ok(lines.join("\n")),
    test: () => ({ code: 1, stdout: "", stderr: "boom" }),
  });
  const result = await verifyImpl(
    { input: workflowInput(), previous: { decision: "FIX", instruction: "x" } },
    { ledger: recordingLedger(), run, scan: async () => { throw new Error("must not scan"); }, sonar: {} },
  );
  assert.equal(result.tests, "fail");
  assert.equal(result.diffText.split("\n").length, DEFAULT_REVIEW_DIFF_LINES);
  assert.match(result.diffText, /^\+line 0/);
});

test("verifyImpl runs the coverage command for coverage-lane items", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "npx" && args.includes("c8")) return { code: 1, stdout: "", stderr: "coverage boom" };
    return ok();
  };
  const result = await verifyImpl(
    {
      input: workflowInput({ ...issueItem, lane: "coverage", issueKey: "coverage:big.js:1-1", file: "big.js", uncoveredLines: [1] }),
      previous: { decision: "FIX", instruction: "x" },
    },
    { run, scan: async () => { throw new Error("must not scan"); }, sonar: {} },
  );
  assert.equal(result.tests, "fail");
  assert.ok(calls.some((c) => c.cmd === "npx" && c.args.includes("c8") && c.args.includes("--reporter=lcov")));
});

test("reworkImpl passes through a clean verify and reworks a failed one once", async () => {
  const clean = { decision: "FIX", tests: "pass", gate: "OK", withinCap: true };
  assert.equal((await reworkImpl({ input: workflowInput(), previous: clean }, {})).reworked, false);

  const ledger = recordingLedger();
  let listCount = 0;
  const run = fakeRun({
    "status --porcelain": () => ok(" M big.js\n"),
    "pr list --head nightshift/A-1 --state all --json number,state,url,isDraft": () => {
      listCount += 1;
      return listCount === 1
        ? ok("[]")
        : ok(JSON.stringify([{ number: 7, state: "OPEN", url: "https://github.com/o/r/pull/7", isDraft: true }]));
    },
  });
  const tirion = async () => ({ sessionId: "r1", usd: 0.002, exitCode: 0 });
  const scan = async () => ({ ceTaskId: "task2" });
  const sonar = {
    async waitForTask() {},
    async qualityGate() { return { projectStatus: { status: "OK" } }; },
    async searchIssues() { return []; },
  };
  const failed = { decision: "FIX", instruction: "x", tests: "fail", testsTail: "boom", gate: "FAIL", withinCap: true, diff: { added: 1, removed: 0 }, newIssues: [] };
  const result = await reworkImpl(
    { input: workflowInput(), previous: failed },
    { ledger, run, tirion, scan, sonar, token: "tok" },
  );
  assert.equal(result.reworked, true);
  assert.equal(result.tests, "pass");
  assert.equal(result.ranTirion, true);
  assert.ok(ledger.records.some((r) => r.status === "reworking"));
});

test("reworkImpl records a crew error when the rework Tirion exits non-zero", async () => {
  const ledger = recordingLedger();
  const run = fakeRun();
  const tirion = async () => ({ sessionId: undefined, usd: 0, exitCode: 1, stdout: "", stderr: "boom\n" });
  const failed = { decision: "FIX", instruction: "x", tests: "fail", testsTail: "boom", gate: "FAIL", withinCap: true, diff: { added: 1, removed: 0 }, newIssues: [] };
  const result = await reworkImpl(
    { input: workflowInput(), previous: failed },
    { ledger, run, tirion },
  );
  assert.equal(result.decision, "CREW_ERROR");
  assert.equal(result.ranTirion, true);
  assert.match(ledger.records.at(-1).reason, /rework tirion failed exit 1: boom/);
});

test("verifyImpl installs dependencies before running tests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-verify-install-"));
  try {
    const calls = [];
    const run = async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (args[0] === "test") return { code: 1, stdout: "", stderr: "boom" };
      return ok();
    };
    const installTarget = { ...target, cloneDir: dir, installCommand: "npm ci" };
    const input = buildWorkflowInput({ item: issueItem, target: installTarget, shift });
    const result = await verifyImpl(
      { input, previous: { decision: "FIX", instruction: "x" } },
      { run, scan: async () => { throw new Error("must not scan"); }, sonar: {} },
    );
    assert.equal(result.tests, "fail");
    assert.ok(calls.indexOf("npm ci") < calls.indexOf("npm test"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mergeImpl passes non-FIX through and merges a green PR", async () => {
  const noPr = fakeRun({ "pr list --head nightshift/A-1 --state all --json number,state,url,isDraft": () => ok("[]") });
  assert.equal((await mergeImpl({ input: workflowInput(), previous: { decision: "HUMAN" } }, { run: noPr })).decision, "HUMAN");

  const ledger = recordingLedger();
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    return ok();
  };
  let analyzed;
  const analyze = async (t, opts, deps) => {
    analyzed = { t, opts, deps };
    return { ceTaskId: "task3" };
  };
  const sonar = { async waitForTask() {} };
  const result = await mergeImpl(
    {
      input: workflowInput(),
      previous: { decision: "FIX", pr: { number: 7, url: "https://x/7" }, tests: "pass", withinCap: true, gate: "OK", tirion: { sessionId: "s1", usd: 0.001 } },
      review: "APPROVE: safe",
    },
    { ledger, run, analyze, sonar, token: "tok" },
  );
  assert.equal(result.merged, true);
  assert.equal(ledger.records[0].status, "merged");
  assert.equal(ledger.records[0].sessionId, "s1");
  assert.equal(analyzed.opts.pullRequest, undefined);
  assert.equal(analyzed.deps.token, "tok");
  assert.equal(analyzed.deps.run, run);
  assert.ok(calls.indexOf("gh pr ready 7") < calls.indexOf("gh pr merge 7 --squash --delete-branch"));
});

test("mergeImpl marks a failed PR draft and stops human or failed", async () => {
  const ledger = recordingLedger();
  const run = fakeRun();
  const human = await mergeImpl(
    {
      input: workflowInput(),
      previous: { decision: "FIX", pr: { number: 7, url: "https://x/7" }, tests: "fail", testsTail: "boom", withinCap: true, gate: "FAIL" },
      review: "APPROVE: safe",
    },
    { ledger, run, scan: async () => ({ ceTaskId: "x" }), sonar: { async waitForTask() {} } },
  );
  assert.equal(human.finalStatus, "human");
  assert.equal(ledger.records[0].status, "human");

  const ledger2 = recordingLedger();
  await mergeImpl(
    {
      input: workflowInput(),
      previous: { decision: "FIX", pr: { number: 8, url: "https://x/8" }, tests: "pass", withinCap: false, gate: "OK", diff: { added: 500, removed: 0 } },
      review: "APPROVE: safe",
    },
    { ledger: ledger2, run: fakeRun(), scan: async () => ({ ceTaskId: "x" }), sonar: { async waitForTask() {} } },
  );
  assert.equal(ledger2.records[0].status, "failed");
});

test("mergeImpl leaves an existing PR draft with a comment for a HUMAN decision", async () => {
  const ledger = recordingLedger();
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (args[1] === "list") {
      return ok(JSON.stringify([{ number: 5, state: "OPEN", url: "https://x/5", isDraft: false }]));
    }
    return ok();
  };
  const result = await mergeImpl(
    { input: workflowInput(), previous: { decision: "HUMAN", reason: "coercion change" } },
    { ledger, run, scan: async () => { throw new Error("must not scan"); }, sonar: {} },
  );
  assert.equal(result.decision, "HUMAN");
  assert.equal(result.merged, undefined);
  assert.ok(calls.includes("gh pr ready 5 --undo"));
  assert.ok(calls.some((c) => c.startsWith("gh pr comment 5 --body A human must decide: coercion change")));
  assert.equal(ledger.records[0].status, "human");
  assert.equal(ledger.records[0].prNumber, 5);
  assert.equal(ledger.records[0].prUrl, "https://x/5");
});

test("mergeImpl refuses a HUMAN review and leaves a draft quoting the reviewer", async () => {
  const ledger = recordingLedger();
  const logger = recordingLogger();
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    return ok();
  };
  const result = await mergeImpl(
    {
      input: workflowInput(),
      previous: { decision: "FIX", pr: { number: 7, url: "https://x/7" }, tests: "pass", withinCap: true, gate: "OK" },
      review: "HUMAN: Number.isNaN does not coerce",
    },
    { ledger, logger, run, scan: async () => { throw new Error("must not scan"); }, sonar: {} },
  );
  assert.equal(result.merged, false);
  assert.equal(result.finalStatus, "human");
  assert.equal(result.reason, "Number.isNaN does not coerce");
  assert.ok(calls.includes("gh pr ready 7 --undo"));
  assert.ok(calls.some((c) => c.startsWith("gh pr comment 7 --body A human must decide: Number.isNaN does not coerce")));
  assert.equal(ledger.records[0].status, "human");
  assert.equal(ledger.records[0].reason, "Number.isNaN does not coerce");
  assert.equal(logger.logs.find((log) => log.role === "Reviewer").event, "review HUMAN big-js:A-1: Number.isNaN does not coerce");
});

test("mergeImpl keeps the failure reason when a HUMAN review arrives on a failing item", async () => {
  const ledger = recordingLedger();
  const result = await mergeImpl(
    {
      input: workflowInput(),
      previous: { decision: "FIX", pr: { number: 7, url: "https://x/7" }, tests: "fail", testsTail: "boom", withinCap: true, gate: "FAIL" },
      review: "HUMAN: behaviour change",
    },
    { ledger, run: fakeRun(), scan: async () => ({ ceTaskId: "x" }), sonar: { async waitForTask() {} } },
  );
  assert.equal(result.finalStatus, "human");
  assert.match(ledger.records[0].reason, /Tests failed/);
  assert.ok(!ledger.records[0].reason.includes("behaviour change"));
});

test("mergeImpl logs the reviewer verdict under the Reviewer role", async () => {
  const ledger = recordingLedger();
  const logger = recordingLogger();
  const run = async (cmd, args) => {
    if (args[1] === "view") return ok(JSON.stringify({ state: "OPEN" }));
    return ok();
  };
  await mergeImpl(
    {
      input: workflowInput(),
      previous: { decision: "FIX", pr: { number: 7, url: "https://x/7" }, tests: "pass", withinCap: true, gate: "OK" },
      review: "APPROVE: minimal change",
    },
    { ledger, logger, run, analyze: async () => ({ ceTaskId: "task9" }), sonar: { async waitForTask() {} }, token: "tok" },
  );
  const reviewLog = logger.logs.find((log) => log.role === "Reviewer");
  assert.equal(reviewLog.event, "review APPROVE big-js:A-1: minimal change");
  assert.deepEqual(reviewLog.data, { decision: "APPROVE", reason: "minimal change" });
});

test("checkpointFilePath sanitises and checkpoint save/load round-trips", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-checkpoint-"));
  try {
    const itemId = "big-js:A-1";
    const file = checkpointFilePath(dir, itemId);
    assert.match(file, /big-js-A-1\.json$/);

    const event = {
      kind: "workflow.checkpointed",
      workflowRunId: "run-1",
      checkpoint: {
        id: "cp-1",
        phase: "after_superstep",
        superstep: 2,
        completedNodeIds: ["guard", "prepare"],
        nextNodeIds: ["fix"],
        scheduledNodeIds: [],
        matchedEdgeIds: [],
        state: { input: {} },
        createdAt: "2026-01-01T00:00:00Z",
      },
    };
    const logger = recordingLogger();
    saveCheckpoint({ runsDir: dir, itemId, input: { item: { id: itemId } }, event, logger });

    const loaded = loadCheckpoint(dir, itemId);
    assert.equal(loaded.phase, "after_superstep");
    assert.equal(loaded.workflowRunId, "run-1");
    assert.equal(loaded.itemId, itemId);
    assert.deepEqual(
      logger.logs.map((log) => log.event),
      ["checkpoint: big-js:A-1 done guard -> fix", "checkpoint: big-js:A-1 done prepare -> fix"],
    );
    assert.equal(loadCheckpoint(dir, "missing"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpointSaver ignores non-checkpoint events and drills on the named step", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-checkpoint-"));
  try {
    const logger = recordingLogger();
    const saver = checkpointSaver({ runsDir: dir, itemId: "x", input: { item: { id: "x" } }, logger, drillPauseStepId: "fix", drillPauseMs: 0 });
    await saver({ kind: "workflow.step.finished" });
    assert.equal(logger.logs.length, 0);

    const event = {
      kind: "workflow.checkpointed",
      workflowRunId: "r",
      checkpoint: {
        phase: "after_superstep",
        completedNodeIds: ["fix"],
        nextNodeIds: ["verify"],
        state: {},
      },
    };
    await saver(event);
    assert.match(logger.logs[0].event, /checkpoint: x done fix -> verify/);
    assert.match(logger.logs[1].event, /drill_pause after fix/);
    assert.equal(existsSync(checkpointFilePath(dir, "x")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpointSaver logs each completed step only the first time it appears", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-checkpoint-once-"));
  try {
    const logger = recordingLogger();
    const saver = checkpointSaver({ runsDir: dir, itemId: "big-js:A-1", input: { item: { id: "big-js:A-1" } }, logger });
    const event = (completedNodeIds, nextNodeIds) => ({
      kind: "workflow.checkpointed",
      workflowRunId: "r",
      checkpoint: { phase: "after_superstep", completedNodeIds, nextNodeIds, state: {} },
    });
    await saver(event(["triage"], ["guard"]));
    await saver(event(["triage", "guard"], ["prepare"]));
    await saver(event(["triage", "guard"], ["prepare"]));
    assert.deepEqual(
      logger.logs.map((log) => log.event),
      [
        "checkpoint: big-js:A-1 done triage -> guard",
        "checkpoint: big-js:A-1 done guard -> prepare",
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runOrResume runs fresh, skips finished and resumes an unfinished checkpoint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-runorresume-"));
  const logger = recordingLogger();
  const calls = [];
  const app = {
    async runWorkflow(workflow, input, opts) { calls.push(["run", input, opts]); return { status: "success" }; },
    async resumeWorkflow(workflow, input, opts) { calls.push(["resume", input, opts]); return { status: "success" }; },
  };
  try {
    const input = { item: { id: "big-js:A-1" } };
    await runOrResume(input, { app, workflow: {}, logger, runsDir: dir });
    assert.equal(calls[0][0], "run");

    const finished = {
      kind: "workflow.checkpointed",
      workflowRunId: "r",
      checkpoint: { phase: "finished", completedNodeIds: [], nextNodeIds: [], state: {} },
    };
    saveCheckpoint({ runsDir: dir, itemId: "big-js:A-1", input, event: finished, logger });
    assert.equal(await runOrResume(input, { app, workflow: {}, logger, runsDir: dir }), null);
    assert.equal(calls.length, 1);

    const mid = {
      kind: "workflow.checkpointed",
      workflowRunId: "r2",
      checkpoint: {
        phase: "after_superstep",
        completedNodeIds: ["guard"],
        nextNodeIds: ["prepare"],
        state: { input },
      },
    };
    saveCheckpoint({ runsDir: dir, itemId: "big-js:A-1", input, event: mid, logger });
    await runOrResume(input, { app, workflow: {}, logger, runsDir: dir });
    assert.equal(calls[1][0], "resume");
    assert.equal(calls[1][2].checkpoint.phase, "after_superstep");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runOrResume deletes the checkpoint when a resumed run ends on a crew error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-crewerror-"));
  const logger = recordingLogger();
  const calls = [];
  const app = {
    async runWorkflow() { calls.push("run"); return { output: { result: { decision: "CREW_ERROR" } } }; },
    async resumeWorkflow() { calls.push("resume"); return { output: { result: { decision: "CREW_ERROR" } } }; },
  };
  try {
    const input = { item: { id: "big-js:A-1" } };
    const mid = {
      kind: "workflow.checkpointed",
      workflowRunId: "r2",
      checkpoint: {
        phase: "after_superstep",
        completedNodeIds: ["guard"],
        nextNodeIds: ["prepare"],
        state: { input },
      },
    };
    saveCheckpoint({ runsDir: dir, itemId: "big-js:A-1", input, event: mid, logger });
    const result = await runOrResume(input, { app, workflow: {}, logger, runsDir: dir });
    assert.equal(calls[0], "resume");
    assert.equal(result.output.result.decision, "CREW_ERROR");
    assert.equal(existsSync(checkpointFilePath(dir, "big-js:A-1")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpointSteps drops the input node and returns completed and next", () => {
  assert.deepEqual(
    checkpointSteps({ completedNodeIds: ["input", "triage", "guard"], nextNodeIds: ["prepare"] }),
    { completed: ["triage", "guard"], next: ["prepare"] },
  );
  assert.deepEqual(checkpointSteps(undefined), { completed: [], next: [] });
});

test("runOrResume logs one resume line and skipped steps before resuming", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-runorresume-resume-"));
  const logger = recordingLogger();
  const order = [];
  const app = {
    async runWorkflow() { throw new Error("must not run fresh"); },
    async resumeWorkflow() { order.push("resume"); return { status: "success" }; },
  };
  try {
    const input = { item: { id: "big-js:A-1" } };
    const mid = {
      kind: "workflow.checkpointed",
      workflowRunId: "r2",
      checkpoint: {
        phase: "after_superstep",
        completedNodeIds: ["input", "triage", "guard", "prepare", "fix"],
        nextNodeIds: ["verify"],
        state: { input },
      },
    };
    saveCheckpoint({ runsDir: dir, itemId: "big-js:A-1", input, event: mid, logger });
    await runOrResume(input, { app, workflow: {}, logger, runsDir: dir });

    assert.equal(order[0], "resume");
    const resumeLog = logger.logs.find((log) => log.event.startsWith("resumed "));
    assert.ok(resumeLog);
    assert.match(resumeLog.event, /resumed big-js:A-1 at step verify \(completed: triage, guard, prepare, fix\)/);
    assert.deepEqual(resumeLog.data, {
      itemId: "big-js:A-1",
      completed: ["triage", "guard", "prepare", "fix"],
      next: ["verify"],
    });
    const skipped = logger.logs.filter((log) => log.event.startsWith("skipped ")).map((log) => log.event);
    assert.deepEqual(skipped, [
      "skipped triage: already done before the restart",
      "skipped guard: already done before the restart",
      "skipped prepare: already done before the restart",
      "skipped fix: already done before the restart",
    ]);
    assert.ok(logger.logs.indexOf(resumeLog) < logger.logs.findIndex((log) => log.event.startsWith("skipped ")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildWorkflow lays out the steps in order", () => {
  const workflow = buildWorkflow();
  assert.deepEqual(
    workflow.workflow.nodes.map((node) => node.id),
    ["input", "triage", "guard", "prepare", "fix", "verify", "rework", "review", "merge", "note", "final"],
  );
});

test("createToolkit registers the six tool names and calls impls", async () => {
  const tools = createToolkit({ ledger: recordingLedger() });
  assert.deepEqual(tools.map((t) => t.name), ["guard", "prepare", "fix", "verify", "rework", "merge"]);

  const guard = tools.find((t) => t.name === "guard");
  const result = await guard.execute({ input: workflowInput({ ...issueItem, rule: "javascript:S9999" }), triage: "FIX: x" });
  assert.equal(result.decision, "SKIP");
});

test("createApp builds an Omega app without sending a request", () => {
  const app = createApp({ model: crewModel({}, { groq: false }) });
  assert.equal(typeof app.runWorkflow, "function");
  assert.equal(typeof app.run, "function");
});

test("createApp registers the triage, note, reviewer and reporter agents", () => {
  const app = createApp({ model: crewModel({}, { groq: false }) });
  assert.equal(app.getAgent(TRIAGE_AGENT_ID).id, TRIAGE_AGENT_ID);
  assert.equal(app.getAgent(NOTE_AGENT_ID).id, NOTE_AGENT_ID);
  assert.equal(app.getAgent(REVIEWER_AGENT_ID).id, REVIEWER_AGENT_ID);
  assert.equal(app.getAgent(REPORTER_AGENT_ID).id, REPORTER_AGENT_ID);
});

test("configureToolJournal sets a file-backed default journal once", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-journal-"));
  try {
    const path = join(dir, "tool-journal.json");
    assert.equal(configureToolJournal({ path }), true);
    assert.equal(configureToolJournal({ path }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DEFAULT_RUNS_DIR lives under the repo state directory", () => {
  assert.match(DEFAULT_RUNS_DIR, /state[/\\]runs$/);
});

test("buildWorkflowInput resolves the per-lane diff cap and default cost estimate", () => {
  const input = buildWorkflowInput({ item: issueItem, target, shift: { ...shift, diffCaps: { issue: 12 } } });
  assert.equal(input.shift.diffCap, 12);
  assert.equal(input.item.id, "big-js:A-1");
  assert.match(input.triagePrompt, /A-1/);
});

test("buildWorkflowInput carries the configured tirion model", () => {
  const input = buildWorkflowInput({ item: issueItem, target, shift: { ...shift, tirionModel: "deepseek-v4-flash" } });
  assert.equal(input.shift.tirionModel, "deepseek-v4-flash");
});

test("fixImpl passes the configured tirion model to Tirion", async () => {
  const run = fakeRun({ "status --porcelain": () => ok(" M big.js\n") });
  let seen;
  const tirion = async (args, deps) => {
    seen = deps;
    return { sessionId: "sess-2", usd: 0.001, exitCode: 0 };
  };
  await fixImpl(
    { input: workflowInput(issueItem, { tirionModel: "deepseek-v4-flash" }), previous: { decision: "FIX", instruction: "x" } },
    { ledger: recordingLedger(), run, tirion },
  );
  assert.equal(seen.model, "deepseek-v4-flash");
});
