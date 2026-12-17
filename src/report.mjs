import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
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

function resolveZone(timeZone) {
  return timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function zoneLabel(value, timeZone) {
  const resolved = resolveZone(timeZone);
  if (ZONE_ABBREVIATIONS[resolved]) return ZONE_ABBREVIATIONS[resolved];
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: resolved,
    timeZoneName: "short",
  }).formatToParts(value);
  return parts.find((part) => part.type === "timeZoneName")?.value ?? "";
}

function clockParts(iso, timeZone) {
  const value = iso instanceof Date ? iso : new Date(iso);
  if (!Number.isFinite(value.getTime())) return null;
  const zone = resolveZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(value);
  const hour = parts.find((part) => part.type === "hour")?.value ?? "00";
  const minute = parts.find((part) => part.type === "minute")?.value ?? "00";
  return { hm: `${hour}:${minute}`, zone: zoneLabel(value, zone) };
}

/** A report timestamp such as `07:17 KST` in the machine's time zone. */
export function formatReportTime(iso, timeZone) {
  const parts = clockParts(iso, timeZone);
  return parts ? `${parts.hm} ${parts.zone}` : "";
}

/** A whole-minute duration as `6 h 30 min`, `2 h` or `14 min`. */
export function formatDuration(minutes) {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (hours === 0) return `${rest} min`;
  if (rest === 0) return `${hours} h`;
  return `${hours} h ${rest} min`;
}

/** The shift window as `08:26 – 14:56 KST (6 h 30 min)` in the local time zone. */
export function formatShiftWindow(startedAt, endedAt, timeZone) {
  const start = clockParts(startedAt, timeZone);
  const end = clockParts(endedAt, timeZone);
  if (!start || !end || Date.parse(endedAt) < Date.parse(startedAt)) return "";
  return `${start.hm} – ${end.hm} ${end.zone} (${formatDuration(durationMinutes(startedAt, endedAt))})`;
}

function referenceDay(referenceDate) {
  const value = referenceDate instanceof Date ? referenceDate : new Date(referenceDate ?? Date.now());
  return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
}

function localClockText(clock, timeZone, referenceDate) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(String(clock));
  if (!match) return String(clock ?? "");
  const hour = match[1].padStart(2, "0");
  const iso = `${referenceDay(referenceDate)}T${hour}:${match[2]}:${match[3] ?? "00"}Z`;
  const parts = clockParts(iso, timeZone);
  return parts ? `${parts.hm} ${parts.zone}` : String(clock);
}

/** Rewrite UTC times in narrative text into the machine's local time with its abbreviation. */
export function localizeTimes(text, timeZone, referenceDate) {
  const isoPattern = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z\b/g;
  const zuluPattern = /\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z\b/g;
  const utcPattern = /\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*[–—-]\s*\d{1,2}:\d{2}(?::\d{2})?)?\s+UTC\b/g;
  const replaceUtc = (match) => {
    const clocks = match.match(/\d{1,2}:\d{2}(?::\d{2})?/g) ?? [];
    if (clocks.length === 0) return match;
    if (clocks.length === 1) return localClockText(clocks[0], timeZone, referenceDate);
    const end = localClockText(clocks[1], timeZone, referenceDate);
    const start = localClockText(clocks[0], timeZone, referenceDate).replace(/ \S+$/, "");
    return `${start} – ${end}`;
  };
  return String(text ?? "")
    .replace(isoPattern, (match) => formatReportTime(match, timeZone) || match)
    .replace(zuluPattern, (match) => localClockText(match.slice(0, -1), timeZone, referenceDate))
    .replace(utcPattern, replaceUtc);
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
  const suffix = shiftId ? `-${assertSafeShiftId(shiftId)}` : "";
  return {
    md: pathInside(runsDir, `morning-report-${date}${suffix}.md`),
    html: pathInside(runsDir, `morning-report-${date}${suffix}.html`),
  };
}

