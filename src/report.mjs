import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { sumTirionUsd } from "./budget.mjs";

/** Parse `npm run report -- --shift-id <id>` arguments. */
export function parseReportArgs(argv = []) {
  const { values } = parseArgs({
    args: argv,
    options: { "shift-id": { type: "string" } },
  });
  const shiftId = values["shift-id"];
  if (typeof shiftId !== "string" || shiftId.trim() === "") {
    throw new Error("--shift-id <id> is required");
  }
  return { shiftId };
}

/** Whole minutes between two ISO timestamps (0 when either is missing or out of order). */
export function durationMinutes(startedAt, endedAt) {
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return Math.round((end - start) / 60000);
}

/** Maximum length of a reason cell in a report table. */
export const REASON_CELL_LIMIT = 200;

/** A reason rendered as one line, cut to the cell limit (used in both report formats). */
export function oneLineReason(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, REASON_CELL_LIMIT);
}

/** A one-line reason for a Markdown table cell, with `|` escaped. */
export function reasonCell(value) {
  return oneLineReason(value).replace(/\|/g, "\\|");
}

/** The SonarQube Cloud project overview URL for a project key. */
export function sonarProjectUrl(projectKey) {
  const key = String(projectKey ?? "");
  return key === "" ? "" : `https://sonarcloud.io/project/overview?id=${key}`;
}

/**
 * The ledger records that belong to one shift. Records written with a `shiftId`
 * must match it; legacy records without one fall back to the shift's time window.
 */
export function recordsInShift(records, { shiftId, startedAt, endedAt } = {}) {
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  return (records ?? []).filter((record) => {
    const recordShift = record?.shiftId;
    if (typeof recordShift === "string" && recordShift !== "") {
      return recordShift === shiftId;
    }
    const ts = Date.parse(record?.ts);
    if (!Number.isFinite(ts)) return false;
    if (Number.isFinite(start) && ts < start) return false;
    if (Number.isFinite(end) && ts > end) return false;
    return true;
  });
}

const ZONE_ABBREVIATIONS = {
  "Asia/Seoul": "KST",
  "Asia/Tokyo": "JST",
  "Asia/Shanghai": "CST",
  "Europe/London": "GMT",
  UTC: "UTC",
  "Etc/UTC": "UTC",
};

/** The `YYYY-MM-DD` the morning report is dated with (local date, not UTC). */
export function reportDate(date = new Date(), timeZone) {
  const value = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(value.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(value);
}

function zoneLabel(value, timeZone) {
  const resolved = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (ZONE_ABBREVIATIONS[resolved]) return ZONE_ABBREVIATIONS[resolved];
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "short",
  }).formatToParts(value);
  return parts.find((part) => part.type === "timeZoneName")?.value ?? "";
}

