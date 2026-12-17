import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CREW_REPO,
  DEFAULT_MINUTES_BETWEEN_FIXES,
  attachMcpConfigPath,
  baselinesPath,
  createShiftId,
  continueShift,
  ensureBaselines,
  ensureMainAnalyses,
  formatClock,
  loadBaselines,
  loadShiftState,
  mainGateStatuses,
  makeReporter,
  parseShiftArgs,
  restartEvents,
  runShift,
  runTargetBaseline,
  saveBaselines,
  selectTargets,
  sonarMcpConfig,
  unfinishedCheckpoints,
  writeMcpConfig,
} from "../src/shift.mjs";
import { REPORTER_AGENT_ID } from "../src/agents.mjs";

function tmp() {
  return mkdtempSync(join(tmpdir(), "crew-shift-"));
}

const target = {
  name: "big-js",
  repo: "NL-Hackerton/big.js",
  cloneDir: "state/targets/big-js",
  sonarProjectKey: "nightshift-crew_big-js",
  sources: "src",
  tests: "test",
  testCommand: "npm test",
  buildCommand: null,
  constraints: "ES3 only",
  allowList: ["javascript:S7767"],
  alwaysHuman: ["javascript:S6534"],
};

test("parseShiftArgs reads the flags", () => {
  assert.deepEqual(
    parseShiftArgs(["--minutes", "120", "--max-items", "3", "--targets", "big-js,crew", "--shift-id", "s1"]),
    { minutes: 120, maxItems: 3, targets: ["big-js", "crew"], shiftId: "s1" },
  );
  assert.deepEqual(parseShiftArgs([]), { minutes: undefined, maxItems: undefined, targets: undefined, shiftId: undefined });
  assert.deepEqual(parseShiftArgs(["--minutes", "abc"]), { minutes: undefined, maxItems: undefined, targets: undefined, shiftId: undefined });
});

test("createShiftId is stable for a clock", () => {
  assert.equal(createShiftId(new Date("2026-01-02T03:04:05.000Z")), "shift-20260102-030405");
});

test("formatClock renders the local HH:MM", () => {
  assert.equal(formatClock(new Date(2026, 0, 1, 7, 5)), "07:05");
  assert.equal(DEFAULT_MINUTES_BETWEEN_FIXES, 6);
});

