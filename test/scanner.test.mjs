import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  scanArgs,
  parseReportTask,
  runScan,
  runTests,
  coverage,
  analyze,
} from "../src/scanner.mjs";

function tmp() {
  return mkdtempSync(join(tmpdir(), "crew-scanner-"));
}

test("scanArgs builds the -D list without a token", () => {
  const args = scanArgs({
    organization: "nightshift-crew",
    projectKey: "proj",
    sources: "big.js",
    tests: "test",
    lcovPath: "coverage/lcov.info",
  });
  assert.deepEqual(args, [
    "-Dsonar.organization=nightshift-crew",
    "-Dsonar.projectKey=proj",
    "-Dsonar.sources=big.js",
    "-Dsonar.tests=test",
    "-Dsonar.javascript.lcov.reportPaths=coverage/lcov.info",
    "-Dsonar.qualitygate.wait=true",
    "-Dsonar.qualitygate.timeout=300",
  ]);
  assert.ok(!args.some((arg) => /token|SONAR_TOKEN/i.test(arg)));
});

test("scanArgs adds pull request mode and exclusions", () => {
  const args = scanArgs({
    organization: "o",
    projectKey: "proj",
    sources: "src",
    tests: "test",
    exclusions: "dist/**,vendor/**",
    pullRequest: { key: "42", branch: "nightshift/A-1" },
  });
  assert.ok(args.includes("-Dsonar.pullrequest.key=42"));
  assert.ok(args.includes("-Dsonar.pullrequest.branch=nightshift/A-1"));
  assert.ok(args.includes("-Dsonar.pullrequest.base=main"));
  assert.ok(args.includes("-Dsonar.exclusions=dist/**,vendor/**"));
});

test("parseReportTask reads key=value lines", () => {
  const parsed = parseReportTask(
    "projectKey=proj\nceTaskId=abc123\ndashboardUrl=https://sonarcloud.io/dashboard?id=proj\n",
  );
  assert.equal(parsed.ceTaskId, "abc123");
  assert.equal(parsed.dashboardUrl, "https://sonarcloud.io/dashboard?id=proj");
});