/** A report timestamp such as `07:17 KST` in the machine's time zone. */
export function formatReportTime(iso, timeZone) {
  const value = new Date(iso);
  if (!Number.isFinite(value.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(value);
  const hour = parts.find((part) => part.type === "hour")?.value ?? "00";
  const minute = parts.find((part) => part.type === "minute")?.value ?? "00";
  return `${hour}:${minute} ${zoneLabel(value, timeZone)}`;
}

/** True for smoke-test shifts, which never publish a GitHub issue. */
export function isSmokeShift(shiftId) {
  return /^(smoke-|dev-)/.test(String(shiftId ?? ""));
}

/** Smoke-test shifts write their reports under `<runsDir>/dev/`. */
export function reportDirForShift(runsDir, shiftId) {
  if (!isSmokeShift(shiftId)) return runsDir;
  const base = resolve(runsDir);
  return basename(base) === "dev" ? base : resolve(base, "dev");
}

/** The two file paths a report writes, keyed by shift so reports never overwrite. */
export function reportPaths(runsDir, date, shiftId) {
  const suffix = shiftId ? `-${shiftId}` : "";
  return {
    md: resolve(runsDir, `morning-report-${date}${suffix}.md`),
    html: resolve(runsDir, `morning-report-${date}${suffix}.html`),
  };
}

/** The GitHub issue title for a published report. */
export function reportTitle(date, shiftId) {
  return `Morning report ${date} (${shiftId})`;
}

/** Shift timing, gates and restart events parsed from a shift's JSONL log. */
export function timelineFromJsonl(text) {
  let startedAt;
  let endedAt;
  let gates = [];
  const restarts = [];
  let restartCount = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (line.trim() === "") continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const event = typeof record.event === "string" ? record.event : "";
    if ((event === "shift started" || event.startsWith("shift resumed")) && !startedAt && typeof record.ts === "string") {
      startedAt = record.ts;
    }
    if (event.startsWith("shift resumed")) restartCount += 1;
    if (event === "shift finished" && typeof record.ts === "string") endedAt = record.ts;
    if (event === "shift gates" && Array.isArray(record.gates)) gates = record.gates;
    if (event.startsWith("resumed ")) {
      if (typeof record.itemId === "string") {
        restarts.push({
          itemId: record.itemId,
          step: (Array.isArray(record.next) ? record.next : []).join(", "),
          completed: Array.isArray(record.completed) ? record.completed : [],
        });
      } else {
        const match = /resumed (\S+) at step (.*)/.exec(event);
        if (match) restarts.push({ itemId: match[1], step: match[2] });
      }
    }
  }
  return { startedAt, endedAt, gates, restarts, restartCount };
}

/** Rebuild the report facts and files for a shift from the ledger and its log alone. */
export function rebuildReport({ ledger, logText, shiftId, now = () => new Date() } = {}) {
  const timeline = timelineFromJsonl(logText);
  const start = timeline.startedAt ?? timeline.endedAt;
  const date = start ? reportDate(new Date(start)) : reportDate(now());
  const facts = factsFromLedger({
    ledger,
    mainGates: timeline.gates,
    restarts: timeline.restarts,
    restartCount: timeline.restartCount,
    startedAt: timeline.startedAt,
    endedAt: timeline.endedAt,
    shiftId,
    date,
  });
  return { facts, date, markdown: renderMarkdown(facts), html: renderHtml(facts) };
}

/** A report fact sheet derived only from the ledger and the shift's own records. */
export function factsFromLedger({
  ledger,
  mainGates = [],
  restarts = [],
  restartCount = 0,
  startedAt,
  endedAt,
  shiftId,
  date,
} = {}) {
  const records = recordsInShift(ledger.all(), { shiftId, startedAt, endedAt });
  const stateMap = new Map();
  for (const record of records) {
    const previous = stateMap.get(record.issueKey) ?? {};
    stateMap.set(record.issueKey, { ...previous, ...record });
  }
  const state = [...stateMap.values()];
  const merged = state.filter((record) => record.status === "merged");
  const human = state.filter((record) => record.status === "human");
  const failed = state.filter((record) => record.status === "failed");
  const skipped = state.filter((record) => record.status === "skipped");
  const crewErrors = state.filter((record) => record.status === "crew_error");

  const verdict =
    human.length === 0 && failed.length === 0 && crewErrors.length === 0
      ? "All clear"
      : "Needs you";

  return {
    shiftId,
    date,
    startedAt,
    endedAt,
    verdict,
    needsYou: human.map((record) => ({
      issueKey: record.issueKey,
      target: record.target,
      rule: record.rule,
      reason: record.reason,
      prNumber: record.prNumber,
      prUrl: record.prUrl,
    })),
    merged: merged.map((record) => ({
      issueKey: record.issueKey,
      target: record.target,
      rule: record.rule,
      prNumber: record.prNumber,
      prUrl: record.prUrl,
      sessionId: record.sessionId,
      costUsd: record.usd,
    })),
    failures: failed.map((record) => ({
      issueKey: record.issueKey,
      target: record.target,
      reason: record.reason,
    })),
    crewErrors: crewErrors.map((record) => ({
      issueKey: record.issueKey,
      target: record.target,
      reason: record.reason,
      attempts: record.crewErrorAttempts,
    })),
    skips: skipped.map((record) => ({
      issueKey: record.issueKey,
      target: record.target,
      rule: record.rule,
      reason: record.reason,
    })),
    restarts,
    restartCount,
    mainGates,
    totals: {
      items: state.length,
      merged: merged.length,
      skipped: skipped.length,
      human: human.length,
      failed: failed.length,
      crewErrors: crewErrors.length,
      costUsd: sumTirionUsd(records),
      startedAt,
      endedAt,
      durationMinutes: durationMinutes(startedAt, endedAt),
    },
  };
}

function table(headers, rows) {
  const header = `| ${headers.join(" | ")} |`;
  const divider = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.join(" | ")} |`);
  return [header, divider, ...body].join("\n");
}

/** A one-page Markdown morning report from the fact sheet and the narrative. */
export function renderMarkdown(facts, narrative = "") {
  const lines = [
    `# Morning report ${facts.date ?? ""}`,
    "",
    `**Verdict:** ${facts.verdict}`,
    "",
  ];
  if (narrative) lines.push(narrative, "");

  lines.push("## Needs you");
  if (facts.needsYou.length === 0) {
    lines.push("None.");
  } else {
    lines.push(
      table(
        ["Item", "Target", "Rule", "Reason", "PR"],
        facts.needsYou.map((item) => [
          `\`${item.issueKey}\``,
          item.target ?? "",
          item.rule ?? "",
          reasonCell(item.reason),
          item.prUrl ?? "",
        ]),
      ),
    );
  }

  lines.push("", "## Merged");
  if (facts.merged.length === 0) {
    lines.push("None.");
  } else {
    lines.push(
      table(
        ["Item", "Target", "Rule", "PR", "Tirion session", "Cost (USD)"],
        facts.merged.map((item) => [
          `\`${item.issueKey}\``,
          item.target ?? "",
          item.rule ?? "",
          item.prUrl ?? "",
          item.sessionId ?? "",
          typeof item.costUsd === "number" ? item.costUsd.toFixed(6) : "",
        ]),
      ),
    );
  }

  lines.push("", "## Failures");
  if (facts.failures.length === 0) {
    lines.push("None.");
  } else {
    lines.push(
      table(
        ["Item", "Target", "Reason"],
        facts.failures.map((item) => [`\`${item.issueKey}\``, item.target ?? "", reasonCell(item.reason)]),
      ),
    );
  }

  lines.push("", "## Crew errors");
  if (!Array.isArray(facts.crewErrors) || facts.crewErrors.length === 0) {
    lines.push("None.");
  } else {
    lines.push(
      table(
        ["Item", "Target", "Reason", "Attempts"],
        facts.crewErrors.map((item) => [
          `\`${item.issueKey}\``,
          item.target ?? "",
          reasonCell(item.reason),
          item.attempts ?? "",
        ]),
      ),
    );
  }

  lines.push("", "## Skipped");
  if (facts.skips.length === 0) {
    lines.push("None.");
  } else {
    lines.push(
      table(
        ["Item", "Target", "Rule", "Reason"],
        facts.skips.map((item) => [
          `\`${item.issueKey}\``,
          item.target ?? "",
          item.rule ?? "",
          reasonCell(item.reason),
        ]),
      ),
    );
  }

  lines.push("", "## Restarts");
  if (facts.restarts.length === 0 && !facts.restartCount) {
    lines.push("None.");
  } else {
    if (facts.restartCount > 0) {
      lines.push(`Shift restarted ${facts.restartCount} time${facts.restartCount === 1 ? "" : "s"}.`);
    }
    if (facts.restarts.length > 0) {
      lines.push(
        table(
          ["Item", "Step"],
          facts.restarts.map((restart) => [restart.itemId ?? "", restart.step ?? ""]),
        ),
      );
    }
  }

  lines.push("", "## Main gates");
  lines.push(
    table(
      ["Target", "Gate", "HEAD SHA"],
      facts.mainGates.map((gate) => [gate.target ?? "", gate.status ?? "", gate.sha ?? ""]),
    ),
  );

  const totals = facts.totals;
  lines.push("", "## Totals");
  lines.push(
    table(
      ["Items", "Merged", "Skipped", "Human", "Failed", "Crew errors", "Cost (USD)", "Started", "Ended", "Duration (min)"],
      [[
        totals.items,
        totals.merged,
        totals.skipped,
        totals.human,
        totals.failed,
        totals.crewErrors,
        typeof totals.costUsd === "number" ? totals.costUsd.toFixed(6) : "0",
        formatReportTime(totals.startedAt),
        formatReportTime(totals.endedAt),
        totals.durationMinutes,
      ]],
    ),
  );

  return `${lines.join("\n")}\n`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

