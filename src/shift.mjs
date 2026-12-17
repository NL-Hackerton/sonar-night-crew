import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { REPORTER_AGENT_ID } from "./agents.mjs";
import { Budget } from "./budget.mjs";
import { loadConfig } from "./config.mjs";
import { loadEnv, requireEnv } from "./env.mjs";
import { assertOk, cleanClone, ensureClone, ensureInstalled, headSha } from "./git.mjs";
import { buildItems, SELF_REPAIR_TARGET } from "./lanes.mjs";
import { Ledger } from "./ledger.mjs";
import { ShiftLogger } from "./log.mjs";
import { crewModel } from "./models.mjs";
import { run as procRun, runWithToolDirs } from "./proc.mjs";
import {
  factsFromLedger,
  isSmokeShift,
  publishReport,
  renderHtml,
  renderMarkdown,
  reportDate,
  reportDirForShift,
  reportTitle,
  writeReportFiles,
} from "./report.mjs";
import { analyze, runScan, runTests } from "./scanner.mjs";
import { SonarClient } from "./sonar.mjs";
import {
  DEFAULT_RUNS_DIR,
  buildWorkflow,
  buildWorkflowInput,
  checkpointSteps,
  configureToolJournal,
  createApp,
  gateStatus,
  ranTirion,
  runOrResume,
} from "./workflow.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_STATE_DIR = resolve(ROOT, "state");
export const DEFAULT_MCP_CONFIG_PATH = resolve(DEFAULT_STATE_DIR, "mcp-config.json");
export const CREW_REPO = "NL-Hackerton/sonar-night-crew";
export const DEFAULT_PATROL_INTERVAL_MINUTES = 30;
export const DEFAULT_REPORT_DIR = resolve(ROOT, "runs");
export const DEFAULT_MINUTES_BETWEEN_FIXES = 6;

/** Parse the `npm run shift -- ...` arguments. */
export function parseShiftArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      minutes: { type: "string" },
      "max-items": { type: "string" },
      targets: { type: "string" },
      "shift-id": { type: "string" },
    },
  });
  const number = (value) => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };
  return {
    minutes: number(values.minutes),
    maxItems: number(values["max-items"]),
    targets: values.targets
      ? values.targets.split(",").map((name) => name.trim()).filter(Boolean)
      : undefined,
    shiftId: values["shift-id"],
  };
}

/** A human-readable shift id derived from the clock. */
export function createShiftId(date = new Date()) {
  const iso = date.toISOString();
  return `shift-${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 19).replace(/:/g, "")}`;
}

export function shiftStatePath(stateDir = DEFAULT_STATE_DIR) {
  return resolve(stateDir, "shift.json");
}