const SAFE_SHIFT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** A shift id names files, so it may only use letters, digits, `.`, `_` and `-`. */
export function assertSafeShiftId(shiftId) {
  if (typeof shiftId !== "string" || !SAFE_SHIFT_ID.test(shiftId) || shiftId.includes("..")) {
    throw new Error(`invalid shift id: ${JSON.stringify(shiftId)} (use letters, digits, ".", "_" and "-")`);
  }
  return shiftId;
}

/** Resolve `name` inside `dir`, refusing any result that escapes `dir`. */
export function pathInside(dir, name) {
  const base = resolve(dir);
  const path = resolve(base, name);
  if (path !== base && !path.startsWith(`${base}${sep}`)) {
    throw new Error(`path escapes ${base}: ${name}`);
  }
  return path;
}

/** The GitHub issue title for a published report. */
export function reportTitle(date, shiftId) {
  return `Morning report ${date} (${shiftId})`;
}

/** Shift timing, gates and restart events parsed from a shift's JSONL log. */
export function timelineFromJsonl(text) {
  let startedAt;
  let endedAt;
  let interruptedAt;
  let gates = [];
  let finalGates = false;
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
    // A stopped shift never logs "shift finished"; its window ends at the stop.
    if (event === "shift interrupted" && typeof record.ts === "string") interruptedAt = record.ts;
    if (event === "shift gates" && Array.isArray(record.gates)) {
      gates = record.gates;
      finalGates = true;
    }
    if (!finalGates && event.startsWith(PATROL_GATES_PREFIX)) {
      const patrolGates = parsePatrolGates(event);
      if (patrolGates) gates = patrolGates;
    }
    if (event.startsWith("resumed ")) {
      if (Array.isArray(record.next) && record.next.length === 0) continue;
      if (restarts.some((restart) => restart.itemId === record.itemId)) continue;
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
  return { startedAt, endedAt: endedAt ?? interruptedAt, gates, restarts, restartCount };
}

const PATROL_GATES_PREFIX = "patrol: nothing to do, gates ";

/** The gate list a patrol event carries in its text, or null when it does not parse. */
function parsePatrolGates(event) {
  try {
    const gates = JSON.parse(event.slice(PATROL_GATES_PREFIX.length));
    return Array.isArray(gates) ? gates : null;
  } catch {
    return null;
  }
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

  // "Needs you" only when an item waits for a person; crew errors are the
  // crew's own faults and get their own verdict so the headline stays exact.
  let verdict = "All clear";
  if (human.length > 0 || failed.length > 0) verdict = "Needs you";
  else if (crewErrors.length > 0) verdict = "Crew errors to check";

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
      prGate: record.prGate ?? record.gate ?? "OK",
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

function shortSha(sha) {
  return String(sha ?? "").slice(0, 7);
}

function costText(value) {
  return typeof value === "number" ? value.toFixed(6) : "0";
}

function prMarkdown(item) {
  const url = String(item.prUrl ?? "");
  if (url === "") return "";
  const label = item.prNumber != null ? `#${item.prNumber}` : url;
  return `[${label}](${url})`;
}

function markdownLink(url, label) {
  const href = String(url ?? "");
  const text = String(label ?? href);
  return href === "" ? text : `[${text}](${href})`;
}

function markdownHeader(facts, options) {
  const lines = [`# Morning report ${facts.date ?? ""}`, "", `**Verdict:** ${facts.verdict}`, ""];
  const totals = facts.totals ?? {};
  const window = formatShiftWindow(totals.startedAt, totals.endedAt, options.timeZone);
  const shiftParts = [];
  if (facts.shiftId) shiftParts.push(`\`${facts.shiftId}\``);
  if (window) shiftParts.push(window);
  if (shiftParts.length > 0) lines.push(`**Shift:** ${shiftParts.join(" — ")}`, "");
  lines.push(
    `**Summary:** ${totals.merged ?? 0} merged · ${totals.human ?? 0} needs you · ${totals.skipped ?? 0} skipped · ${totals.failed ?? 0} failed · ${totals.crewErrors ?? 0} crew errors · $${costText(totals.costUsd)}`,
    "",
  );
  return lines;
}

function markdownNeedsYou(facts) {
  if ((facts.needsYou ?? []).length === 0) return ["None."];
  return [
    table(
      ["Item", "Target", "Rule", "Reason", "PR"],
      facts.needsYou.map((item) => [
        `\`${item.issueKey}\``,
        item.target ?? "",
        item.rule ?? "",
        reasonCell(item.reason),
        prMarkdown(item),
      ]),
    ),
  ];
}

function markdownMerged(facts) {
  if ((facts.merged ?? []).length === 0) return ["None."];
  return [
    table(
      ["Item", "Target", "Rule", "PR", "PR gate", "Tirion session", "Cost (USD)"],
      facts.merged.map((item) => [
        `\`${item.issueKey}\``,
        item.target ?? "",
        item.rule ?? "",
        prMarkdown(item),
        item.prGate ?? item.gate ?? "OK",
        item.sessionId ?? "",
        costText(item.costUsd),
      ]),
    ),
  ];
}

function markdownSkipped(facts) {
  const groups = groupSkips(facts.skips ?? []);
  if (groups.length === 0) return ["None."];
  return [
    table(
      ["Reason", "Count", "Items"],
      groups.map((group) => [
        reasonCell(group.reason),
        group.count,
        group.items.map((item) => `\`${item.issueKey}\``).join(", "),
      ]),
    ),
  ];
}

function markdownFailuresAndCrewErrors(facts) {
  const failures = facts.failures ?? [];
  const crewErrors = Array.isArray(facts.crewErrors) ? facts.crewErrors : [];
  if (failures.length === 0 && crewErrors.length === 0) return ["None."];
  const lines = ["### Failures"];
  if (failures.length === 0) {
    lines.push("None.");
  } else {
    lines.push(
      table(
        ["Item", "Target", "Reason"],
        failures.map((item) => [`\`${item.issueKey}\``, item.target ?? "", reasonCell(item.reason)]),
      ),
    );
  }
  lines.push("", "### Crew errors");
  if (crewErrors.length === 0) {
    lines.push("None.");
  } else {
    lines.push(
      table(
        ["Item", "Target", "Reason", "Attempts"],
        crewErrors.map((item) => [
          `\`${item.issueKey}\``,
          item.target ?? "",
          reasonCell(item.reason),
          item.attempts ?? "",
        ]),
      ),
    );
  }
  return lines;
}

function markdownRestarts(facts) {
  const restarts = facts.restarts ?? [];
  if (restarts.length === 0 && !facts.restartCount) return ["None."];
  const lines = [];
  if (facts.restartCount > 0) {
    lines.push(`Shift restarted ${facts.restartCount} time${facts.restartCount === 1 ? "" : "s"}.`);
  }
  if (restarts.length > 0) {
    lines.push(
      table(
        ["Item", "Step"],
        restarts.map((restart) => [restart.itemId ?? "", restart.step ?? ""]),
      ),
    );
  }
  return lines;
}

function markdownMainGates(facts) {
  const gates = facts.mainGates ?? [];
  if (gates.length === 0) return ["None."];
  return [
    table(
      ["Target", "Gate", "Commit", "SonarQube"],
      gates.map((gate) => {
        const url = sonarProjectUrl(gate.sonarProjectKey ?? gate.projectKey);
        return [markdownLink(url, gate.target ?? ""), gate.status ?? "", shortSha(gate.sha), url];
      }),
    ),
  ];
}

/** A one-page Markdown morning report from the fact sheet and the narrative. */
export function renderMarkdown(facts, narrative = "", options = {}) {
  const lines = markdownHeader(facts, options);
  const localized = narrative ? localizeTimes(narrative, options.timeZone, facts.totals?.startedAt) : "";
  if (localized) lines.push(localized, "");
  const sections = [
    ["Needs you", markdownNeedsYou(facts)],
    ["Merged", markdownMerged(facts)],
    ["Skipped and why", markdownSkipped(facts)],
    ["Failures and crew errors", markdownFailuresAndCrewErrors(facts)],
    ["Restarts", markdownRestarts(facts)],
    ["Main quality gate", markdownMainGates(facts)],
    ["Cost and time", markdownCostAndTime(facts, options)],
  ];
  for (const [title, body] of sections) {
    lines.push("", `## ${title}`, ...body);
  }
  return `${lines.join("\n")}\n`;
}

function markdownCostAndTime(facts, options) {
  const totals = facts.totals ?? {};
  const window = formatShiftWindow(totals.startedAt, totals.endedAt, options.timeZone) || "";
  return [
    table(
      ["Cost (USD)", "Shift window", "Duration"],
      [[costText(totals.costUsd), window, formatDuration(totals.durationMinutes ?? 0)]],
    ),
  ];
}

/** The banner state: red for failures or crew errors, amber for needs-you, green otherwise. */
export function verdictState(facts = {}) {
  if ((facts.failures ?? []).length > 0 || (facts.crewErrors ?? []).length > 0) return "red";
  if ((facts.needsYou ?? []).length > 0) return "amber";
  return "green";
}

/** Group skipped items by reason, largest group first. */
export function groupSkips(skips = []) {
  const groups = new Map();
  for (const item of skips ?? []) {
    const reason = String(item?.reason ?? "").replace(/\s+/g, " ").trim() || "No reason given";
    const group = groups.get(reason) ?? { reason, count: 0, items: [] };
    group.count += 1;
    group.items.push(item);
    groups.set(reason, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SAFE_HREF = /^https?:\/\//i;
const URL_STOP = new Set(["<", ">", "(", ")"]);
const URL_TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?"]);

function isSpace(char) {
  return char.trim() === "";
}

/** End index (exclusive) of a URL body starting at `from`: stops at whitespace or <>(). */
function urlEnd(text, from) {
  let end = from;
  while (end < text.length && !isSpace(text[end]) && !URL_STOP.has(text[end])) end += 1;
  return end;
}

/**
 * The inline token starting at `i`, or null. Recognises, in this order:
 * `code`, **bold**, [label](href) and bare http(s) URLs. Scanned by hand so the
 * cost stays linear in the token length (no backtracking regular expression).
 */
function inlineTokenAt(text, i) {
  const char = text[i];
  if (char === "`") {
    const close = text.indexOf("`", i + 1);
    if (close > i + 1) return { kind: "code", end: close + 1, inner: text.slice(i + 1, close) };
  }
  if (text.startsWith("**", i)) {
    const star = text.indexOf("*", i + 2);
    if (star > i + 2 && text.startsWith("**", star)) return { kind: "bold", end: star + 2, inner: text.slice(i + 2, star) };
  }
  if (char === "[") {
    const closeLabel = text.indexOf("]", i + 1);
    if (closeLabel > i + 1 && text[closeLabel + 1] === "(") {
      const hrefStart = closeLabel + 2;
      let hrefEnd = hrefStart;
      while (hrefEnd < text.length && text[hrefEnd] !== ")" && !isSpace(text[hrefEnd])) hrefEnd += 1;
      if (hrefEnd > hrefStart && text[hrefEnd] === ")") {
        return {
          kind: "link",
          end: hrefEnd + 1,
          label: text.slice(i + 1, closeLabel),
          href: text.slice(hrefStart, hrefEnd),
        };
      }
    }
  }
  for (const scheme of ["http://", "https://"]) {
    if (text.startsWith(scheme, i)) {
      const end = urlEnd(text, i + scheme.length);
      if (end > i + scheme.length) return { kind: "url", end };
    }
  }
  return null;
}

function inlineMarkdown(text, depth = 0) {
  let out = "";
  let last = 0;
  let i = 0;
  while (i < text.length) {
    const token = inlineTokenAt(text, i);
    if (token === null) {
      i += 1;
      continue;
    }
    out += escapeHtml(text.slice(last, i));
    const raw = text.slice(i, token.end);
    if (token.kind === "code") {
      out += `<code>${escapeHtml(token.inner)}</code>`;
    } else if (token.kind === "bold") {
      out += `<strong>${depth < 2 ? inlineMarkdown(token.inner, depth + 1) : escapeHtml(token.inner)}</strong>`;
    } else if (token.kind === "link") {
      out += SAFE_HREF.test(token.href)
        ? `<a href="${escapeHtml(token.href)}">${escapeHtml(token.label)}</a>`
        : escapeHtml(raw);
    } else {
      let urlLength = raw.length;
      while (urlLength > 0 && URL_TRAILING_PUNCTUATION.has(raw[urlLength - 1])) urlLength -= 1;
      const url = raw.slice(0, urlLength);
      out += `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>${escapeHtml(raw.slice(urlLength))}`;
    }
    last = token.end;
    i = token.end;
  }
  out += escapeHtml(text.slice(last));
  return out;
}

/** Render the reporter narrative as safe HTML (paragraphs, bold, code, links, bullet lists). */
export function renderNarrativeHtml(text, options = {}) {
  const source = localizeTimes(String(text ?? ""), options.timeZone, options.referenceDate);
  const blocks = [];
  let paragraph = [];
  let list = [];
  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push(`<p>${inlineMarkdown(paragraph.join(" ").trim())}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (list.length === 0) return;
    blocks.push(`<ul>${list.map((item) => `<li>${inlineMarkdown(item)}</li>`).join("")}</ul>`);
    list = [];
  };
  for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") {
      flushParagraph();
      flushList();
      continue;
    }
    if ((trimmed[0] === "-" || trimmed[0] === "*") && trimmed.length > 1 && isSpace(trimmed[1])) {
      flushParagraph();
      list.push(trimmed.slice(1).trimStart());
      continue;
    }
    flushList();
    paragraph.push(trimmed);
  }
  flushParagraph();
  flushList();
  return blocks.join("\n");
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

function htmlCode(value) {
  return rawHtml(`<code>${escapeHtml(value)}</code>`);
}

function gateBadge(status) {
  const text = String(status ?? "unknown");
  const ok = text.toUpperCase() === "OK";
  return rawHtml(`<span class="badge badge-${ok ? "ok" : "warn"}">${escapeHtml(text)}</span>`);
}

function summaryBar(facts) {
  const totals = facts.totals ?? {};
  const items = [
    ["Merged", totals.merged ?? 0],
    ["Needs you", totals.human ?? 0],
    ["Skipped", totals.skipped ?? 0],
    ["Failed", totals.failed ?? 0],
    ["Crew errors", totals.crewErrors ?? 0],
    ["Cost", `$${costText(totals.costUsd)}`],
    ["Duration", formatDuration(totals.durationMinutes ?? 0)],
  ];
  return `<div class="summary">${items
    .map(
      ([label, value]) =>
        `<div class="card"><span class="summary-label">${escapeHtml(label)}</span><b>${escapeHtml(String(value ?? ""))}</b></div>`,
    )
    .join("")}</div>`;
}

function htmlVerdict(facts) {
  const state = verdictState(facts);
  return `<div class="verdict verdict-${state}" role="status"><span>Verdict:</span> <strong>${escapeHtml(facts.verdict ?? "")}</strong></div>`;
}

function htmlHeader(facts, timeZone) {
  const totals = facts.totals ?? {};
  const window = formatShiftWindow(totals.startedAt, totals.endedAt, timeZone);
  const bits = [];
  if (facts.shiftId) bits.push(`<span class="shift-id">Shift ${escapeHtml(facts.shiftId)}</span>`);
  if (window) bits.push(`<span class="shift-window">${escapeHtml(window)}</span>`);
  const meta = bits.length > 0 ? `<div class="meta">${bits.join("<span class=\"sep\">·</span>")}</div>` : "";
  return `<header class="page-head"><h1>Morning report ${escapeHtml(facts.date ?? "")}</h1>${meta}</header>`;
}

function htmlNeedsYou(facts) {
  if ((facts.needsYou ?? []).length === 0) return "<p class=\"none\">None.</p>";
  return htmlTable(
    ["Item", "Target", "Rule", "Reason", "PR"],
    facts.needsYou.map((item) => [
      htmlCode(item.issueKey),
      item.target,
      item.rule,
      oneLineReason(item.reason),
      prCell(item),
    ]),
  );
}

function htmlMerged(facts) {
  if ((facts.merged ?? []).length === 0) return "<p class=\"none\">None.</p>";
  return htmlTable(
    ["Item", "Target", "Rule", "PR", "PR gate", "Tirion session", "Cost (USD)"],
    facts.merged.map((item) => [
      htmlCode(item.issueKey),
      item.target,
      item.rule,
      prCell(item),
      gateBadge(item.prGate ?? item.gate ?? "OK"),
      item.sessionId,
      costText(item.costUsd),
    ]),
  );
}

function htmlSkipped(facts) {
  const groups = groupSkips(facts.skips ?? []);
  if (groups.length === 0) return "<p class=\"none\">None.</p>";
  return htmlTable(
    ["Reason", "Count", "Items"],
    groups.map((group) => [
      oneLineReason(group.reason),
      `<strong>${escapeHtml(group.count)}</strong>`,
      rawHtml(group.items.map((item) => `<code>${escapeHtml(item.issueKey)}</code>`).join(" ")),
    ]),
  );
}

function htmlFailuresAndCrewErrors(facts) {
  const failures = facts.failures ?? [];
  const crewErrors = Array.isArray(facts.crewErrors) ? facts.crewErrors : [];
  if (failures.length === 0 && crewErrors.length === 0) return "<p class=\"none\">None.</p>";
  const parts = ["<h3>Failures</h3>"];
  parts.push(
    failures.length === 0
      ? "<p class=\"none\">None.</p>"
      : htmlTable(
          ["Item", "Target", "Reason"],
          failures.map((item) => [htmlCode(item.issueKey), item.target, oneLineReason(item.reason)]),
        ),
  );
  parts.push("<h3>Crew errors</h3>");
  parts.push(
    crewErrors.length === 0
      ? "<p class=\"none\">None.</p>"
      : htmlTable(
          ["Item", "Target", "Reason", "Attempts"],
          crewErrors.map((item) => [
            htmlCode(item.issueKey),
            item.target,
            oneLineReason(item.reason),
            item.attempts,
          ]),
        ),
  );
  return parts.join("");
}

function htmlRestarts(facts) {
  const restarts = facts.restarts ?? [];
  if (restarts.length === 0 && !facts.restartCount) return "<p class=\"none\">None.</p>";
  const summary = facts.restartCount > 0
    ? `<p>Shift restarted ${escapeHtml(facts.restartCount)} time${facts.restartCount === 1 ? "" : "s"}.</p>`
    : "";
  if (restarts.length === 0) return summary;
  return `${summary}${htmlTable(
    ["Item", "Step"],
    restarts.map((restart) => [restart.itemId, restart.step]),
  )}`;
}

function htmlMainGates(facts) {
  const gates = facts.mainGates ?? [];
  if (gates.length === 0) return "<p class=\"none\">None.</p>";
  return htmlTable(
    ["Target", "Gate", "Commit"],
    gates.map((gate) => [
      htmlLink(sonarProjectUrl(gate.sonarProjectKey ?? gate.projectKey), gate.target),
      gateBadge(gate.status),
      rawHtml(`<code title="${escapeHtml(gate.sha ?? "")}">${escapeHtml(shortSha(gate.sha))}</code>`),
    ]),
  );
}

function htmlCostAndTime(facts, timeZone) {
  const totals = facts.totals ?? {};
  const window = formatShiftWindow(totals.startedAt, totals.endedAt, timeZone) || "—";
  return htmlTable(
    ["Cost (USD)", "Shift window", "Duration"],
    [[`$${costText(totals.costUsd)}`, window, formatDuration(totals.durationMinutes ?? 0)]],
  );
}

const DASHBOARD_CSS = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 18px 22px; background: #0d1117; color: #e6edf3; font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; line-height: 1.4; font-size: 13px; }
  .page-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.4rem 1rem; border-bottom: 1px solid #30363d; padding-bottom: 8px; }
  h1 { margin: 0; font-size: 1.35rem; }
  .meta { display: flex; flex-wrap: wrap; gap: 0.5rem; color: #9fb0c3; font-size: 0.85rem; }
  .shift-id { color: #58a6ff; font-weight: 600; }
  .sep { opacity: 0.5; }
  .verdict { margin: 10px 0; padding: 9px 14px; border-radius: 8px; font-size: 0.95rem; border: 1px solid transparent; }
  .verdict-green { background: #12351f; border-color: #2ea043; color: #b7f5c8; }
  .verdict-amber { background: #3a2a05; border-color: #d29922; color: #ffe3a3; }
  .verdict-red { background: #3d1418; border-color: #f85149; color: #ffc1bd; }
  .summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; margin: 10px 0; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 7px 10px; }
  .summary-label { display: block; color: #8b98a5; font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.04em; }
  .card b { display: block; font-size: 1.12rem; margin-top: 2px; }
  .narrative { margin: 10px 0; padding: 9px 12px; background: #161b22; border: 1px solid #30363d; border-radius: 8px; }
  .narrative p { margin: 0.3rem 0; }
  .narrative ul { margin: 0.3rem 0; padding-left: 1.2rem; }
  section { margin: 11px 0; }
  h2 { margin: 0 0 5px; font-size: 0.95rem; color: #f0f6fc; border-bottom: 1px solid #21262d; padding-bottom: 3px; }
  h3 { margin: 6px 0 4px; font-size: 0.82rem; color: #c9d1d9; }
  table { border-collapse: collapse; width: 100%; margin: 0 0 4px; }
  th, td { border: 1px solid #30363d; padding: 4px 7px; text-align: left; vertical-align: top; font-size: 0.78rem; }
  th { background: #1c2430; color: #c9d1d9; font-weight: 600; }
  td { background: #111820; }
  a { color: #58a6ff; text-decoration: none; }
  code { background: #1f2630; padding: 1px 4px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.76rem; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 10px; font-weight: 600; font-size: 0.72rem; }
  .badge-ok { background: #12351f; color: #7ee787; border: 1px solid #2ea043; }
  .badge-warn { background: #3a2a05; color: #f2cc60; border: 1px solid #d29922; }
  .none { margin: 2px 0; color: #8b98a5; }
`;

function prCell(item) {
  return item.prUrl ? htmlLink(item.prUrl, item.prNumber != null ? `#${item.prNumber}` : item.prUrl) : "";
}

/** A one-page HTML morning report dashboard with inline CSS and no external assets. */
export function renderHtml(facts, narrative = "", options = {}) {
  const timeZone = options.timeZone;
  const narrativeHtml = narrative
    ? `<div class="narrative">${renderNarrativeHtml(narrative, { timeZone, referenceDate: facts.totals?.startedAt })}</div>`
    : "";
  const sections = [
    ["Needs you", htmlNeedsYou(facts)],
    ["Merged", htmlMerged(facts)],
    ["Skipped and why", htmlSkipped(facts)],
    ["Failures and crew errors", htmlFailuresAndCrewErrors(facts)],
    ["Restarts", htmlRestarts(facts)],
    ["Main quality gate", htmlMainGates(facts)],
    ["Cost and time", htmlCostAndTime(facts, timeZone)],
  ];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Morning report ${escapeHtml(facts.date ?? "")}</title>
<style>${DASHBOARD_CSS}</style>
</head>
<body>
${htmlHeader(facts, timeZone)}
${htmlVerdict(facts)}
${summaryBar(facts)}
${narrativeHtml}
${sections.map(([title, content]) => section(title, content)).join("\n")}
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