class RawHtml {
  constructor(value) {
    this.value = String(value ?? "");
  }
}

function rawHtml(value) {
  return new RawHtml(value);
}

function htmlTable(headers, rows) {
  const head = `<tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr>`;
  const body = rows
    .map(
      (row) =>
        `<tr>${row
          .map((cell) => `<td>${cell instanceof RawHtml ? cell.value : escapeHtml(cell)}</td>`)
          .join("")}</tr>`,
    )
    .join("");
  return `<table><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

function section(title, content) {
  return `<section><h2>${escapeHtml(title)}</h2>${content}</section>`;
}

function htmlLink(href, text) {
  const url = String(href ?? "");
  if (url === "") return escapeHtml(text ?? "");
  return rawHtml(`<a href="${escapeHtml(url)}">${escapeHtml(text ?? url)}</a>`);
}

function summaryBar(facts) {
  const totals = facts.totals ?? {};
  const items = [
    ["Merged", totals.merged],
    ["Needs you", totals.human],
    ["Skipped", totals.skipped],
    ["Failed", totals.failed],
    ["Crew errors", totals.crewErrors],
    ["Cost", typeof totals.costUsd === "number" ? `$${totals.costUsd.toFixed(6)}` : "$0"],
    ["Duration", `${totals.durationMinutes ?? 0} min`],
  ];
  return `<div class="summary">${items
    .map(
      ([label, value]) =>
        `<span class="summary-item"><span class="summary-label">${escapeHtml(label)}</span> <b>${escapeHtml(String(value ?? ""))}</b></span>`,
    )
    .join("")}</div>`;
}

/** A one-page HTML morning report with inline CSS and no external assets. */
export function renderHtml(facts, narrative = "") {
  const none = "<p>None.</p>";
  const prCell = (item) =>
    item.prUrl ? htmlLink(item.prUrl, item.prNumber != null ? `#${item.prNumber}` : item.prUrl) : "";

  const mergedRows = facts.merged.length === 0
    ? none
    : htmlTable(
        ["Item", "Target", "Rule", "PR", "Tirion session", "Cost (USD)"],
        facts.merged.map((item) => [
          item.issueKey,
          item.target,
          item.rule,
          prCell(item),
          item.sessionId,
          typeof item.costUsd === "number" ? item.costUsd.toFixed(6) : "",
        ]),
      );
  const needsYouRows = facts.needsYou.length === 0
    ? none
    : htmlTable(
        ["Item", "Target", "Rule", "Reason", "PR"],
        facts.needsYou.map((item) => [
          item.issueKey,
          item.target,
          item.rule,
          oneLineReason(item.reason),
          prCell(item),
        ]),
      );
  const failureRows = facts.failures.length === 0
    ? none
    : htmlTable(
        ["Item", "Target", "Reason"],
        facts.failures.map((item) => [item.issueKey, item.target, oneLineReason(item.reason)]),
      );
  const crewErrorRows = (facts.crewErrors ?? []).length === 0
    ? none
    : htmlTable(
        ["Item", "Target", "Reason", "Attempts"],
        facts.crewErrors.map((item) => [
          item.issueKey,
          item.target,
          oneLineReason(item.reason),
          item.attempts,
        ]),
      );
  const skipRows = facts.skips.length === 0
    ? none
    : htmlTable(
        ["Item", "Target", "Rule", "Reason"],
        facts.skips.map((item) => [item.issueKey, item.target, item.rule, oneLineReason(item.reason)]),
      );
  const restartSummary = facts.restartCount > 0
    ? `<p>Shift restarted ${facts.restartCount} time${facts.restartCount === 1 ? "" : "s"}.</p>`
    : "";
  const restartRows = facts.restarts.length === 0
    ? (restartSummary || none)
    : `${restartSummary}${htmlTable(
        ["Item", "Step"],
        facts.restarts.map((restart) => [restart.itemId, restart.step]),
      )}`;
  const gateRows = htmlTable(
    ["Target", "Gate", "HEAD SHA"],
    facts.mainGates.map((gate) => [
      htmlLink(sonarProjectUrl(gate.sonarProjectKey ?? gate.projectKey), gate.target),
      gate.status,
      gate.sha,
    ]),
  );
  const totals = facts.totals;
  const totalRows = htmlTable(
    ["Items", "Merged", "Skipped", "Human", "Failed", "Crew errors", "Cost (USD)", "Started", "Ended", "Duration (min)"],
    [[
      totals.items,
      totals.merged,
      totals.skipped,
      totals.human,
      totals.failed,
      totals.crewErrors,
      typeof totals.costUsd === "number" ? totals.costUsd.toFixed(6) : "0",
      formatReportTime(totals.startedAt),
      formatReportTime(totals.endedAt),
      totals.durationMinutes,
    ]],
  );

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Morning report ${escapeHtml(facts.date ?? "")}</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; max-width: 60rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { border-bottom: 1px solid #888; padding-bottom: 0.4rem; }
  h2 { margin-top: 2rem; }
  table { border-collapse: collapse; width: 100%; margin: 0.5rem 0 1rem; }
  th, td { border: 1px solid #888; padding: 0.35rem 0.5rem; text-align: left; font-size: 0.9rem; }
  th { background: #eee; }
  @media (prefers-color-scheme: dark) { th { background: #333; } }
  .verdict { font-size: 1.2rem; font-weight: 600; }
  .summary { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; padding: 0.5rem 0.75rem; margin: 0.75rem 0; background: #f2f2f2; border-radius: 6px; font-size: 0.9rem; }
  @media (prefers-color-scheme: dark) { .summary { background: #222; } }
  .summary-item { white-space: nowrap; }
  .summary-label { opacity: 0.75; margin-right: 0.25rem; }
  .narrative { white-space: pre-wrap; margin: 0.75rem 0; }
  p { margin: 0.25rem 0; }
</style>
</head>
<body>
<h1>Morning report ${escapeHtml(facts.date ?? "")}</h1>
<p class="verdict">Verdict: ${escapeHtml(facts.verdict)}</p>
${summaryBar(facts)}
${narrative ? `<div class="narrative">${escapeHtml(narrative)}</div>` : ""}
${section("Needs you", needsYouRows)}
${section("Merged", mergedRows)}
${section("Failures", failureRows)}
${section("Crew errors", crewErrorRows)}
${section("Skipped", skipRows)}
${section("Restarts", restartRows)}
${section("Main gates", gateRows)}
${section("Totals", totalRows)}
</body>
</html>
`;
}

/** Write the `.md` and `.html` report files; returns the two paths. */
export function writeReportFiles({ runsDir, date, shiftId, markdown, html }) {
  const paths = reportPaths(runsDir, date, shiftId);
  mkdirSync(dirname(paths.md), { recursive: true });
  writeFileSync(paths.md, markdown);
  writeFileSync(paths.html, html);
  return paths;
}

/** Find a GitHub issue with exactly this title, or null. */
export async function findIssueByTitle(repo, title, run) {
  const result = await run(
    "gh",
    ["issue", "list", "--repo", repo, "--state", "all", "--search", title, "--json", "number,title,url"],
    {},
  );
  if (result.code !== 0) {
    throw new Error(`gh issue list failed: ${(result.stderr || "").trim()}`);
  }
  let items;
  try {
    items = JSON.parse(result.stdout.trim() || "[]");
  } catch {
    items = [];
  }
  return (items ?? []).find((item) => item.title === title) ?? null;
}

/** Publish the report as a GitHub issue unless one with that title already exists. */
export async function publishReport({ repo, title, body, run }) {
  const existing = await findIssueByTitle(repo, title, run);
  if (existing) return { created: false, number: existing.number, url: existing.url };
  const result = await run(
    "gh",
    ["issue", "create", "--repo", repo, "--title", title, "--body-file", "-"],
    { input: body },
  );
  if (result.code !== 0) {
    throw new Error(`gh issue create failed: ${(result.stderr || "").trim()}`);
  }
  const url = result.stdout.trim().split("\n").pop();
  return { created: true, url };
}
