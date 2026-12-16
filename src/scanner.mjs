import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { redact } from "./log.mjs";
import { parseCommand, runCommandSequence } from "./proc.mjs";

const DEFAULT_ORGANIZATION = "nightshift-crew";
const TAIL_LINES = 30;

/** Last `count` lines of output, joined together (a run's tail). */
export function lastLines(output, count = TAIL_LINES) {
  return String(output).split("\n").slice(-count).join("\n");
}

/**
 * Build the `-D...` argument list for `npx --yes @sonar/scan@5.1.0`. The
 * token is never included here: it travels in the environment instead.
 */
export function scanArgs({
  organization,
  projectKey,
  sources,
  tests,
  exclusions,
  lcovPath,
  pullRequest,
} = {}) {
  const args = [
    `-Dsonar.organization=${organization}`,
    `-Dsonar.projectKey=${projectKey}`,
    `-Dsonar.sources=${sources}`,
    `-Dsonar.tests=${tests}`,
  ];
  if (exclusions) args.push(`-Dsonar.exclusions=${exclusions}`);
  if (lcovPath) args.push(`-Dsonar.javascript.lcov.reportPaths=${lcovPath}`);
  if (pullRequest) {
    args.push(`-Dsonar.pullrequest.key=${pullRequest.key}`);
    args.push(`-Dsonar.pullrequest.branch=${pullRequest.branch}`);
    args.push("-Dsonar.pullrequest.base=main");
  }
  args.push("-Dsonar.qualitygate.wait=true");
  args.push("-Dsonar.qualitygate.timeout=300");
  return args;
}

/** Parse the `key=value` lines of `.scannerwork/report-task.txt`. */
export function parseReportTask(text) {
  const result = {};
  for (const line of String(text).split("\n")) {
    const index = line.indexOf("=");
    if (index === -1) continue;
    const key = line.slice(0, index).trim();
    if (key !== "") result[key] = line.slice(index + 1).trim();
  }
  return result;
}

function combinedOutput(result) {
  return [result.stdout, result.stderr].filter((part) => part).join("\n");
}

function resultOf(result) {
  return {
    pass: result.code === 0,
    code: result.code,
    tail: redact(lastLines(combinedOutput(result))),
  };
}

/** Run `npx @sonar/scan` in the target and read its report-task file. */
export async function runScan(target, { pullRequest, lcovPath } = {}, deps) {
  const run = deps.run;
  const token = deps.token ?? process.env.SONAR_TOKEN;
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("SONAR_TOKEN is required");
  }

  const cloneDir = resolve(target.cloneDir);
  const effectiveLcovPath = lcovPath === undefined ? (target.lcovPath ?? "coverage/lcov.info") : lcovPath;
  const args = [
    "--yes",
    "@sonar/scan@5.1.0",
    ...scanArgs({
      organization: deps.organization ?? DEFAULT_ORGANIZATION,
      projectKey: target.sonarProjectKey,
      sources: target.sources,
      tests: target.tests,
      exclusions: target.exclusions,
      lcovPath: effectiveLcovPath,
      pullRequest,
    }),
  ];
  const result = await run("npx", args, {
    cwd: cloneDir,
    env: { SONAR_TOKEN: token },
    timeoutMs: deps.timeoutMs,
  });

  let ceTaskId;
  let dashboardUrl;
  const reportPath = resolve(cloneDir, ".scannerwork", "report-task.txt");
  if (result.code === 0 && existsSync(reportPath)) {
    const report = parseReportTask(readFileSync(reportPath, "utf8"));
    ceTaskId = report.ceTaskId;
    dashboardUrl = report.dashboardUrl;
  }

  return {
    ok: result.code === 0,
    ceTaskId,
    dashboardUrl,
    code: result.code,
    tail: redact(lastLines(combinedOutput(result))),
  };
}

/** Run the target's build command (if any) then its test command, step by step. */
export async function runTests(target, deps) {
  const run = deps.run;
  const cloneDir = resolve(target.cloneDir);
  if (target.buildCommand) {
    const build = await runCommandSequence(run, target.buildCommand, { cwd: cloneDir });
    if (build.code !== 0) return resultOf(build);
  }
  const test = await runCommandSequence(run, target.testCommand, { cwd: cloneDir });
  return resultOf(test);
}

/** Run the tests under c8 so `coverage/lcov.info` exists for the scanner. */
export async function coverage(target, deps) {
  const run = deps.run;
  const cloneDir = resolve(target.cloneDir);
  if (target.coverageCommand) {
    const result = await runCommandSequence(run, target.coverageCommand, { cwd: cloneDir });
    return resultOf(result);
  }
  const steps = parseCommand(target.testCommand);
  for (const step of steps.slice(0, -1)) {
    const result = await run(step.cmd, step.args, { cwd: cloneDir });
    if (result.code !== 0) return resultOf(result);
  }
  const testStep = steps[steps.length - 1];
  const result = await run(
    "npx",
    ["--yes", "c8", "--reporter=lcov", "--", testStep.cmd, ...testStep.args],
    { cwd: cloneDir },
  );
  return resultOf(result);
}

/**
 * Run the target's coverage command, then scan it. The coverage report path is
 * passed to the scanner only when coverage succeeded; a main-branch analysis
 * still runs without it and logs why, so a merge (or a first-time baseline) is
 * always analysed. Both the pull-request verifier and the main re-analysis build
 * their scan through the shared `runScan`, so the two modes cannot diverge.
 */
export async function analyze(target, { pullRequest } = {}, deps) {
  const cov = await coverage(target, deps);
  const lcovPath = cov.pass ? (target.lcovPath ?? "coverage/lcov.info") : null;
  if (!cov.pass && !pullRequest) {
    deps.logger?.log(deps.role ?? "Merger", `main analysis without coverage: ${cov.tail}`);
  }
  return runScan(target, { pullRequest, lcovPath }, deps);
}