export function loadShiftState(stateDir = DEFAULT_STATE_DIR) {
  const file = shiftStatePath(stateDir);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function saveShiftState(state, stateDir = DEFAULT_STATE_DIR) {
  const file = shiftStatePath(stateDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

/** Continue an existing shift (same id and log files) or start a new one. */
export function continueShift({ stateDir = DEFAULT_STATE_DIR, shiftId, now = () => new Date() } = {}) {
  const existing = loadShiftState(stateDir);
  const resume = existing && (shiftId == null || existing.shiftId === shiftId);
  if (resume) {
    const restarts = (typeof existing.restarts === "number" ? existing.restarts : 0) + 1;
    const state = { ...existing, restarts };
    saveShiftState(state, stateDir);
    return { shiftId: existing.shiftId, startedAt: existing.startedAt, restarts, resumed: true };
  }
  const id = shiftId ?? createShiftId(now());
  const state = { shiftId: id, startedAt: new Date(now()).toISOString(), restarts: 0 };
  saveShiftState(state, stateDir);
  return { ...state, resumed: false };
}

/** Select a subset of configured targets by name. */
export function selectTargets(targets, names) {
  if (!names || names.length === 0) return targets ?? [];
  const set = new Set(names);
  const selected = (targets ?? []).filter((target) => set.has(target.name));
  if (selected.length === 0) {
    throw new Error(`No configured targets match: ${names.join(", ")}`);
  }
  return selected;
}

/** The MCP server config for the hosted SonarQube server; the token stays in env. */
export function sonarMcpConfig() {
  return {
    sonarqube: {
      transport: "http",
      url: "https://api.sonarcloud.io/mcp",
      bearer_token_env_var: "SONAR_TOKEN",
      http_headers: { SONARQUBE_READ_ONLY: "true" },
    },
  };
}

/** Write the MCP config file (no token in the file) and return its path. */
export function writeMcpConfig({ path = DEFAULT_MCP_CONFIG_PATH } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(sonarMcpConfig(), null, 2)}\n`);
  return path;
}

/** Attach the freshly written MCP config path to the shift config the workflow uses. */
export function attachMcpConfigPath(config, mcpConfigPath) {
  return { ...config, shift: { ...config.shift, mcpConfigPath } };
}

/** The reporter agent callback: run the reporter by id and return its text. */
export function makeReporter(app) {
  return async (facts) => {
    const output = await app.run(REPORTER_AGENT_ID, JSON.stringify(facts));
    return typeof output.content === "string" ? output.content : JSON.stringify(output.content);
  };
}

/** Restart events parsed from `resumed ... at step ...` log lines. */
export function restartEvents(logText) {
  const events = [];
  for (const line of String(logText ?? "").split("\n")) {
    const detailed = /resumed (\S+) at step (.*?) \(completed: (.*)\)/.exec(line);
    if (detailed) {
      events.push({ itemId: detailed[1], step: detailed[2], completed: detailed[3].split(", ").filter(Boolean) });
      continue;
    }
    const match = /resumed (\S+) at step (.*)/.exec(line);
    if (match) events.push({ itemId: match[1], step: match[2] });
  }
  return events;
}

/** Resolve an item's target name back to its full config (including self-repair). */
export function targetByName(targets, name) {
  if (name === SELF_REPAIR_TARGET.name) return SELF_REPAIR_TARGET;
  return (targets ?? []).find((target) => target.name === name);
}

/** Unfinished checkpoints on disk, oldest file name order. */
export function unfinishedCheckpoints(runsDir = DEFAULT_RUNS_DIR) {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => {
      try {
        return JSON.parse(readFileSync(resolve(runsDir, file), "utf8"));
      } catch {
        return null;
      }
    })
    .filter((record) => record && record.phase !== "finished" && record.input)
    .sort((a, b) => a.savedAt.localeCompare(b.savedAt));
}

/** The file that stores each shift's per-target baseline (pass/fail + tail). */
export function baselinesPath(stateDir = DEFAULT_STATE_DIR) {
  return resolve(stateDir, "baselines.json");
}

/** Read the baseline state file, tolerating a missing or corrupt file. */
export function loadBaselines(stateDir = DEFAULT_STATE_DIR) {
  const file = baselinesPath(stateDir);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/** Persist the baseline state file. */
export function saveBaselines(baselines, stateDir = DEFAULT_STATE_DIR) {
  const file = baselinesPath(stateDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(baselines, null, 2)}\n`);
  return baselines;
}

/** Run one target's tests once on a clean `main` and return its pass/fail baseline. */
export async function runTargetBaseline(target, deps = {}) {
  const run = deps.run;
  await ensureClone(target, { run });
  await cleanClone(target, run);
  assertOk(await run("git", ["checkout", "main"], { cwd: resolve(target.cloneDir) }), "checkout main");
  await ensureInstalled(target, { run });
  const result = await runTests(target, { run });
  return { pass: result.pass, tail: result.tail };
}

/**
 * Ensure every target has a baseline for this shift, once per shift, and return
 * the set of target names whose baseline failed. A failing (or unrun) baseline is
 * recorded in the ledger as a crew error so the morning report shows it instead of
 * blaming each of that target's issue fixes.
 */
export async function ensureBaselines({
  targets,
  ledger,
  logger,
  run,
  shiftId,
  stateDir = DEFAULT_STATE_DIR,
} = {}) {
  const baselines = loadBaselines(stateDir);
  const blocked = new Set();
  for (const target of targets ?? []) {
    const existing = baselines[shiftId]?.[target.name];
    if (existing) {
      if (existing.pass !== true) blocked.add(target.name);
      continue;
    }
    let result;
    try {
      result = await runTargetBaseline(target, { run });
    } catch (error) {
      baselines[shiftId] ??= {};
      baselines[shiftId][target.name] = { pass: false, tail: `baseline error: ${error.message}` };
      saveBaselines(baselines, stateDir);
      blocked.add(target.name);
      ledger?.append({
        issueKey: `baseline:${target.name}`,
        target: target.name,
        status: "crew_error",
        reason: `baseline error: ${error.message}`,
      });
      logger?.log("Scout", `baseline error for ${target.name}: ${error.message}`);
      continue;
    }
    baselines[shiftId] ??= {};
    baselines[shiftId][target.name] = { pass: result.pass, tail: result.tail };
    saveBaselines(baselines, stateDir);
    logger?.log("Scout", `baseline ${target.name}: ${result.pass ? "pass" : "fail"}`);
    if (!result.pass) {
      blocked.add(target.name);
      ledger?.append({
        issueKey: `baseline:${target.name}`,
        target: target.name,
        status: "crew_error",
        reason: `baseline tests fail: ${result.tail}`,
      });
      logger?.log("Scout", `baseline tests fail for ${target.name}: ${result.tail}`);
    }
  }
  return blocked;
}

/** The main-branch gate status and HEAD SHA for each target. */
export async function mainGateStatuses(targets, sonar, deps = {}) {
  const results = [];
  for (const target of targets ?? []) {
    const gate = await sonar.qualityGate({ projectKey: target.sonarProjectKey });
    let sha = "";
    try {
      sha = await headSha(target, { run: deps.run });
    } catch {
      sha = "";
    }
    results.push({ target: target.name, status: gateStatus(gate) ?? "unknown", sha, sonarProjectKey: target.sonarProjectKey });
  }
  return results;
}

/**
 * At shift start, run a main analysis for every target whose project has no
 * analysis on `main` yet (the gate is `NONE` or no measures came back).
 * SonarQube computes the gate from the second analysis, so run it again when
 * the first one still leaves the gate `NONE`. This gives the Scout issues to
 * read on the very first shift for a target.
 */
export async function ensureMainAnalyses({ targets, sonar, logger, analyze: analyzeDep, run, token } = {}) {
  for (const target of targets ?? []) {
    let status;
    try {
      status = gateStatus(await sonar.qualityGate({ projectKey: target.sonarProjectKey }));
    } catch {
      status = "NONE";
    }
    if (status !== "NONE" && status !== undefined) continue;
    logger?.log("Scout", `baseline analysis for ${target.name}`);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await analyzeDep(target, {}, { run, token, logger, role: "Scout" });
      if (result?.ceTaskId) await sonar.waitForTask(result.ceTaskId);
      try {
        status = gateStatus(await sonar.qualityGate({ projectKey: target.sonarProjectKey }));
      } catch {
        break;
      }
      if (status !== "NONE" && status !== undefined) break;
    }
  }
}

