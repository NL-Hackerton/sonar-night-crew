import { SonarClient } from "./sonar.mjs";

/**
 * The crew's own repository as a self-repair target. It is cloned separately
 * under `state/targets/crew` so the running process never edits the checkout it
 * is running from.
 */
export const SELF_REPAIR_TARGET = Object.freeze({
  name: "crew",
  repo: "NL-Hackerton/sonar-night-crew",
  cloneDir: "state/targets/crew",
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
});

const TERMINAL_STATUSES = new Set(["merged", "skipped", "human", "failed"]);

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

/** One coverage lane item: add tests for the file with the most uncovered lines. */
export function coverageItem(target, file, uncoveredLines) {
  const issueKey = `coverage:${file}`;
  return {
    id: `${target.name}:${issueKey}`,
    lane: "coverage",
    target: target.name,
    issueKey,
    rule: "coverage",
    ruleName: "Coverage",
    message: `add tests for uncovered lines of ${file}`,
    file,
    line: null,
    excerpt: "",
    uncoveredLines: uncoveredLines ?? [],
  };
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
export function filterNewItems(items, state) {
  return (items ?? []).filter((item) => !isTerminal(state.get(item.issueKey)?.status));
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

/** Coverage lane: one item per target with `coverageLane: true`, per shift. */
export async function coverageLane(targets, deps = {}) {
  const sonar = client(deps);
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
    items.push(coverageItem(target, file.path, uncoveredLinesFromSources(sources)));
  }
  return items;
}

/**
 * All work items for a shift, in order: issue lane, then self-repair, then
 * coverage, with terminal ledger items filtered out.
 */
export async function buildItems(targets, ledger, deps = {}) {
  const state = ledger.currentState();
  const ordered = [
    ...(await issueLane(targets, deps)),
    ...(await selfRepairLane(deps)),
    ...(await coverageLane(targets, deps)),
  ];
  return filterNewItems(ordered, state);
}
