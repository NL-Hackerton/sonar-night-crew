import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { delimiter, dirname } from "node:path";
import { DEFAULT_TOOL_DIRS } from "../src/config.mjs";
import { buildPath, expandToolDirs, parseCommand, run, runCommandSequence, runWithToolDirs, safeEnv } from "../src/proc.mjs";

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

test("safeEnv uses a fixed PATH, a HOME, an English locale and passes extra variables through", () => {
  const env = safeEnv({ SONAR_TOKEN: "tok" });
  assert.equal(env.SONAR_TOKEN, "tok");
  assert.equal(env.HOME, homedir());
  assert.equal(env.PATH, buildPath());
  assert.equal(env.LC_ALL, "C");
  assert.equal(env.LANG, "C");
});

test("safeEnv never inherits a caller-supplied PATH or locale", () => {
  const env = safeEnv({ PATH: "/attacker-controlled", LC_ALL: "ko_KR.UTF-8", LANG: "ko_KR.UTF-8" });
  assert.equal(env.PATH, buildPath());
  assert.equal(env.HOME, homedir());
  assert.equal(env.LC_ALL, "C");
  assert.equal(env.LANG, "C");
});

test("run passes the fixed PATH, HOME and locale to the child", async () => {
  const result = await run(
    "node",
    ["-e", "console.log(JSON.stringify({ home: process.env.HOME, path: process.env.PATH, lcAll: process.env.LC_ALL, lang: process.env.LANG }))"],
  );
  assert.equal(result.code, 0);
  const seen = JSON.parse(result.stdout.trim());
  assert.equal(seen.path, buildPath());
  assert.equal(seen.home, homedir());
  assert.equal(seen.lcAll, "C");
  assert.equal(seen.lang, "C");
});

test("buildPath puts the Node directory, tool dirs, then the system dirs", () => {
  const parts = buildPath(["a", "b"]).split(delimiter);
  assert.equal(parts[0], dirname(process.execPath));
  assert.equal(parts[1], "a");
  assert.equal(parts[2], "b");
  assert.deepEqual(parts.slice(-4), ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
});

test("buildPath defaults to the configured tool directories with ~ expanded", () => {
  const parts = buildPath().split(delimiter);
  assert.deepEqual(parts.slice(1, 1 + DEFAULT_TOOL_DIRS.length), expandToolDirs(DEFAULT_TOOL_DIRS));
});

test("expandToolDirs expands a leading ~ to the home directory", () => {
  assert.deepEqual(expandToolDirs(["~", "~/bin", "/usr/bin"]), [
    homedir(),
    `${homedir()}/bin`,
    "/usr/bin",
  ]);
});

test("safeEnv builds PATH from the supplied toolDirs", () => {
  const env = safeEnv({}, ["/custom/tools"]);
  assert.equal(env.PATH, buildPath(["/custom/tools"]));
  assert.ok(env.PATH.includes("/custom/tools"));
});

test("runWithToolDirs binds toolDirs into the child PATH", async () => {
  const bound = runWithToolDirs(["/opt/homebrew/bin"]);
  const result = await bound("node", ["-e", "console.log(process.env.PATH)"]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), buildPath(["/opt/homebrew/bin"]));
});

test("run reports the command and PATH when the command cannot be spawned", async () => {
  const result = await run("node", ["-e", ""], { cwd: "/definitely-not-a-real-dir-xyz" });
  assert.equal(result.code, null);
  assert.match(result.error, /could not spawn node/);
  assert.match(result.error, /searched PATH:/);
  assert.ok(result.error.includes(buildPath()));
});

test("parseCommand splits a command into an executable and its arguments", () => {
  assert.deepEqual(parseCommand("npx ava"), [{ cmd: "npx", args: ["ava"] }]);
  assert.deepEqual(parseCommand("npx --yes c8 --reporter=lcov npx ava"), [
    { cmd: "npx", args: ["--yes", "c8", "--reporter=lcov", "npx", "ava"] },
  ]);
  assert.deepEqual(parseCommand("  node   ./test/runner.js  "), [{ cmd: "node", args: ["./test/runner.js"] }]);
});

test("parseCommand splits && into a sequence of steps", () => {
  assert.deepEqual(parseCommand("npm ci && npm test"), [
    { cmd: "npm", args: ["ci"] },
    { cmd: "npm", args: ["test"] },
  ]);
  assert.deepEqual(parseCommand("npm run build && npm test && node x.js"), [
    { cmd: "npm", args: ["run", "build"] },
    { cmd: "npm", args: ["test"] },
    { cmd: "node", args: ["x.js"] },
  ]);
});

test("parseCommand rejects an empty command", () => {
  assert.throws(() => parseCommand(""), /non-empty string/);
  assert.throws(() => parseCommand("   "), /non-empty string/);
  assert.throws(() => parseCommand(undefined), /non-empty string/);
});

test("runCommandSequence stops at the first non-zero step", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args.join(" "));
    return args[0] === "test"
      ? { code: 1, stdout: "", stderr: "boom" }
      : { code: 0, stdout: "", stderr: "" };
  };
  const result = await runCommandSequence(run, "npm ci && npm test && node x.js", { cwd: "/tmp/x" });
  assert.equal(result.code, 1);
  assert.equal(result.stderr, "boom");
  assert.deepEqual(calls, ["ci", "test"]);
});

test("runCommandSequence returns the last result when every step succeeds", async () => {
  const run = async (cmd, args) => ({ code: 0, stdout: args.join(" "), stderr: "" });
  const result = await runCommandSequence(run, "npm ci && npm test", {});
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "test");
});