/** The `HH:MM` clock for a pacing log line (local time). */
export function formatClock(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * The shift loop. Everything I/O-shaped is injectable so the loop is testable
 * without a real model, network, git or SonarQube.
 */
export async function runShift(deps) {
  const {
    config,
    targets,
    ledger,
    logger,
    sonar,
    budget,
    app,
    workflow,
    reporter,
    publish = publishReport,
    runsDir = DEFAULT_RUNS_DIR,
    reportDir = DEFAULT_REPORT_DIR,
    stateDir = DEFAULT_STATE_DIR,
    shiftId,
    startedAt,
    now = () => new Date(),
    sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
    minutes,
    maxItems,
    patrolIntervalMinutes = DEFAULT_PATROL_INTERVAL_MINUTES,
    minMinutesBetweenFixes = DEFAULT_MINUTES_BETWEEN_FIXES,
    repo = CREW_REPO,
    run: runDep = procRun,
    analyze: analyzeDep,
    token,
    buildItemsFn = buildItems,
    drillPauseStepId = process.env.NIGHTSHIFT_DRILL_PAUSE,
    restartCount = 0,
  } = deps;

  // `now` may return a Date or epoch milliseconds; compare as numbers.
  const clock = () => new Date(now()).getTime();
  const deadline = minutes ? clock() + minutes * 60000 : null;
  let processed = 0;
  const itemRestarts = [];

  for (const record of unfinishedCheckpoints(runsDir)) {
    const { completed, next } = checkpointSteps(record.checkpoint);
    itemRestarts.push({ itemId: record.itemId, step: next.join(", "), completed });
    await runOrResume(record.input, { app, workflow, logger, runsDir, drillPauseStepId });
    processed += 1;
  }

  const baselineBlocked = await ensureBaselines({ targets, ledger, logger, run: runDep, shiftId, stateDir });
  await ensureMainAnalyses({ targets, sonar, logger, analyze: analyzeDep, run: runDep, token });

  for (;;) {
    if (deadline !== null && clock() >= deadline) break;
    if (maxItems !== undefined && processed >= maxItems) break;
    if (!budget.canSpend(0)) break;

    const items = await buildItemsFn(targets, ledger, { sonar, shift: config.shift, baselineBlocked });
    if (items.length === 0) {
      const gates = await mainGateStatuses(targets, sonar, { run: runDep });
      logger.log("Scout", `patrol: nothing to do, gates ${JSON.stringify(gates)}`);
      await sleep(patrolIntervalMinutes * 60000);
      continue;
    }

    const item = items[0];
    processed += 1;
    const target = targetByName(targets, item.target);
    const input = buildWorkflowInput({ item, target, shift: config.shift });
    const result = await runOrResume(input, { app, workflow, logger, runsDir, drillPauseStepId });
    budget.addModelCall(3);

    const atItemLimit = maxItems !== undefined && processed >= maxItems;
    if (ranTirion(result) && !atItemLimit) {
      const waitMs = minMinutesBetweenFixes * 60000;
      const nextFixAt = new Date(new Date(now()).getTime() + waitMs);
      logger.log("Shift", `pacing: next fix at ${formatClock(nextFixAt)}`);
      await sleep(waitMs);
    }
  }

  const endedAt = new Date(now()).toISOString();
  const mainGates = await mainGateStatuses(targets, sonar, { run: runDep });
  logger.log("Scout", "shift gates", { gates: mainGates });
  const date = reportDate(new Date(startedAt ?? now()));
  const facts = factsFromLedger({
    ledger,
    mainGates,
    restarts: itemRestarts,
    restartCount,
    startedAt,
    endedAt,
    shiftId,
    date,
  });
  const narrative = await reporter(facts);
  const markdown = renderMarkdown(facts, narrative);
  const html = renderHtml(facts, narrative);
  const outputDir = reportDirForShift(reportDir, shiftId);
  const paths = writeReportFiles({ runsDir: outputDir, date, shiftId, markdown, html });
  logger.log("Shift", `morning report written: ${paths.md}`);
  if (isSmokeShift(shiftId)) {
    logger.log("Shift", "morning report not published (smoke shift)");
  } else {
    const published = await publish({ repo, title: reportTitle(date, shiftId), body: markdown, run: runDep });
    logger.log("Shift", `morning report published: ${published.url ?? ""}`);
  }
  logger.log("Shift", "shift finished", { totals: facts.totals });
  return facts;
}

/** The CLI entry point. */
export async function main(argv = process.argv.slice(2)) {
  loadEnv();
  const args = parseShiftArgs(argv);
  requireEnv(["SONAR_TOKEN", "DEEPSEEK_API_KEY"]);

  const config = attachMcpConfigPath(loadConfig(), writeMcpConfig());
  const run = runWithToolDirs(config.toolDirs);
  const targets = selectTargets(config.targets, args.targets);
  const resumed = continueShift({ shiftId: args.shiftId });
  const shiftId = resumed.shiftId;
  const logger = new ShiftLogger({ shiftId });
  if (resumed.resumed) {
    logger.log("Shift", `shift resumed (started ${formatClock(new Date(resumed.startedAt))}, restart #${resumed.restarts})`, {
      startedAt: resumed.startedAt,
      restarts: resumed.restarts,
    });
  } else {
    logger.log("Shift", "shift started", { startedAt: resumed.startedAt, restarts: resumed.restarts });
  }

  const ledger = new Ledger({ shiftId });
  const sonar = new SonarClient({ token: process.env.SONAR_TOKEN });
  const budget = new Budget({ budgetUSD: config.shift.budgetUSD, ledger });

  configureToolJournal();

  const model = crewModel(process.env);
  const workflow = buildWorkflow();
  const app = createApp({
    model,
    deps: { run, ledger, logger, budget, sonar, scan: runScan, analyze, token: process.env.SONAR_TOKEN, toolDirs: config.toolDirs },
  });

  const reporter = makeReporter(app);

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      logger.log("Shift", "shift interrupted");
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  }

  await runShift({
    config,
    targets,
    ledger,
    logger,
    sonar,
    budget,
    app,
    workflow,
    reporter,
    run,
    analyze,
    token: process.env.SONAR_TOKEN,
    shiftId,
    startedAt: resumed.startedAt,
    restartCount: resumed.restarts,
    minutes: args.minutes ?? config.shift.shiftLengthMinutes,
    maxItems: args.maxItems,
    patrolIntervalMinutes: config.shift.patrolIntervalMinutes,
    minMinutesBetweenFixes: config.shift.minMinutesBetweenFixes ?? DEFAULT_MINUTES_BETWEEN_FIXES,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message ?? error);
    process.exit(1);
  });
}
