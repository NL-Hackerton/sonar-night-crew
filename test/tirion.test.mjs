import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
  DEFAULT_TIRION_MODEL,
  DEFAULT_TIRION_STORE_PATH,
  TIRION_PROFILE_ID,
  TIRION_RETRY_EXIT_CODE,
  coveragePrompt,
  issuePrompt,
  parseTirionResult,
  reworkPrompt,
  runTirion,
  tirionArgs,
  tirionEnvNames,
  tirionProfile,
  tirionSandbox,
  tirionSandboxPolicy,
} from "../src/tirion.mjs";
import { buildPath } from "../src/proc.mjs";

test("tirionArgs builds the tirion CLI argument vector", () => {
  assert.deepEqual(tirionArgs({ timeoutSec: 900, mcpConfigPath: "mcp.json", model: "deepseek-v4-pro" }), [
    "--prompt", "-",
    "--format", "result-json",
    "--timeout", "900",
    "--access", "workspace",
    "--allow-network",
    "--build-provider-profile", "deepseek",
    "--build-base-model", "deepseek-v4-pro",
    "--mcp-config", "@mcp.json",
  ]);
});

test("tirionArgs defaults the base model and rejects bad input", () => {
  const args = tirionArgs({ timeoutSec: 10, mcpConfigPath: "m.json" });
  assert.equal(args[args.indexOf("--build-base-model") + 1], DEFAULT_TIRION_MODEL);
  assert.throws(() => tirionArgs({ timeoutSec: 0, mcpConfigPath: "m.json" }), /timeoutSec/);
  assert.throws(() => tirionArgs({ timeoutSec: 10 }), /mcpConfigPath/);
  assert.throws(() => tirionArgs({ timeoutSec: 10, mcpConfigPath: "m.json", model: "" }), /model/);
});

test("tirionEnvNames includes HOME plus TIRION_HOME and SONAR_TOKEN when set", () => {
  assert.deepEqual(tirionEnvNames({}), ["HOME"]);
  assert.deepEqual(tirionEnvNames({ TIRION_HOME: "", SONAR_TOKEN: "" }), ["HOME"]);
  assert.deepEqual(tirionEnvNames({ TIRION_HOME: "/home/tirion", SONAR_TOKEN: "tok" }), [
    "HOME",
    "TIRION_HOME",
    "SONAR_TOKEN",
  ]);
});

test("tirionEnvNames passes DEEPSEEK_API_KEY so the provider can authenticate", () => {
  assert.deepEqual(tirionEnvNames({ DEEPSEEK_API_KEY: "sk-deepseek" }), ["HOME", "DEEPSEEK_API_KEY"]);
  assert.deepEqual(tirionEnvNames({ DEEPSEEK_API_KEY: "", SONAR_TOKEN: "tok" }), ["HOME", "SONAR_TOKEN"]);
});

test("tirionProfile launches the tirion command with the given timeout", () => {
  const profile = tirionProfile({ timeoutSec: 60, mcpConfigPath: "mcp.json" });
  assert.equal(profile.id, TIRION_PROFILE_ID);
  assert.equal(profile.command, "tirion");
  assert.equal(profile.timeoutMs, 60000);
  assert.equal(profile.args[0], "--prompt");
});

test("tirionSandbox is a local sandbox with no inherited environment", () => {
  const sandbox = tirionSandbox({ cwd: "/tmp/target", env: {} });
  assert.equal(sandbox.mode, "local");
  assert.throws(() => tirionSandbox({ env: {} }), /cwd/);
});

test("tirionSandboxPolicy sets the fixed PATH from toolDirs and never copies host PATH", () => {
  const policy = tirionSandboxPolicy({
    cwd: "/tmp/target",
    env: { SONAR_TOKEN: "tok" },
    toolDirs: ["/opt/homebrew/bin"],
  });
  assert.equal(policy.mode, "local");
  assert.equal(policy.inheritEnv, false);
  assert.equal(policy.env.PATH, buildPath(["/opt/homebrew/bin"]));
  assert.deepEqual(policy.secretEnv, ["HOME", "SONAR_TOKEN"]);
  assert.ok(!policy.secretEnv.includes("PATH"));
});

