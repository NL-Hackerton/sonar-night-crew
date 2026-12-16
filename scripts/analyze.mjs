import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.mjs";
import { loadEnv, requireEnv } from "../src/env.mjs";
import { ensureClone, ensureInstalled } from "../src/git.mjs";
import { runWithToolDirs } from "../src/proc.mjs";
import { analyze } from "../src/scanner.mjs";
import { SonarClient } from "../src/sonar.mjs";
import { selectTargets } from "../src/shift.mjs";

/** Parse the `npm run analyze -- ...` arguments. */
export function parseAnalyzeArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { target: { type: "string" } },
  });
  return { target: values.target };
}

function measureValue(component, metric) {
  return (component?.measures ?? []).find((entry) => entry.metric === metric)?.value;
}

/**
 * Analyse one target's `main` branch: ensure a clean clone on `main`, install
 * dependencies, run coverage, scan, wait for the CE task, then read the coverage
 * measures the scan produced.
 */
export async function analyzeTarget(target, deps = {}) {
  const { run, token, sonar, logger, analyze: analyzeDep = analyze } = deps;
  await ensureClone(target, { run });
  await ensureInstalled(target, { run });
  const result = await analyzeDep(target, {}, { run, token, logger, role: "Merger" });
  if (result?.ceTaskId) await sonar.waitForTask(result.ceTaskId);
  const data = await sonar.componentMeasures(target.sonarProjectKey, "coverage,uncovered_lines");
  return {
    target: target.name,
    coverage: measureValue(data?.component, "coverage"),
    uncoveredLines: measureValue(data?.component, "uncovered_lines"),
    ceTaskId: result?.ceTaskId,
    ok: result?.ok,
  };
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  try {
    loadEnv();
    const { SONAR_TOKEN } = requireEnv(["SONAR_TOKEN"]);
    const config = loadConfig();
    const args = parseAnalyzeArgs(process.argv.slice(2));
    if (!args.target) throw new Error("--target <name> is required");
    const [target] = selectTargets(config.targets, [args.target]);
    const run = runWithToolDirs(config.toolDirs);
    const sonar = new SonarClient({ token: SONAR_TOKEN });
    const logger = { log(role, event) { console.log(`${role}  ${event}`); } };
    const result = await analyzeTarget(target, { run, token: SONAR_TOKEN, sonar, logger });
    console.log(
      `main analysis of ${result.target}: coverage ${result.coverage ?? "unknown"}%, ` +
        `uncovered lines ${result.uncoveredLines ?? "unknown"}`,
    );
  } catch (error) {
    console.error(error.message ?? error);
    process.exit(1);
  }
}
