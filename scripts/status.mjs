import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_LEDGER_PATH, Ledger } from "../src/ledger.mjs";
import { DEFAULT_STATE_DIR, loadShiftState } from "../src/shift.mjs";
import { DEFAULT_RUNS_DIR } from "../src/workflow.mjs";

/** Read the on-disk status: shift, restarts, checkpoints and ledger status. */
export function readStatus({
  stateDir = DEFAULT_STATE_DIR,
  runsDir = DEFAULT_RUNS_DIR,
  ledgerPath = DEFAULT_LEDGER_PATH,
} = {}) {
  const shift = loadShiftState(stateDir) ?? {};
  const shiftId = typeof shift.shiftId === "string" ? shift.shiftId : "";
  const startedAt = typeof shift.startedAt === "string" ? shift.startedAt : "";
  const restarts = typeof shift.restarts === "number" ? shift.restarts : 0;

  const ledger = new Ledger({ path: ledgerPath });
  const ledgerStatus = new Map();
  for (const record of ledger.all()) ledgerStatus.set(record.issueKey, record.status);

  const items = [];
  if (existsSync(runsDir)) {
    for (const file of readdirSync(runsDir).filter((name) => name.endsWith(".json")).sort()) {
      let record;
      try {
        record = JSON.parse(readFileSync(resolve(runsDir, file), "utf8"));
      } catch {
        continue;
      }
      const itemId = typeof record.itemId === "string" ? record.itemId : (record.input?.item?.id ?? file);
      const issueKey = record.input?.item?.issueKey;
      items.push({
        itemId,
        phase: typeof record.phase === "string" ? record.phase : (record.checkpoint?.phase ?? ""),
        completed: Array.isArray(record.checkpoint?.completedNodeIds) ? record.checkpoint.completedNodeIds : [],
        next: Array.isArray(record.checkpoint?.nextNodeIds) ? record.checkpoint.nextNodeIds : [],
        ledger: typeof issueKey === "string" ? (ledgerStatus.get(issueKey) ?? "") : "",
      });
    }
  }
  return { shiftId, startedAt, restarts, items };
}

/** Render the status as a compact aligned table. */
export function renderStatus(status) {
  const header = ["Item", "Phase", "Completed", "Next", "Ledger"];
  const rows = status.items.map((item) => [
    item.itemId,
    item.phase,
    item.completed.join(", "),
    item.next.join(", "),
    item.ledger,
  ]);
  const widths = header.map((title, index) =>
    Math.max(title.length, ...rows.map((row) => String(row[index]).length)),
  );
  const line = (cells) => cells.map((cell, index) => String(cell).padEnd(widths[index])).join("  ").trimEnd();
  const out = [
    `Shift: ${status.shiftId}`,
    `Started: ${status.startedAt}`,
    `Restarts: ${status.restarts}`,
    "",
    line(header),
    ...rows.map(line),
  ];
  return `${out.join("\n")}\n`;
}

/** The `npm run status` CLI entry point. */
export function main() {
  process.stdout.write(renderStatus(readStatus({})));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
