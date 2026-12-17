import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { loadEnv } from "../src/env.mjs";
import { Ledger } from "../src/ledger.mjs";
import { ShiftLogger } from "../src/log.mjs";
import { runWithToolDirs } from "../src/proc.mjs";
import {
  assertSafeShiftId,
  isSmokeShift,
  pathInside,
  parseReportArgs,
  publishReport,
  rebuildReport,
  reportDirForShift,
  reportTitle,
  writeReportFiles,
} from "../src/report.mjs";
import { CREW_REPO, DEFAULT_REPORT_DIR } from "../src/shift.mjs";

/**
 * (Re)build and publish the morning report for an existing shift from the ledger
 * and the shift's JSONL log alone. All I/O is injectable so this is testable.
 */
export async function runReportCommand({
  shiftId,
  runsDir = DEFAULT_REPORT_DIR,
  ledger = new Ledger(),
  logger,
  config = loadConfig(),
  run,
  publish = publishReport,
  hasLog = existsSync,
  readLog = readFileSync,
} = {}) {
  if (typeof shiftId !== "string" || shiftId.trim() === "") {
    throw new Error("--shift-id <id> is required");
  }
  assertSafeShiftId(shiftId);

  let logPath = pathInside(runsDir, `${shiftId}.jsonl`);
  if (!hasLog(logPath) && isSmokeShift(shiftId)) {
    const devLogPath = pathInside(reportDirForShift(runsDir, shiftId), `${shiftId}.jsonl`);
    if (hasLog(devLogPath)) logPath = devLogPath;
  }
  if (!hasLog(logPath)) {
    throw new Error(`no shift log found for ${shiftId} at ${logPath}`);
  }
  const logText = readLog(logPath, "utf8");
  const rebuilt = rebuildReport({ ledger, logText, shiftId });

  const paths = writeReportFiles({
    runsDir: reportDirForShift(runsDir, shiftId),
    date: rebuilt.date,
    shiftId,
    markdown: rebuilt.markdown,
    html: rebuilt.html,
  });
  logger?.log("Shift", `morning report written: ${paths.md}`);

  if (isSmokeShift(shiftId)) {
    logger?.log("Shift", "morning report not published (smoke shift)");
    return { facts: rebuilt.facts, paths, published: null };
  }

  const runFn = run ?? runWithToolDirs(config.toolDirs);
  const published = await publish({
    repo: CREW_REPO,
    title: reportTitle(rebuilt.date, shiftId),
    body: rebuilt.markdown,
    run: runFn,
  });
  logger?.log("Shift", `morning report published: ${published.url ?? ""}`);

  return { facts: rebuilt.facts, paths, published };
}

/** The `npm run report -- --shift-id <id>` CLI entry point. */
export async function main(argv = process.argv.slice(2)) {
  loadEnv();
  const { shiftId } = parseReportArgs(argv);
  const config = loadConfig();
  return runReportCommand({ shiftId, config, logger: new ShiftLogger({ shiftId }) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message ?? error);
    process.exit(1);
  });
}