test("parseTirionResult parses the result JSON and prefers turn usage", () => {
  const parsed = parseTirionResult(JSON.stringify({
    outcome: { status: "ok" },
    session_id: "sess-1",
    final_text: "done",
    usage: { turn: { estimated_usd_micros: 1500 } },
  }));
  assert.deepEqual(parsed, { status: "ok", sessionId: "sess-1", finalText: "done", usd: 0.0015 });
});

test("parseTirionResult tolerates junk before the JSON", () => {
  const stdout = "some log line\nanother\n" + JSON.stringify({
    outcome: { status: "ok" },
    session_id: "sess-2",
    final_text: "done",
    usage: { turn: { estimated_usd_micros: 0 } },
  }) + "\n";
  assert.equal(parseTirionResult(stdout).sessionId, "sess-2");
});

test("parseTirionResult falls back to session usage and tolerates junk", () => {
  const parsed = parseTirionResult("junk\n" + JSON.stringify({
    outcome: { status: "done" },
    session_id: "sess-3",
    final_text: "",
    usage: { session: { estimated_usd_micros: 2500 } },
  }));
  assert.equal(parsed.usd, 0.0025);
});

test("parseTirionResult returns null for non-JSON output", () => {
  assert.equal(parseTirionResult("plain text"), null);
  assert.equal(parseTirionResult(""), null);
  assert.equal(parseTirionResult("junk { not json"), null);
  assert.equal(parseTirionResult("42"), null);
});

function fakeSupervisor({ exitCode = 0, stdout = "{}", stderr = "" } = {}) {
  let disposed = false;
  return {
    disposed: () => disposed,
    async start() {
      return { id: "omega-session-1" };
    },
    async wait() {
      return { id: "omega-session-1", result: { exitCode, stdout, stderr } };
    },
    dispose() {
      disposed = true;
    },
  };
}

const RESULT_JSON = JSON.stringify({
  outcome: { status: "ok" },
  session_id: "tirion-1",
  final_text: "patched",
  usage: { turn: { estimated_usd_micros: 1200 } },
});

test("runTirion runs one recorded session and parses the result", async () => {
  const supervisor = fakeSupervisor({ stdout: RESULT_JSON });
  const result = await runTirion(
    { cwd: "/tmp/target", task: "fix the issue", timeoutSec: 60 },
    { mcpConfigPath: "mcp.json", supervisor },
  );
  assert.deepEqual(result, {
    status: "ok",
    sessionId: "tirion-1",
    usd: 0.0012,
    finalText: "patched",
    exitCode: 0,
    retryable: false,
    stdout: RESULT_JSON,
    stderr: "",
  });
  assert.equal(supervisor.disposed(), true);
});

test("runTirion marks exit code 75 retryable", async () => {
  const result = await runTirion(
    { cwd: "/tmp/target", task: "fix it", timeoutSec: 60 },
    { mcpConfigPath: "mcp.json", supervisor: fakeSupervisor({ exitCode: TIRION_RETRY_EXIT_CODE }) },
  );
  assert.equal(result.retryable, true);
  assert.equal(result.exitCode, TIRION_RETRY_EXIT_CODE);
});

test("runTirion survives an unparseable result", async () => {
  const result = await runTirion(
    { cwd: "/tmp/target", task: "fix it", timeoutSec: 60 },
    { mcpConfigPath: "mcp.json", supervisor: fakeSupervisor({ stdout: "garbage" }) },
  );
  assert.equal(result.status, undefined);
  assert.equal(result.sessionId, undefined);
  assert.equal(result.finalText, "");
});

