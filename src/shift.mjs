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
import { headSha } from "./git.mjs";
import { buildItems, SELF_REPAIR_TARGET } from "./lanes.mjs";
import { Ledger } from "./ledger.mjs";
import { ShiftLogger } from "./log.mjs";
import { crewModel } from "./models.mjs";
import { run as procRun, runWithToolDirs } from "./proc.mjs";
import {
  factsFromLedger,
  publishReport,
  renderHtml,
  renderMarkdown,
  reportDate,
  reportTitle,
  writeReportFiles,
} from "./report.mjs";
import { runScan } from "./scanner.mjs";
import { SonarClient } from "./sonar.mjs";
import {
  DEFAULT_RUNS_DIR,
  buildWorkflow,
  buildWorkflowInput,
  configureToolJournal,
  createApp,
  gateStatus,
  isCrewErrorResult,
  runOrResume,
} from "./workflow.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_STATE_DIR = resolve(ROOT, "state");
export const DEFAULT_MCP_CONFIG_PATH = resolve(DEFAULT_STATE_DIR, "mcp-config.json");
export const CREW_REPO = "NL-Hackerton/sonar-night-crew";
export const DEFAULT_PATROL_INTERVAL_MINUTES = 30;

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
  if (!shiftId && existing?.shiftId) {
    return { shiftId: existing.shiftId, startedAt: existing.startedAt, resumed: true };
  }
  const id = shiftId ?? createShiftId(now());
  const state = { shiftId: id, startedAt: new Date(now()).toISOString() };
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
      headers: { SONARQUBE_READ_ONLY: "true" },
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
    results.push({ target: target.name, status: gateStatus(gate) ?? "unknown", sha });
  }
  return results;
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
    shiftId,
    startedAt,
    now = () => new Date(),
    sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
    minutes,
    maxItems,
    patrolIntervalMinutes = DEFAULT_PATROL_INTERVAL_MINUTES,
    repo = CREW_REPO,
    run: runDep = procRun,
    buildItemsFn = buildItems,
    drillPauseStepId = process.env.NIGHTSHIFT_DRILL_PAUSE,
  } = deps;

  const deadline = minutes ? now() + minutes * 60000 : null;
  let processed = 0;

  for (const record of unfinishedCheckpoints(runsDir)) {
    await runOrResume(record.input, { app, workflow, logger, runsDir, drillPauseStepId });
  }

  for (;;) {
    if (deadline !== null && now() >= deadline) break;
    if (maxItems !== undefined && processed >= maxItems) break;
    if (!budget.canSpend(0)) break;

    const items = await buildItemsFn(targets, ledger, { sonar, shift: config.shift });
    if (items.length === 0) {
      const gates = await mainGateStatuses(targets, sonar, { run: runDep });
      logger.log("Scout", `patrol: nothing to do, gates ${JSON.stringify(gates)}`);
      await sleep(patrolIntervalMinutes * 60000);
      continue;
    }

    const item = items[0];
    const target = targetByName(targets, item.target);
    const input = buildWorkflowInput({ item, target, shift: config.shift });
    const result = await runOrResume(input, { app, workflow, logger, runsDir, drillPauseStepId });
    if (result && !isCrewErrorResult(result)) processed += 1;
    budget.addModelCall(2);
  }

  const endedAt = new Date(now()).toISOString();
  const mainGates = await mainGateStatuses(targets, sonar, { run: runDep });
  const date = reportDate(new Date(now()));
  const facts = factsFromLedger({
    ledger,
    mainGates,
    restarts: [],
    startedAt,
    endedAt,
    shiftId,
    date,
  });
  const narrative = await reporter(facts);
  const markdown = renderMarkdown(facts, narrative);
  const html = renderHtml(facts, narrative);
  writeReportFiles({ runsDir, date, markdown, html });
  await publish({ repo, title: reportTitle(date, shiftId), body: markdown, run: runDep });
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
  logger.log("Shift", resumed.resumed ? "shift resumed" : "shift started", { shiftId });

  const ledger = new Ledger();
  const sonar = new SonarClient({ token: process.env.SONAR_TOKEN });
  const budget = new Budget({ budgetUSD: config.shift.budgetUSD, ledger });

  configureToolJournal();

  const model = crewModel(process.env);
  const workflow = buildWorkflow();
  const app = createApp({
    model,
    deps: { run, ledger, logger, budget, sonar, scan: runScan, token: process.env.SONAR_TOKEN, toolDirs: config.toolDirs },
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
    shiftId,
    startedAt: resumed.startedAt,
    minutes: args.minutes ?? config.shift.shiftLengthMinutes,
    maxItems: args.maxItems,
    patrolIntervalMinutes: config.shift.patrolIntervalMinutes,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message ?? error);
    process.exit(1);
  });
}
