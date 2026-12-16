import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CREW_REPO,
  attachMcpConfigPath,
  createShiftId,
  continueShift,
  mainGateStatuses,
  makeReporter,
  parseShiftArgs,
  restartEvents,
  runShift,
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

test("continueShift resumes an existing state or starts a new one", () => {
  const dir = tmp();
  try {
    const first = continueShift({ stateDir: dir, now: () => new Date("2026-01-01T00:00:00Z") });
    assert.equal(first.resumed, false);
    assert.equal(first.shiftId, "shift-20260101-000000");
    assert.equal(first.startedAt, "2026-01-01T00:00:00.000Z");

    const second = continueShift({ stateDir: dir, now: () => new Date("2026-01-02T00:00:00Z") });
    assert.equal(second.resumed, true);
    assert.equal(second.shiftId, first.shiftId);
    assert.equal(second.startedAt, first.startedAt);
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
  assert.deepEqual(config.sonarqube.headers, { SONARQUBE_READ_ONLY: "true" });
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
    "00:00:00  Workflow  checkpoint saved: completed [guard], next [prepare]",
    "00:00:01  Workflow  resumed big-js:A-1 at step prepare",
    "00:00:02  Workflow  resumed crew:C-2 at step fix",
    "00:00:03  Scout     scanning",
  ].join("\n");
  assert.deepEqual(restartEvents(log), [
    { itemId: "big-js:A-1", step: "prepare" },
    { itemId: "crew:C-2", step: "fix" },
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
  assert.deepEqual(gates, [{ target: "big-js", status: "OK", sha: "abc123" }]);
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
    const now = () => time;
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
      runsDir: join(dir, "runs"),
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
    assert.ok(readFileSync(join(dir, "runs", "morning-report-2026-01-01.md"), "utf8").includes("# Morning report"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
