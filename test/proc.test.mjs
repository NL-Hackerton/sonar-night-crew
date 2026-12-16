import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { FIXED_PATH, run, safeEnv } from "../src/proc.mjs";

test("run captures stdout, stderr and a non-zero exit code", async () => {
  const result = await run(
    "node",
    ["-e", "console.log('out'); console.error('err'); process.exit(3)"],
  );
  assert.equal(result.code, 3);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /out/);
  assert.match(result.stderr, /err/);
});

test("run writes stdin and pipes it back", async () => {
  const result = await run(
    "node",
    ["-e", "process.stdin.pipe(process.stdout)"],
    { input: "abc" },
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "abc");
});

test("run times out and kills the process", async () => {
  const result = await run(
    "node",
    ["-e", "setTimeout(() => {}, 5000)"],
    { timeoutMs: 100 },
  );
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
});

test("run rejects an executable outside the allow-list", async () => {
  const result = await run("definitely-not-a-real-command", []);
  assert.equal(result.code, null);
  assert.match(result.error, /command not allowed/);
});

test("run rejects model-supplied arguments that start with a dash", async () => {
  const result = await run("node", ["-x"], { modelArgs: true });
  assert.equal(result.code, null);
  assert.match(result.error, /must not start with "-"/);
});

test("run accepts model-supplied data without leading dashes", async () => {
  const result = await run("node", [], { input: "console.log('ok')", modelArgs: true });
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), "ok");
});

test("run rejects an argument that is not a plain text string", async () => {
  const result = await run("node", ["-e", "ok\u0000bad"]);
  assert.equal(result.code, null);
  assert.match(result.error, /plain text string/);
});

test("safeEnv uses a fixed PATH, a HOME and passes extra variables through", () => {
  const env = safeEnv({ SONAR_TOKEN: "tok" });
  assert.equal(env.SONAR_TOKEN, "tok");
  assert.equal(env.HOME, homedir());
  assert.equal(env.PATH, FIXED_PATH);
});

test("safeEnv never inherits a caller-supplied PATH", () => {
  const env = safeEnv({ PATH: "/attacker-controlled" });
  assert.equal(env.PATH, FIXED_PATH);
  assert.equal(env.HOME, homedir());
});

test("run passes the fixed PATH and HOME to the child", async () => {
  const result = await run(
    "node",
    ["-e", "console.log(JSON.stringify({ home: process.env.HOME, path: process.env.PATH }))"],
  );
  assert.equal(result.code, 0);
  const seen = JSON.parse(result.stdout.trim());
  assert.equal(seen.path, FIXED_PATH);
  assert.equal(seen.home, homedir());
});