test("continueShift resumes an existing state or starts a new one", () => {
  const dir = tmp();
  try {
    const first = continueShift({ stateDir: dir, now: () => new Date("2026-01-01T00:00:00Z") });
    assert.equal(first.resumed, false);
    assert.equal(first.shiftId, "shift-20260101-000000");
    assert.equal(first.startedAt, "2026-01-01T00:00:00.000Z");
    assert.equal(first.restarts, 0);

    const second = continueShift({ stateDir: dir, now: () => new Date("2026-01-02T00:00:00Z") });
    assert.equal(second.resumed, true);
    assert.equal(second.shiftId, first.shiftId);
    assert.equal(second.startedAt, first.startedAt);
    assert.equal(second.restarts, 1);

    const third = continueShift({ stateDir: dir, shiftId: first.shiftId, now: () => new Date("2026-01-03T00:00:00Z") });
    assert.equal(third.resumed, true);
    assert.equal(third.startedAt, first.startedAt);
    assert.equal(third.restarts, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("selectTargets filters by name and rejects unknown names", () => {
  assert.equal(selectTargets([target], undefined).length, 1);
  assert.equal(selectTargets([target], []).length, 1);
  assert.equal(selectTargets([target], ["big-js"]).length, 1);
  assert.throws(() => selectTargets([target], ["nope"]), /No configured targets match/);
});

test("sonarMcpConfig points at the hosted server and keeps the token in env", () => {
  const config = sonarMcpConfig();
  assert.equal(config.sonarqube.transport, "http");
  assert.equal(config.sonarqube.url, "https://api.sonarcloud.io/mcp");
  assert.equal(config.sonarqube.bearer_token_env_var, "SONAR_TOKEN");
  assert.deepEqual(config.sonarqube.http_headers, { SONARQUBE_READ_ONLY: "true" });
  assert.ok(!JSON.stringify(config).includes("secret-value"));
});

test("writeMcpConfig writes the file without a token", () => {
  const dir = tmp();
  try {
    const path = join(dir, "mcp.json");
    assert.equal(writeMcpConfig({ path }), path);
    const text = readFileSync(path, "utf8");
    assert.match(text, /sonarqube/);
    assert.ok(!text.includes("secret-value"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachMcpConfigPath attaches the MCP config path to the shift config", () => {
  assert.deepEqual(attachMcpConfigPath({ shift: { budgetUSD: 3 } }, "mcp.json"), {
    shift: { budgetUSD: 3, mcpConfigPath: "mcp.json" },
  });
});

test("makeReporter runs the reporter agent by id and returns its text", async () => {
  let called;
  const app = {
    async run(id, input) {
      called = { id, input };
      return { content: "narrative text" };
    },
  };
  const reporter = makeReporter(app);
  const text = await reporter({ verdict: "All clear" });
  assert.equal(called.id, REPORTER_AGENT_ID);
  assert.equal(JSON.parse(called.input).verdict, "All clear");
  assert.equal(text, "narrative text");

  const parts = makeReporter({ async run() { return { content: ["a", "b"] }; } });
  assert.equal(await parts({}), JSON.stringify(["a", "b"]));
});

test("restartEvents parses resumed log lines", () => {
  const log = [
    "00:00:00  Workflow  checkpoint: big-js:A-1 done guard -> prepare",
    "00:00:01  Workflow  resumed big-js:A-1 at step prepare (completed: guard)",
    "00:00:02  Workflow  resumed crew:C-2 at step fix (completed: triage, guard, prepare)",
    "00:00:03  Scout     scanning",
  ].join("\n");
  assert.deepEqual(restartEvents(log), [
    { itemId: "big-js:A-1", step: "prepare", completed: ["guard"] },
    { itemId: "crew:C-2", step: "fix", completed: ["triage", "guard", "prepare"] },
  ]);
  assert.deepEqual(restartEvents(""), []);
});

test("unfinishedCheckpoints reads non-finished checkpoint records only", () => {
  const dir = tmp();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.json"), JSON.stringify({ phase: "after_superstep", input: { id: "a" }, savedAt: "2026-01-01T00:00:01Z" }));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ phase: "finished", input: { id: "b" }, savedAt: "2026-01-01T00:00:02Z" }));
    writeFileSync(join(dir, "c.json.tmp"), JSON.stringify({ phase: "after_superstep", input: { id: "c" } }));
    const records = unfinishedCheckpoints(dir);
    assert.deepEqual(records.map((r) => r.input.id), ["a"]);
    assert.deepEqual(unfinishedCheckpoints(join(dir, "missing")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mainGateStatuses reads the gate and the HEAD SHA per target", async () => {
  const sonar = {
    async qualityGate({ projectKey }) {
      assert.equal(projectKey, "nightshift-crew_big-js");
      return { projectStatus: { status: "OK" } };
    },
  };
  const run = async (cmd, args) =>
    args[0] === "rev-parse" ? { code: 0, stdout: "abc123\n", stderr: "" } : { code: 0, stdout: "", stderr: "" };
  const gates = await mainGateStatuses([target], sonar, { run });
  assert.deepEqual(gates, [{ target: "big-js", status: "OK", sha: "abc123", sonarProjectKey: "nightshift-crew_big-js" }]);
});

test("baseline state round-trips through the state file", () => {
  const dir = tmp();
  try {
    assert.deepEqual(loadBaselines(dir), {});
    saveBaselines({ "shift-1": { "big-js": { pass: true, tail: "ok" } } }, dir);
    assert.deepEqual(loadBaselines(dir), { "shift-1": { "big-js": { pass: true, tail: "ok" } } });
    assert.match(baselinesPath(dir), /baselines\.json$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runTargetBaseline checks out clean main, installs and runs the tests", async () => {
  const dir = tmp();
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    const cloneDir = join(dir, "target");
    const result = await runTargetBaseline(
      { ...target, cloneDir, installCommand: "npm ci", testCommand: "npm test" },
      { run },
    );
    assert.deepEqual(result, { pass: true, tail: "" });
    assert.ok(calls.some((c) => c.cmd === "git" && c.args[0] === "checkout" && c.args[1] === "main"));
    assert.ok(calls.some((c) => c.cmd === "git" && c.args[0] === "reset"));
    assert.ok(calls.some((c) => c.cmd === "npm" && c.args[0] === "ci"));
    assert.ok(calls.some((c) => c.cmd === "npm" && c.args[0] === "test"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureBaselines runs once per shift and blocks a failing target", async () => {
  const dir = tmp();
  const ledger = { records: [], append(record) { this.records.push(record); } };
  const logger = { logs: [], log(role, event, data = {}) { this.logs.push({ role, event, data }); } };
  const run = async (cmd, args) =>
    cmd === "npm" && args[0] === "test"
      ? { code: 1, stdout: "", stderr: "ava boom" }
      : { code: 0, stdout: "", stderr: "" };
  // A missing clone directory keeps the test independent of any local checkout.
  const isolated = { ...target, cloneDir: join(dir, "clone") };
  try {
    const blocked = await ensureBaselines({
      targets: [isolated],
      ledger,
      logger,
      run,
      shiftId: "shift-1",
      stateDir: dir,
    });
    assert.deepEqual([...blocked], ["big-js"]);
    assert.equal(ledger.records.length, 1);
    assert.equal(ledger.records[0].status, "crew_error");
    assert.match(ledger.records[0].reason, /baseline tests fail: ava boom/);
    assert.ok(logger.logs.some((log) => /baseline big-js: fail/.test(log.event)));

    const second = await ensureBaselines({
      targets: [isolated],
      ledger,
      logger,
      run,
      shiftId: "shift-1",
      stateDir: dir,
    });
    assert.deepEqual([...second], ["big-js"]);
    assert.equal(ledger.records.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureMainAnalyses skips a target that already has a main analysis", async () => {
  let analysed = 0;
  const analyze = async () => { analysed += 1; };
  const sonar = { async qualityGate() { return { projectStatus: { status: "OK" } }; } };
  await ensureMainAnalyses({ targets: [target], sonar, logger: {}, analyze, run: async () => ({ code: 0, stdout: "", stderr: "" }), token: "t" });
  assert.equal(analysed, 0);
});

test("ensureMainAnalyses runs a baseline once and stops when the gate is computed", async () => {
  const calls = [];
  const statuses = ["NONE", "OK"];
  const sonar = {
    async qualityGate() { return { projectStatus: { status: statuses.shift() } }; },
    async waitForTask(id) { calls.push(`wait ${id}`); },
  };
  const logs = [];
  const logger = { log(role, event) { logs.push({ role, event }); } };
  const analyze = async () => { calls.push("analyze"); return { ceTaskId: "t1" }; };
  await ensureMainAnalyses({ targets: [target], sonar, logger, analyze, run: async () => ({ code: 0, stdout: "", stderr: "" }), token: "t" });
  assert.equal(calls.filter((c) => c === "analyze").length, 1);
  assert.equal(calls.filter((c) => c === "wait t1").length, 1);
  assert.ok(logs.some((log) => log.event === "baseline analysis for big-js"));
});

test("ensureMainAnalyses re-analyses once when the first scan still leaves the gate NONE", async () => {
  const calls = [];
  const statuses = ["NONE", "NONE", "OK"];
  const sonar = {
    async qualityGate() { return { projectStatus: { status: statuses.shift() } }; },
    async waitForTask() {},
  };
  const analyze = async () => { calls.push("analyze"); return { ceTaskId: "t1" }; };
  const logger = { log() {} };
  await ensureMainAnalyses({ targets: [target], sonar, logger, analyze, run: async () => ({ code: 0, stdout: "", stderr: "" }), token: "t" });
  assert.equal(calls.filter((c) => c === "analyze").length, 2);
});

test("runShift runs a baseline analysis for a target with no main analysis", async () => {
  const dir = tmp();
  try {
    const ledger = { currentState: () => new Map(), all: () => [], append() {} };
    const logger = { logs: [], log(role, event, data = {}) { this.logs.push({ role, event, data }); } };
    const statuses = ["NONE", "OK"];
    const sonar = {
      async qualityGate() { return { projectStatus: { status: statuses.shift() ?? "OK" } }; },
      async waitForTask() {},
    };
    const analyzed = [];
    const analyze = async () => { analyzed.push(true); return { ceTaskId: "t1" }; };
    const budget = { canSpend: () => true, addModelCall() {} };
    const app = {
      async runWorkflow() { return { status: "success" }; },
      async resumeWorkflow() { return { status: "success" }; },
    };

    await runShift({
      config: { shift: { mcpConfigPath: "mcp.json", tirionTimeoutSeconds: 60, diffCaps: {} } },
      targets: [target],
      ledger,
      logger,
      sonar,
      budget,
      app,
      workflow: {},
      reporter: async () => "narrative",
      runsDir: join(dir, "state", "runs"),
      reportDir: join(dir, "runs"),
      stateDir: join(dir, "state"),
      shiftId: "smoke-1",
      startedAt: "2026-01-01T00:00:00Z",
      minutes: null,
      maxItems: 0,
      patrolIntervalMinutes: 1,
      repo: CREW_REPO,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      analyze,
      token: "t",
      buildItemsFn: async () => [],
      publish: async () => { throw new Error("must not publish"); },
    });

    assert.equal(analyzed.length, 1);
    assert.ok(logger.logs.some((log) => log.event === "baseline analysis for big-js"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureMainAnalyses treats an unreadable gate as needing a baseline", async () => {
  const calls = [];
  let qualityGates = 0;
  const sonar = {
    async qualityGate() {
      qualityGates += 1;
      if (qualityGates === 1) throw new Error("not found");
      return { projectStatus: { status: "OK" } };
    },
    async waitForTask() {},
  };
  const analyze = async () => { calls.push("analyze"); return { ceTaskId: "t1" }; };
  const logger = { log() {} };
  await ensureMainAnalyses({ targets: [target], sonar, logger, analyze, run: async () => ({ code: 0, stdout: "", stderr: "" }), token: "t" });
  assert.equal(calls.length, 1);
});

test("runShift processes one item, patrols, then writes and publishes the report", async () => {
  const dir = tmp();
  try {
    const ledger = {
      currentState: () => new Map(),
      all: () => [],
      append() {},
    };
    const logger = { logs: [], log(role, event, data = {}) { this.logs.push({ role, event, data }); } };
    const sonar = {
      async qualityGate() { return { projectStatus: { status: "OK" } }; },
    };
    const budget = { canSpend: () => true, addModelCall() {} };
    const app = {
      async runWorkflow() { return { status: "success" }; },
      async resumeWorkflow() { return { status: "success" }; },
    };
    const item = {
      id: "big-js:A-1",
      lane: "issue",
      target: "big-js",
      issueKey: "A-1",
      rule: "javascript:S7767",
      ruleName: "",
      message: "",
      file: "big.js",
      line: 1,
      excerpt: "",
      uncoveredLines: [],
    };

    let built = 0;
    const buildItemsFn = async () => {
      built += 1;
      return built === 1 ? [item] : [];
    };
    const published = [];
    const publish = async (args) => {
      published.push(args);
      return { created: true, url: "https://x/1" };
    };
    let time = Date.parse("2026-01-01T00:00:00Z");
    const slept = [];
    // The production clock returns a Date; the deadline must still end the shift.
    const now = () => new Date(time);
    const sleep = async (ms) => {
      slept.push(ms);
      time += ms;
    };

    const facts = await runShift({
      config: { shift: { mcpConfigPath: "mcp.json", tirionTimeoutSeconds: 60, diffCaps: {} } },
      targets: [target],
      ledger,
      logger,
      sonar,
      budget,
      app,
      workflow: {},
      reporter: async () => "narrative",
      runsDir: join(dir, "state", "runs"),
      reportDir: join(dir, "runs"),
      stateDir: join(dir, "state"),
      shiftId: "shift-1",
      startedAt: "2026-01-01T00:00:00Z",
      minutes: 1,
      patrolIntervalMinutes: 1,
      repo: CREW_REPO,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      sleep,
      now,
      buildItemsFn,
      publish,
    });

    assert.equal(built, 2);
    assert.deepEqual(slept, [60000]);
    assert.equal(published.length, 1);
    assert.equal(published[0].title, "Morning report 2026-01-01 (shift-1)");
    assert.equal(facts.verdict, "All clear");
    assert.ok(logger.logs.some((log) => log.role === "Scout" && /patrol/.test(log.event)));
    assert.match(logger.logs.at(-1).event, /shift finished/);
    assert.ok(logger.logs.some((log) => /morning report written: /.test(log.event)));
    assert.ok(logger.logs.some((log) => /morning report published: https:\/\/x\/1/.test(log.event)));
    assert.ok(readFileSync(join(dir, "runs", "morning-report-2026-01-01-shift-1.md"), "utf8").includes("# Morning report"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runShift counts every started item toward maxItems, even crew errors", async () => {
  const dir = tmp();
  try {
    const ledger = { currentState: () => new Map(), all: () => [], append() {} };
    const logger = { logs: [], log(role, event, data = {}) { this.logs.push({ role, event, data }); } };
    const sonar = { async qualityGate() { return { projectStatus: { status: "OK" } }; } };
    const budget = { canSpend: () => true, addModelCall() {} };
    const started = [];
    const app = {
      async runWorkflow(workflow, input) {
        started.push(input.item.id);
        return { output: { result: { decision: "CREW_ERROR" } } };
      },
      async resumeWorkflow() { return { status: "success" }; },
    };
    const items = ["big-js:A-1", "big-js:A-2", "big-js:A-3"].map((id, index) => ({
      id,
      lane: "issue",
      target: "big-js",
      issueKey: `A-${index + 1}`,
      rule: "javascript:S7767",
      ruleName: "",
      message: "",
      file: "big.js",
      line: 1,
      excerpt: "",
      uncoveredLines: [],
    }));
    let built = 0;
    const buildItemsFn = async () => {
      built += 1;
      return built <= items.length ? [items[built - 1]] : [];
    };
    let time = Date.parse("2026-01-01T00:00:00Z");
    const now = () => time;
    const sleep = async (ms) => { time += ms; };

    await runShift({
      config: { shift: { mcpConfigPath: "mcp.json", tirionTimeoutSeconds: 60, diffCaps: {} } },
      targets: [target],
      ledger,
      logger,
      sonar,
      budget,
      app,
      workflow: {},
      reporter: async () => "narrative",
      runsDir: join(dir, "state", "runs"),
      reportDir: join(dir, "runs"),
      stateDir: join(dir, "state"),
      shiftId: "shift-1",
      startedAt: "2026-01-01T00:00:00Z",
      minutes: null,
      maxItems: 2,
      patrolIntervalMinutes: 1,
      repo: CREW_REPO,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      sleep,
      now,
      buildItemsFn,
      publish: async () => ({ created: true, url: "https://x/1" }),
    });

    assert.deepEqual(started, ["big-js:A-1", "big-js:A-2"]);
    assert.equal(built, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runShift waits between Tirion items and logs the pacing time", async () => {
  const dir = tmp();
  try {
    const ledger = { currentState: () => new Map(), all: () => [], append() {} };
    const logger = { logs: [], log(role, event, data = {}) { this.logs.push({ role, event, data }); } };
    const sonar = { async qualityGate() { return { projectStatus: { status: "OK" } }; } };
    const budget = { canSpend: () => true, addModelCall() {} };
    const items = ["big-js:A-1", "big-js:A-2"].map((id, index) => ({
      id,
      lane: "issue",
      target: "big-js",
      issueKey: `A-${index + 1}`,
      rule: "javascript:S7767",
      ruleName: "",
      message: "",
      file: "big.js",
      line: 1,
      excerpt: "",
      uncoveredLines: [],
    }));
    let built = 0;
    const buildItemsFn = async () => {
      built += 1;
      return built <= items.length ? [items[built - 1]] : [];
    };
    let time = Date.parse("2026-01-01T00:00:00Z");
    const now = () => time;
    const slept = [];
    const sleep = async (ms) => { slept.push(ms); time += ms; };
    const app = {
      async runWorkflow() { return { output: { result: { ranTirion: true } } }; },
      async resumeWorkflow() { return { status: "success" }; },
    };

    await runShift({
      config: { shift: { mcpConfigPath: "mcp.json", tirionTimeoutSeconds: 60, diffCaps: {} } },
      targets: [target],
      ledger,
      logger,
      sonar,
      budget,
      app,
      workflow: {},
      reporter: async () => "narrative",
      runsDir: join(dir, "state", "runs"),
      reportDir: join(dir, "runs"),
      stateDir: join(dir, "state"),
      shiftId: "shift-1",
      startedAt: "2026-01-01T00:00:00Z",
      minutes: null,
      maxItems: 2,
      patrolIntervalMinutes: 1,
      minMinutesBetweenFixes: 6,
      repo: CREW_REPO,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      sleep,
      now,
      buildItemsFn,
      publish: async () => ({ created: true, url: "https://x/1" }),
    });

    assert.equal(built, 2);
    assert.deepEqual(slept, [360000]);
    assert.equal(logger.logs.filter((log) => /^pacing: next fix at /.test(log.event)).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runShift does not pace an item that ends in SKIP at triage", async () => {
  const dir = tmp();
  try {
    const ledger = { currentState: () => new Map(), all: () => [], append() {} };
    const logger = { logs: [], log(role, event, data = {}) { this.logs.push({ role, event, data }); } };
    const sonar = { async qualityGate() { return { projectStatus: { status: "OK" } }; } };
    const budget = { canSpend: () => true, addModelCall() {} };
    const item = {
      id: "big-js:A-1",
      lane: "issue",
      target: "big-js",
      issueKey: "A-1",
      rule: "javascript:S7767",
      ruleName: "",
      message: "",
      file: "big.js",
      line: 1,
      excerpt: "",
      uncoveredLines: [],
    };
    let built = 0;
    const buildItemsFn = async () => {
      built += 1;
      return built === 1 ? [item] : [];
    };
    const slept = [];
    const sleep = async (ms) => { slept.push(ms); };
    const app = {
      async runWorkflow() { return { output: { result: { decision: "SKIP" } } }; },
      async resumeWorkflow() { return { status: "success" }; },
    };

    await runShift({
      config: { shift: { mcpConfigPath: "mcp.json", tirionTimeoutSeconds: 60, diffCaps: {} } },
      targets: [target],
      ledger,
      logger,
      sonar,
      budget,
      app,
      workflow: {},
      reporter: async () => "narrative",
      runsDir: join(dir, "state", "runs"),
      reportDir: join(dir, "runs"),
      stateDir: join(dir, "state"),
      shiftId: "shift-1",
      startedAt: "2026-01-01T00:00:00Z",
      maxItems: 1,
      patrolIntervalMinutes: 1,
      minMinutesBetweenFixes: 6,
      repo: CREW_REPO,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      sleep,
      buildItemsFn,
      publish: async () => ({ created: true, url: "https://x/1" }),
    });

    assert.deepEqual(slept, []);
    assert.equal(logger.logs.filter((log) => /^pacing: next fix at /.test(log.event)).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runShift counts resumed checkpoints toward maxItems and skips pacing", async () => {
  const dir = tmp();
  try {
    const runsDir = join(dir, "state", "runs");
    mkdirSync(runsDir, { recursive: true });
    const itemId = "big-js:A-1";
    writeFileSync(
      join(runsDir, "big-js-A-1.json"),
      JSON.stringify({
        itemId,
        workflowRunId: "r1",
        phase: "after_superstep",
        input: { item: { id: itemId, issueKey: "A-1", target: "big-js", lane: "issue", rule: "javascript:S7767" } },
        checkpoint: { phase: "after_superstep", completedNodeIds: ["input", "guard"], nextNodeIds: ["prepare"], state: {} },
        savedAt: "2026-01-01T00:00:00Z",
      }),
    );

    const ledger = { currentState: () => new Map(), all: () => [], append() {} };
    const logger = { logs: [], log(role, event, data = {}) { this.logs.push({ role, event, data }); } };
    const sonar = { async qualityGate() { return { projectStatus: { status: "OK" } }; } };
    const budget = { canSpend: () => true, addModelCall() {} };
    const started = [];
    const app = {
      async runWorkflow() { started.push("run"); return { status: "success" }; },
      async resumeWorkflow() { started.push("resume"); return { status: "success" }; },
    };
    let built = 0;
    const buildItemsFn = async () => { built += 1; return []; };
    const slept = [];
    const sleep = async (ms) => { slept.push(ms); };

    const facts = await runShift({
      config: { shift: { mcpConfigPath: "mcp.json", tirionTimeoutSeconds: 60, diffCaps: {} } },
      targets: [target],
      ledger,
      logger,
      sonar,
      budget,
      app,
      workflow: {},
      reporter: async () => "narrative",
      runsDir,
      reportDir: join(dir, "runs"),
      stateDir: join(dir, "state"),
      shiftId: "shift-1",
      startedAt: "2026-01-01T00:00:00Z",
      restartCount: 1,
      minutes: null,
      maxItems: 1,
      patrolIntervalMinutes: 1,
      repo: CREW_REPO,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      sleep,
      buildItemsFn,
      publish: async () => ({ created: true, url: "https://x/1" }),
    });

    assert.deepEqual(started, ["resume"]);
    assert.equal(built, 0);
    assert.deepEqual(slept, []);
    assert.equal(facts.restartCount, 1);
    const markdown = readFileSync(join(dir, "runs", `morning-report-${facts.date}-shift-1.md`), "utf8");
    assert.ok(markdown.includes("Shift restarted 1 time."));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("smoke shifts write the report under runs/dev from the shift start date and never publish", async () => {
  const dir = tmp();
  try {
    const ledger = { currentState: () => new Map(), all: () => [], append() {} };
    const logger = { logs: [], log(role, event, data = {}) { this.logs.push({ role, event, data }); } };
    const sonar = { async qualityGate() { return { projectStatus: { status: "OK" } }; } };
    const budget = { canSpend: () => true, addModelCall() {} };
    let publishCalls = 0;
    const startedAt = new Date(2026, 0, 1, 23, 0).toISOString();
    const now = () => new Date(2026, 0, 2, 1, 0);

    const facts = await runShift({
      config: { shift: { mcpConfigPath: "mcp.json", tirionTimeoutSeconds: 60, diffCaps: {} } },
      targets: [target],
      ledger,
      logger,
      sonar,
      budget,
      app: {},
      workflow: {},
      reporter: async () => "narrative",
      runsDir: join(dir, "state", "runs"),
      reportDir: join(dir, "runs"),
      stateDir: join(dir, "state"),
      shiftId: "smoke-6",
      startedAt,
      maxItems: 0,
      repo: CREW_REPO,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      publish: async () => {
        publishCalls += 1;
        return { created: true, url: "https://x/1" };
      },
      buildItemsFn: async () => [],
      now,
    });

    assert.equal(publishCalls, 0);
    assert.equal(facts.date, "2026-01-01");
    assert.ok(readFileSync(join(dir, "runs", "dev", "morning-report-2026-01-01-smoke-6.md"), "utf8").includes("# Morning report"));
    assert.ok(!existsSync(join(dir, "runs", "morning-report-2026-01-01-smoke-6.md")));
    assert.ok(logger.logs.some((log) => /not published \(smoke shift\)/.test(log.event)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadShiftState reads the state file and tolerates corruption", () => {
  const dir = tmp();
  try {
    assert.equal(loadShiftState(dir), null);
    writeFileSync(join(dir, "shift.json"), "not json");
    assert.equal(loadShiftState(dir), null);
    writeFileSync(join(dir, "shift.json"), JSON.stringify({ shiftId: "shift-1" }));
    assert.deepEqual(loadShiftState(dir), { shiftId: "shift-1" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unfinishedCheckpoints ignores corrupt checkpoint files", () => {
  const dir = tmp();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.json"), JSON.stringify({ phase: "after_superstep", input: { id: "a" }, savedAt: "2026-01-01T00:00:01Z" }));
    writeFileSync(join(dir, "bad.json"), "{not json");
    assert.deepEqual(unfinishedCheckpoints(dir).map((r) => r.input.id), ["a"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadBaselines tolerates a corrupt baseline file", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "baselines.json"), "{not json");
    assert.deepEqual(loadBaselines(dir), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureBaselines records a crew error when the baseline run throws", async () => {
  const dir = tmp();
  const ledger = { records: [], append(record) { this.records.push(record); } };
  const logger = { logs: [], log(role, event, data = {}) { this.logs.push({ role, event, data }); } };
  const run = async (cmd, args) =>
    cmd === "git" && args[0] === "checkout"
      ? { code: 1, stdout: "", stderr: "checkout boom" }
      : { code: 0, stdout: "", stderr: "" };
  try {
    const blocked = await ensureBaselines({
      targets: [{ ...target, cloneDir: join(dir, "target") }],
      ledger,
      logger,
      run,
      shiftId: "shift-1",
      stateDir: dir,
    });
    assert.deepEqual([...blocked], ["big-js"]);
    assert.equal(ledger.records.length, 1);
    assert.equal(ledger.records[0].issueKey, "baseline:big-js");
    assert.equal(ledger.records[0].status, "crew_error");
    assert.match(ledger.records[0].reason, /baseline error: checkout main failed: checkout boom/);
    assert.ok(logger.logs.some((log) => /baseline error for big-js: checkout main failed: checkout boom/.test(log.event)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mainGateStatuses falls back to an empty sha when reading HEAD fails", async () => {
  const sonar = {
    async qualityGate() { return { projectStatus: { status: "OK" } }; },
  };
  const run = async () => ({ code: 1, stdout: "", stderr: "rev-parse boom" });
  const gates = await mainGateStatuses([target], sonar, { run });
  assert.deepEqual(gates, [{ target: "big-js", status: "OK", sha: "", sonarProjectKey: "nightshift-crew_big-js" }]);
});

test("ensureMainAnalyses stops analysing when the gate read throws mid-analysis", async () => {
  const calls = [];
  let qualityGates = 0;
  const sonar = {
    async qualityGate() {
      qualityGates += 1;
      if (qualityGates === 1) return { projectStatus: { status: "NONE" } };
      throw new Error("gate gone");
    },
    async waitForTask(id) { calls.push(`wait ${id}`); },
  };
  const analyze = async () => { calls.push("analyze"); return { ceTaskId: "t1" }; };
  const logger = { log() {} };
  await ensureMainAnalyses({ targets: [target], sonar, logger, analyze, run: async () => ({ code: 0, stdout: "", stderr: "" }), token: "t" });
  assert.equal(calls.filter((c) => c === "analyze").length, 1);
  assert.equal(calls.filter((c) => c === "wait t1").length, 1);
});