test("runTirion surfaces the worker's stderr for diagnostics", async () => {
  const result = await runTirion(
    { cwd: "/tmp/target", task: "fix it", timeoutSec: 60 },
    { mcpConfigPath: "mcp.json", supervisor: fakeSupervisor({ exitCode: 1, stdout: "", stderr: "missing DEEPSEEK_API_KEY\n" }) },
  );
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, "missing DEEPSEEK_API_KEY\n");
});

test("runTirion validates inputs before running anything", async () => {
  const base = { cwd: "/tmp/target", task: "fix it", timeoutSec: 60 };
  await assert.rejects(() => runTirion({ ...base, cwd: "" }, { mcpConfigPath: "m.json" }), /cwd/);
  await assert.rejects(() => runTirion({ ...base, task: "" }, { mcpConfigPath: "m.json" }), /task/);
  await assert.rejects(() => runTirion({ ...base, timeoutSec: 0 }, { mcpConfigPath: "m.json" }), /timeoutSec/);
  await assert.rejects(() => runTirion(base, {}), /mcpConfigPath/);
});

test("runTirion resolves the worker cwd to the same absolute path as the sandbox root", async () => {
  let started;
  const supervisor = {
    disposed: () => false,
    async start(input) {
      started = input;
      return { id: "omega-session-1" };
    },
    async wait() {
      return { id: "omega-session-1", result: { exitCode: 0, stdout: RESULT_JSON, stderr: "" } };
    },
    dispose() {},
  };
  await runTirion(
    { cwd: "state/targets/big-js", task: "fix it", timeoutSec: 60 },
    { mcpConfigPath: "mcp.json", supervisor },
  );
  assert.equal(started.cwd, resolve("state/targets/big-js"));
  assert.equal(started.sandbox.root, started.cwd);
});

test("runTirion defaults the session store path to the crew state file", () => {
  assert.match(DEFAULT_TIRION_STORE_PATH, /state[/\\]tirion-sessions\.json$/);
});

test("issuePrompt names the issue, rule, location, excerpt, instruction and constraints", () => {
  const prompt = issuePrompt({
    target: { name: "big-js", constraints: "ECMAScript 3 only", testCommand: "node ./test/runner.js" },
    issue: { key: "A-1", message: "remove this", file: "big.js", line: 12 },
    rule: { key: "javascript:S7767", name: "no unused" },
    excerpt: "var x = 1;",
    instruction: "drop the unused variable",
  });
  assert.match(prompt, /A-1/);
  assert.match(prompt, /javascript:S7767 \(no unused\)/);
  assert.match(prompt, /big\.js:12/);
  assert.match(prompt, /var x = 1;/);
  assert.match(prompt, /drop the unused variable/);
  assert.match(prompt, /ECMAScript 3 only/);
  assert.match(prompt, /mcp__sonarqube__show_rule/);
  assert.match(prompt, /Commit nothing/);
});

test("coveragePrompt demands tests only and lists the uncovered lines", () => {
  const prompt = coveragePrompt({
    target: { name: "big-js", testCommand: "node ./test/runner.js" },
    file: "big.js",
    uncoveredLines: [3, 7],
    constraints: "ECMAScript 3 only",
  });
  assert.match(prompt, /Add tests only \(no source edits\)/);
  assert.match(prompt, /big\.js/);
  assert.match(prompt, /Uncovered lines: 3, 7/);
  assert.match(prompt, /ECMAScript 3 only/);
  assert.match(prompt, /Do not edit source files/);
});

test("reworkPrompt carries the previous prompt and failure and stays minimal", () => {
  const prompt = reworkPrompt({
    previousPrompt: "fix the issue",
    failure: "npm test failed: AssertionError",
  });
  assert.match(prompt, /previous attempt to fix this issue failed/);
  assert.match(prompt, /fix the issue/);
  assert.match(prompt, /AssertionError/);
  assert.match(prompt, /Commit nothing/);
});
