import { resolveTargetCloneDir } from "./config.mjs";
import { SonarClient } from "./sonar.mjs";

/**
 * The crew's own repository as a self-repair target. It is cloned separately
 * under `state/targets/crew` so the running process never edits the checkout it
 * is running from.
 */
export const SELF_REPAIR_TARGET = Object.freeze({
  name: "crew",
  repo: "NL-Hackerton/sonar-night-crew",
  cloneDir: resolveTargetCloneDir("state/targets/crew"),
  sonarProjectKey: "nightshift-crew_sonar-night-crew",
  sources: "src,scripts",
  tests: "test",
  testCommand: "npm ci && npm test",
  buildCommand: null,
  coverageLane: true,
  constraints: "Node.js 22, ES modules, no TypeScript build step",
  allowList: [
    "javascript:S7767",
    "javascript:S7773",
    "javascript:S2703",
    "javascript:S2310",
    "javascript:S8786",
  ],
  alwaysHuman: ["javascript:S6534"],
  humanWhen: [
    {
      rule: "javascript:S7773",
      messageIncludes: ["isNaN", "isFinite"],
      reason: "Number.isNaN/isFinite do not coerce their argument; this can change behaviour for non-number input",
    },
  ],
});

const TERMINAL_STATUSES = new Set(["merged", "skipped", "human", "failed"]);

export const MAX_CREW_ERROR_ATTEMPTS = 2;
export const DEFAULT_COVERAGE_ITEMS_PER_TARGET = 3;
export const MAX_COVERAGE_LINES_PER_ITEM = 30;

/** True when a ledger status means the item never needs to be processed again. */
export function isTerminal(status) {
  return TERMINAL_STATUSES.has(status);
}

/** One issue lane item from a SonarQube issue on a target's `main`. */
export function issueItem(target, issue) {
  return {
    id: `${target.name}:${issue.key}`,
    lane: "issue",
    target: target.name,
    issueKey: issue.key,
    rule: issue.rule ?? "",
    ruleName: issue.ruleName ?? "",
    message: issue.message ?? "",
    file: issue.component ?? issue.file ?? "",
    line: issue.line ?? issue.textRange?.startLine ?? null,
    excerpt: issue.excerpt ?? "",
    severity: issue.severity,
    type: issue.type,
  };
}

/** A stable issue key for one coverage chunk of a file. */
export function coverageIssueKey(file, uncoveredLines) {
  const lines = uncoveredLines ?? [];
  if (lines.length === 0) return `coverage:${file}`;
  return `coverage:${file}:${lines[0]}-${lines[lines.length - 1]}`;
}

/** One coverage lane item: add tests for a chunk of uncovered lines in one file. */
export function coverageItem(target, file, uncoveredLines) {
  const lines = uncoveredLines ?? [];
  const issueKey = coverageIssueKey(file, lines);
  return {
    id: `${target.name}:${issueKey}`,
    lane: "coverage",
    target: target.name,
    issueKey,
    rule: "coverage",
    ruleName: "Coverage",
    message: `add tests for uncovered lines of ${file}`,
    file,
    line: lines.length > 0 ? lines[0] : null,
    excerpt: "",
    uncoveredLines: lines,
  };
}

/** Split ascending uncovered line numbers into chunks of at most `maxLines`. */
export function splitUncoveredLines(lines, maxLines = MAX_COVERAGE_LINES_PER_ITEM) {
  const sorted = [...new Set(lines ?? [])]
    .filter((line) => Number.isInteger(line) && line > 0)
    .sort((a, b) => a - b);
  const chunks = [];
  for (let index = 0; index < sorted.length; index += maxLines) {
    chunks.push(sorted.slice(index, index + maxLines));
  }
  return chunks;
}

/** Line numbers already covered by a merged coverage item for one target file. */
export function mergedCoverageLines(ledger, targetName, file) {
  const lines = new Set();
  for (const record of ledger?.byStatus?.("merged") ?? []) {
    if (record.target !== targetName || record.file !== file || record.lane !== "coverage") continue;
    for (const line of record.uncoveredLines ?? []) lines.add(line);
  }
  return lines;
}