test("runScan runs npx with the token in env and parses the report", async () => {
  const dir = tmp();
  mkdirSync(join(dir, ".scannerwork"), { recursive: true });
  writeFileSync(
    join(dir, ".scannerwork", "report-task.txt"),
    "ceTaskId=abc\ndashboardUrl=https://sonarcloud.io/dashboard?id=proj\n",
  );
  let captured;
  const run = async (cmd, args, opts) => {
    captured = { cmd, args, opts };
    return { code: 0, stdout: "scanning\n", stderr: "" };
  };
  try {
    const result = await runScan(
      { cloneDir: dir, sonarProjectKey: "proj", sources: "src", tests: "test" },
      {},
      { run, token: "tok" },
    );
    assert.equal(result.ok, true);
    assert.equal(result.code, 0);
    assert.equal(result.ceTaskId, "abc");
    assert.equal(result.dashboardUrl, "https://sonarcloud.io/dashboard?id=proj");
    assert.equal(captured.cmd, "npx");
    assert.deepEqual(captured.args.slice(0, 2), ["--yes", "@sonar/scan@5.1.0"]);
    assert.equal(captured.opts.env.SONAR_TOKEN, "tok");
    assert.equal(captured.opts.env.PATH, undefined);
    assert.ok(!captured.args.some((arg) => arg.includes("tok")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runScan requires a token", async () => {
  await assert.rejects(
    runScan({ cloneDir: tmp(), sonarProjectKey: "p", sources: "s", tests: "t" }, {}, { run: async () => okRun() }),
    /SONAR_TOKEN/,
  );
});

function okRun(stdout = "", stderr = "") {
  return { code: 0, stdout, stderr };
}

test("runScan returns failure details and redacts the tail", async () => {
  const dir = tmp();
  const run = async () => ({ code: 1, stdout: "", stderr: "sk-abc123 leaked\nboom\n" });
  try {
    const result = await runScan(
      { cloneDir: dir, sonarProjectKey: "p", sources: "s", tests: "t" },
      {},
      { run, token: "tok" },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 1);
    assert.equal(result.ceTaskId, undefined);
    assert.ok(result.tail.includes("[REDACTED]"));
    assert.ok(!result.tail.includes("sk-abc123"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runTests runs the build then the test command as parsed steps", async () => {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return okRun("ran");
  };
  const result = await runTests(
    { cloneDir: tmp(), buildCommand: "npm run build", testCommand: "node ./test/runner.js" },
    { run },
  );
  assert.deepEqual(result, { pass: true, code: 0, tail: "ran" });
  assert.deepEqual(calls.map((c) => [c.cmd, c.args]), [
    ["npm", ["run", "build"]],
    ["node", ["./test/runner.js"]],
  ]);
  assert.ok(calls.every((c) => c.opts.cwd));
});

test("runTests stops when the build fails", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    return { code: 1, stdout: "", stderr: "build error" };
  };
  const result = await runTests(
    { cloneDir: tmp(), buildCommand: "npm run build", testCommand: "npm test" },
    { run },
  );
  assert.deepEqual(result, { pass: false, code: 1, tail: "build error" });
  assert.equal(calls.length, 1);
});

test("coverage runs the tests under c8 with lcov", async () => {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return okRun("covered\n");
  };
  const result = await coverage(
    { cloneDir: tmp(), testCommand: "node ./test/runner.js" },
    { run },
  );
  assert.equal(result.pass, true);
  assert.equal(calls[0].cmd, "npx");
  assert.deepEqual(calls[0].args.slice(0, 4), ["--yes", "c8", "--reporter=lcov", "--"]);
  assert.deepEqual(calls[0].args.slice(4), ["node", "./test/runner.js"]);
});

test("coverage uses the target's explicit coverageCommand when present", async () => {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return okRun("covered\n");
  };
  const result = await coverage(
    { cloneDir: tmp(), testCommand: "npx ava", coverageCommand: "npx --yes c8 --reporter=lcov npx ava" },
    { run },
  );
  assert.equal(result.pass, true);
  assert.equal(calls[0].cmd, "npx");
  assert.deepEqual(calls[0].args, ["--yes", "c8", "--reporter=lcov", "npx", "ava"]);
});

test("analyze runs coverage then scans main with the lcov report path", async () => {
  const dir = tmp();
  mkdirSync(join(dir, ".scannerwork"), { recursive: true });
  writeFileSync(join(dir, ".scannerwork", "report-task.txt"), "ceTaskId=abc\n");
  const calls = [];
  const run = async (cmd, args) => {
    calls.push({ cmd, args });
    return okRun("ok\n");
  };
  try {
    const result = await analyze(
      { cloneDir: dir, sonarProjectKey: "proj", sources: "src", tests: "test", testCommand: "node test" },
      {},
      { run, token: "tok" },
    );
    assert.equal(result.ok, true);
    const scan = calls.find((c) => c.args.includes("@sonar/scan@5.1.0"));
    assert.ok(scan);
    assert.ok(scan.args.includes("-Dsonar.javascript.lcov.reportPaths=coverage/lcov.info"));
    assert.ok(!scan.args.includes("-Dsonar.pullrequest.key"));
    assert.ok(calls.some((c) => c.cmd === "npx" && c.args.includes("c8")));
    assert.ok(calls.findIndex((c) => c.args.includes("c8")) < calls.findIndex((c) => c.args.includes("@sonar/scan@5.1.0")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analyze scans without the lcov path and logs when main coverage fails", async () => {
  const dir = tmp();
  const logs = [];
  const scanCalls = [];
  const run = async (cmd, args) => {
    if (cmd === "npx" && args.includes("c8")) return { code: 1, stdout: "", stderr: "coverage boom" };
    if (args.includes("@sonar/scan@5.1.0")) scanCalls.push(args);
    return okRun("scan ok\n");
  };
  const logger = { log(role, event) { logs.push({ role, event }); } };
  try {
    const result = await analyze(
      { cloneDir: dir, sonarProjectKey: "proj", sources: "src", tests: "test", testCommand: "node test" },
      {},
      { run, token: "tok", logger },
    );
    assert.equal(result.ok, true);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].event, "main analysis without coverage: coverage boom");
    assert.equal(scanCalls.length, 1);
    assert.ok(!scanCalls[0].some((arg) => arg.startsWith("-Dsonar.javascript.lcov.reportPaths")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runScan omits the lcov path when the option is null", async () => {
  const dir = tmp();
  let captured;
  const run = async (cmd, args) => {
    captured = args;
    return okRun("");
  };
  try {
    await runScan(
      { cloneDir: dir, sonarProjectKey: "p", sources: "s", tests: "t" },
      { lcovPath: null },
      { run, token: "tok" },
    );
    assert.ok(!captured.some((arg) => arg.startsWith("-Dsonar.javascript.lcov.reportPaths")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
