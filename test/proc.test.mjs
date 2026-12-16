import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/proc.mjs";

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