/** The string value of a component tree measure, or undefined. */
export function measureValue(component, metric) {
  return (component?.measures ?? []).find((measure) => measure.metric === metric)?.value;
}

/** Pick the file component with the highest `uncovered_lines` value. */
export function mostUncoveredComponent(components) {
  let best = null;
  for (const component of components ?? []) {
    const raw = measureValue(component, "uncovered_lines");
    const uncovered = Number(raw);
    if (!Number.isFinite(uncovered) || uncovered <= 0) continue;
    if (best === null || uncovered > best.uncovered) {
      best = { key: component.key, path: component.path, uncovered };
    }
  }
  return best;
}

/** Line numbers with `lineHits === 0` from `api/sources/lines`. */
export function uncoveredLinesFromSources(sources) {
  return (sources ?? [])
    .filter((source) => source.lineHits === 0)
    .map((source) => source.line);
}

/** Drop items whose ledger state is already terminal. */
export function filterNewItems(items, state, { maxCrewErrorAttempts = MAX_CREW_ERROR_ATTEMPTS } = {}) {
  return (items ?? []).filter((item) => {
    const record = state.get(item.issueKey);
    if (!record) return true;
    if (isTerminal(record.status)) return false;
    if (record.status === "crew_error" && (record.crewErrorAttempts ?? 0) >= maxCrewErrorAttempts) {
      return false;
    }
    return true;
  });
}

function client(deps) {
  if (deps.sonar) return deps.sonar;
  return new SonarClient({ token: deps.token, organization: deps.organization });
}

/** Issue lane: every open issue on each target's `main`. */
export async function issueLane(targets, deps = {}) {
  const sonar = client(deps);
  const items = [];
  for (const target of targets ?? []) {
    const issues = await sonar.searchIssues({ projectKey: target.sonarProjectKey });
    for (const issue of issues) items.push(issueItem(target, issue));
  }
  return items;
}

/** Self-repair lane: the same for the crew's own SonarQube project. */
export async function selfRepairLane(deps = {}) {
  const sonar = client(deps);
  const issues = await sonar.searchIssues({
    projectKey: SELF_REPAIR_TARGET.sonarProjectKey,
  });
  return issues.map((issue) => issueItem(SELF_REPAIR_TARGET, issue));
}

/** Coverage lane: up to `coverageItemsPerTarget` chunked items per target with `coverageLane: true`. */
export async function coverageLane(targets, deps = {}) {
  const sonar = client(deps);
  const shift = deps.shift ?? {};
  const perTarget = shift.coverageItemsPerTarget ?? DEFAULT_COVERAGE_ITEMS_PER_TARGET;
  const items = [];
  for (const target of targets ?? []) {
    if (target.coverageLane !== true) continue;
    const data = await sonar.componentTree({
      component: target.sonarProjectKey,
      metricKeys: "uncovered_lines,coverage",
    });
    const file = mostUncoveredComponent(data?.components);
    if (!file) continue;
    const sources = await sonar.sourceLines(file.key);
    const merged = mergedCoverageLines(deps.ledger, target.name, file.path);
    const uncovered = uncoveredLinesFromSources(sources).filter((line) => !merged.has(line));
    const chunks = splitUncoveredLines(uncovered, MAX_COVERAGE_LINES_PER_ITEM);
    for (const chunk of chunks.slice(0, perTarget)) {
      items.push(coverageItem(target, file.path, chunk));
    }
  }
  return items;
}

/**
 * All work items for a shift, in order: issue lane, then self-repair, then
 * coverage, with terminal ledger items filtered out.
 */
export async function buildItems(targets, ledger, deps = {}) {
  const state = ledger.currentState();
  const blocked = new Set(deps.baselineBlocked ?? []);
  const ordered = [
    ...(await issueLane(targets, deps)).filter((item) => !blocked.has(item.target)),
    ...(await selfRepairLane(deps)),
    ...(await coverageLane(targets, deps)).filter((item) => !blocked.has(item.target)),
  ];
  return filterNewItems(ordered, state);
}
