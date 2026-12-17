import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentStep,
  createOmega,
  defaultToolJournalIsSet,
  defineWorkflow,
  FileOmegaDurableTaskJournalStore,
  inputStep,
  outputStep,
  setDefaultToolJournal,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import {
  humanWhenGuard,
  noteAgent,
  parseReview,
  parseTriage,
  reporterAgent,
  reviewerAgent,
  ruleGuard,
  skipRuleGuard,
  triageAgent,
} from "./agents.mjs";
import {
  branchName,
  commentPr,
  commitAll,
  diffStat,
  ensureClone,
  ensureInstalled,
  findOrCreatePr,
  findPr,
  headSha,
  markDraft,
  markReady,
  mergePr,
  prepareBranch,
  push,
  resetBranch,
  setGateStatus,
  unifiedDiff,
} from "./git.mjs";
import {
  ERROR_MESSAGE_LIMIT,
  STDERR_LIMIT,
  firstMeaningfulLine,
  redact,
  truncate,
} from "./log.mjs";
import { coverage, runTests } from "./scanner.mjs";
import { coveragePrompt, issuePrompt, reworkPrompt, runTirion } from "./tirion.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_RUNS_DIR = resolve(ROOT, "state", "runs");
export const DEFAULT_DIFF_CAP = 200;
export const DEFAULT_REVIEW_DIFF_LINES = 300;
export const DEFAULT_FIX_COST_ESTIMATE_USD = 0.5;
export const DEFAULT_TOOL_JOURNAL_PATH = resolve(ROOT, "state", "tool-journal.json");
export const DEFAULT_TOOL_JOURNAL_RUN_ID = "sonar-night-crew";
export const CREW_ERROR_DECISION = "CREW_ERROR";

const DRILL_PAUSE_MS = 30000;

const STEP_ROLES = {
  guard: "Triage",
  prepare: "Fixer",
  fix: "Fixer",
  verify: "Verifier",
  rework: "Reworker",
  merge: "Merger",
};

/**
 * Configure the process-wide durable tool journal once. Omega uses it to replay a
 * finished tool call after a restart instead of running it again.
 */
export function configureToolJournal({ path = DEFAULT_TOOL_JOURNAL_PATH, runId = DEFAULT_TOOL_JOURNAL_RUN_ID } = {}) {
  if (defaultToolJournalIsSet()) return false;
  setDefaultToolJournal({ store: new FileOmegaDurableTaskJournalStore(path), runId });
  return true;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/** The per-lane diff cap, defaulting to a shared cap. */
export function diffCapFor(shift, lane) {
  const cap = shift?.diffCaps?.[lane];
  return typeof cap === "number" && cap > 0 ? cap : DEFAULT_DIFF_CAP;
}

/** Whether a step still wants the crew to try to fix and merge the item. */
export function isFixDecision(step) {
  return step?.decision === "FIX";
}

/** The next 1-based crew-error attempt number for one item. */
export function nextCrewErrorAttempt(ledger, issueKey) {
  const previous = (ledger?.all?.() ?? []).filter(
    (record) => record.issueKey === issueKey && record.status === "crew_error",
  ).length;
  return previous + 1;
}

/** One-line, truncated reason for a crew error (written to the log and ledger). */
export function errorReason(error) {
  return truncate(firstMeaningfulLine(error?.message ?? String(error ?? "")), ERROR_MESSAGE_LIMIT);
}

/** The full stderr carried by a command error, truncated for the JSONL log only. */
export function errorStderr(error) {
  const stderr = error?.stderr;
  if (typeof stderr !== "string" || stderr === "") return undefined;
  return truncate(stderr, STDERR_LIMIT);
}

/** Record one crew-side error in the ledger and return the non-final step result. */
export function recordCrewError({ item, ledger, logger, role, error }) {
  const attempt = nextCrewErrorAttempt(ledger, item?.issueKey);
  const reason = errorReason(error);
  const stderr = errorStderr(error);
  ledger?.append({
    issueKey: item?.issueKey,
    target: item?.target,
    status: "crew_error",
    reason,
    crewErrorAttempts: attempt,
  });
  logger?.log(role, `crew error for ${item?.id}: ${reason}`, stderr === undefined ? {} : { stderr });
  return { decision: CREW_ERROR_DECISION, reason, crewError: true };
}

/** True when a finished workflow run ended on a retryable crew-side error. */
export function isCrewErrorResult(result) {
  const value = result?.output?.result ?? result?.output;
  return value?.decision === CREW_ERROR_DECISION || value?.crewError === true;
}

/** True when the finished workflow ran Tirion for this item (fix or rework). */
export function ranTirion(result) {
  const value = result?.output?.result ?? result?.output;
  return value?.ranTirion === true;
}

/** The instruction text for the fix step (coverage or issue lane). */
export function fixPrompt(input, previous) {
  const { item, target } = input;
  if (item.lane === "coverage") {
    return coveragePrompt({
      target,
      file: item.file,
      uncoveredLines: item.uncoveredLines,
    });
  }
  return issuePrompt({
    target,
    issue: { key: item.issueKey, message: item.message, file: item.file, line: item.line },
    rule: { key: item.rule, name: item.ruleName },
    excerpt: item.excerpt,
    instruction: previous.instruction,
  });
}

/** The triage agent's one-issue fact sheet. */
export function triagePrompt(item, target) {
  const lines = [
    "One SonarQube issue to triage.",
    `Issue key: ${item.issueKey ?? ""}`,
    `Rule: ${item.rule ?? ""}${item.ruleName ? ` (${item.ruleName})` : ""}`,
    `Message: ${item.message ?? ""}`,
    `Location: ${item.file ?? ""}${item.line ? `:${item.line}` : ""}`,
  ];
  if (item.excerpt) lines.push("", "Code excerpt:", String(item.excerpt));
  if (target?.constraints) lines.push("", `Target constraints: ${target.constraints}`);
  lines.push(`Allow-list: ${(target?.allowList ?? []).join(", ")}`);
  lines.push(`Always-human: ${(target?.alwaysHuman ?? []).join(", ")}`);
  return lines.join("\n");
}

/** The reviewer agent's fact sheet: the issue or coverage item plus the target constraints. */
export function reviewPrompt(item, target) {
  const lines = ["One change to review for a second opinion."];
  if (item?.lane === "coverage") {
    lines.push(`Coverage item: add tests for the uncovered lines of ${item?.file ?? "the file"}.`);
    if (Array.isArray(item?.uncoveredLines) && item.uncoveredLines.length > 0) {
      lines.push(`Uncovered lines: ${item.uncoveredLines.join(", ")}`);
    }
  } else {
    lines.push(`Issue key: ${item?.issueKey ?? ""}`);
    lines.push(`Rule: ${item?.rule ?? ""}${item?.ruleName ? ` (${item?.ruleName})` : ""}`);
    lines.push(`Message: ${item?.message ?? ""}`);
    lines.push(`Location: ${item?.file ?? ""}${item?.line ? `:${item?.line}` : ""}`);
  }
  if (target?.constraints) lines.push(`Target constraints: ${target.constraints}`);
  return lines.join("\n");
}

/** Assemble the workflow input from a work item, its target config and shift settings. */
export function buildWorkflowInput({ item, target, shift }) {
  return {
    item,
    target,
    shift: {
      mcpConfigPath: shift?.mcpConfigPath,
      tirionTimeoutSeconds: shift?.tirionTimeoutSeconds,
      tirionModel: shift?.tirionModel,
      diffCap: diffCapFor(shift, item.lane),
      fixCostEstimateUSD: shift?.fixCostEstimateUSD ?? DEFAULT_FIX_COST_ESTIMATE_USD,
    },
    triagePrompt: triagePrompt(item, target),
    reviewPrompt: reviewPrompt(item, target),
  };
}

/** Extract the quality-gate level from either gate response shape. */
export function gateStatus(gate) {
  if (!gate || typeof gate !== "object") return undefined;
  const status = gate.projectStatus?.status;
  if (typeof status === "string") return status;
  const measure = (gate.component?.measures ?? []).find(
    (entry) => entry.metric === "quality_gate_details",
  );
  const value = measure?.value;
  if (typeof value !== "string") return value?.level;
  if (value.startsWith("{")) {
    try {
      return JSON.parse(value).level;
    } catch {
      return undefined;
    }
  }
  return value;
}

/**
 * The triage/guard step: a deterministic override on top of the triage model.
 * Coverage items skip the model entirely and get a tests-only instruction.
 */
export function guardImpl({ input, triage }, deps = {}) {
  const { item, target } = input;
  const { ledger, logger } = deps;

  let decision;
  let reason;
  let instruction;
  if (item.lane === "coverage") {
    decision = "FIX";
    reason = "coverage lane: add tests for uncovered lines";
    instruction = coveragePrompt({
      target,
      file: item.file,
      uncoveredLines: item.uncoveredLines,
    });
  } else {
    const override =
      skipRuleGuard({ ruleKey: item.rule, skipRules: target.skipRules, reason: target.skipRulesReason }) ??
      ruleGuard({
        ruleKey: item.rule,
        allowList: target.allowList,
        alwaysHuman: target.alwaysHuman,
      }) ??
      humanWhenGuard({ ruleKey: item.rule, message: item.message, humanWhen: target.humanWhen });
    const final = override ?? parseTriage(triage);
    decision = final.decision;
    reason = final.reason;
    instruction = decision === "FIX" ? final.reason : undefined;
  }

  const base = { issueKey: item.issueKey, target: item.target, lane: item.lane, rule: item.rule };
  ledger?.append({ ...base, status: "triaged", decision, reason });
  if (decision === "SKIP") ledger?.append({ ...base, status: "skipped", reason });
  if (decision === "HUMAN") ledger?.append({ ...base, status: "human", reason });
  logger?.log("Triage", `triaged ${item.id}: ${decision}`, { decision, reason });

  return { decision, reason, instruction, diffCap: diffCapFor(input.shift, item.lane) };
}

/** Clone the target (if needed) and prepare an idempotent branch. */
export async function prepareImpl({ input, previous }, deps = {}) {
  if (!isFixDecision(previous)) return previous;
  const target = input.target;
  const run = deps.run;
  const clone = await ensureClone(target, { run });
  const installed = await ensureInstalled(target, { run });
  const prepared = await prepareBranch(target, input.item.issueKey, { run });
  const branch = branchName(input.item.issueKey);
  deps.logger?.log("Fixer", `prepared ${input.item.id} on ${branch}`, prepared);
  return { ...previous, branch, cloned: clone.cloned, installed, hasCommits: prepared.hasCommits };
}

/** Run Tirion (or reuse an earlier committed fix) and commit the result. */
export async function fixImpl({ input, previous }, deps = {}) {
  if (!isFixDecision(previous)) return previous;
  const { item, target, shift } = input;
  const { ledger, logger, budget } = deps;
  const run = deps.run;

  if (budget && !budget.canSpend(shift.fixCostEstimateUSD)) {
    ledger?.append({ issueKey: item.issueKey, target: item.target, status: "failed", reason: "budget exhausted" });
    logger?.log("Fixer", `budget exhausted for ${item.id}`);
    return { ...previous, decision: "BUDGET", reason: "budget exhausted" };
  }

  const branch = branchName(item.issueKey);
  let tirionResult = null;
  if (previous.hasCommits) {
    logger?.log("Fixer", `fix already committed for ${item.id}; skipping Tirion`);
  } else {
    await resetBranch(target, item.issueKey, { run });
    const task = fixPrompt(input, previous);
    try {
      tirionResult = await deps.tirion(
        { cwd: target.cloneDir, task, timeoutSec: shift.tirionTimeoutSeconds },
        { mcpConfigPath: shift.mcpConfigPath, toolDirs: deps.toolDirs, model: shift.tirionModel },
      );
    } catch (error) {
      const recorded = recordCrewError({ item, ledger, logger, role: "Fixer", error });
      return {
        ...previous,
        ...recorded,
        reason: `tirion error: ${recorded.reason}`,
        ranTirion: true,
      };
    }
    ledger?.append({
      issueKey: item.issueKey,
      target: item.target,
      status: "fixing",
      sessionId: tirionResult.sessionId,
      usd: tirionResult.usd,
      exitCode: tirionResult.exitCode,
    });
    if (tirionResult.exitCode !== 0) {
      const stderr = redact(tirionResult.stderr ?? tirionResult.stdout ?? "");
      const line = firstMeaningfulLine(stderr);
      const reason = truncate(`tirion failed exit ${tirionResult.exitCode ?? "unknown"}: ${line}`);
      const error = new Error(reason);
      error.stderr = stderr;
      logger?.log("Fixer", `tirion failed ${item.id} exit ${tirionResult.exitCode ?? "unknown"}: ${line}`);
      return {
        ...previous,
        branch,
        ...recordCrewError({ item, ledger, logger, role: "Fixer", error }),
        reason,
        ranTirion: true,
      };
    }
    logger?.log("Fixer", `tirion fixed ${item.id} session ${tirionResult.sessionId ?? "unknown"} $${tirionResult.usd ?? 0}`);
  }

  const message = `nightshift: ${item.issueKey} ${item.rule || "coverage"}`;
  const committed = await commitAll(target, message, { run });
  if (tirionResult && !committed.committed) {
    ledger?.append({ issueKey: item.issueKey, target: item.target, status: "skipped", reason: "no change" });
    logger?.log("Fixer", `tirion made no change for ${item.id}; skipping`);
    return { ...previous, branch, decision: "SKIP", reason: "no change", committed: committed.committed, message, ranTirion: true };
  }
  return {
    ...previous,
    branch,
    committed: committed.committed,
    message,
    ...(tirionResult ? { ranTirion: true } : {}),
    tirion: tirionResult
      ? { sessionId: tirionResult.sessionId, usd: tirionResult.usd }
      : previous.tirion,
  };
}

/** "3-7" for a chunk of uncovered lines, or "" when there are none. */
export function lineRange(lines) {
  const nums = (lines ?? []).filter((line) => Number.isInteger(line) && line > 0);
  if (nums.length === 0) return "";
  const first = Math.min(...nums);
  const last = Math.max(...nums);
  return first === last ? String(first) : `${first}-${last}`;
}

/** The pull request body describing what the crew did for one item. */
export function prBody({ item, target, tirion } = {}) {
  const lines = [];
  if (item?.lane === "coverage") {
    const range = lineRange(item?.uncoveredLines);
    lines.push(`Add tests for the uncovered lines of ${item?.file ?? "the file"}${range ? ` (lines ${range})` : ""}.`);
  } else {
    const file = item?.file ?? "";
    const location = file && item?.line != null ? `${file}:${item.line}` : file;
    lines.push(`Fixes SonarQube issue ${item?.issueKey ?? ""}.`);
    lines.push(`Rule: ${item?.rule ?? ""}`);
    lines.push(`Message: ${item?.message ?? ""}`);
    lines.push(`Location: ${location}`);
    lines.push(`Link: https://sonarcloud.io/project/issues?id=${target?.sonarProjectKey ?? ""}&open=${item?.issueKey ?? ""}`);
  }
  lines.push(`Tirion session ${tirion?.sessionId ?? "unknown"} $${tirion?.usd ?? 0}`);
  lines.push("This pull request is merged only if the SonarQube quality gate passes on it (required status check sonarqube/quality-gate).");
  return lines.join("\n");
}

/** Run the tests, push a PR, scan it and read the gate and the new issues. */
export async function verifyImpl({ input, previous }, deps = {}) {
  if (!isFixDecision(previous)) return previous;
  const { item, target, shift } = input;
  const { ledger, logger, sonar } = deps;
  const run = deps.run;

  await ensureInstalled(target, { run });

  const testResult = item.lane === "coverage"
    ? await coverage(target, { run })
    : await runTests(target, { run });
  const diff = await diffStat(target, { run });
  const diffText = await unifiedDiff(target, { run }, DEFAULT_REVIEW_DIFF_LINES);
  const diffCap = previous.diffCap ?? diffCapFor(shift, item.lane);
  const withinCap = diff.added + diff.removed <= diffCap;
  const branch = previous.branch ?? branchName(item.issueKey);

  let pr = null;
  let gate = null;
  let newIssues = [];
  let scanResult = null;
  if (testResult.pass && withinCap) {
    await push(target, branch, { run });
    pr = await findOrCreatePr(
      target,
      branch,
      {
        title: `nightshift: ${item.issueKey} ${item.rule || "coverage"}`,
        body: prBody({ item, target, tirion: previous.tirion }),
        draft: true,
      },
      { run },
    );
    scanResult = await deps.scan(
      target,
      { pullRequest: { key: String(pr.number), branch } },
      { run, token: deps.token },
    );
    if (scanResult?.ceTaskId) await sonar.waitForTask(scanResult.ceTaskId);
    gate = await sonar.qualityGate({ projectKey: target.sonarProjectKey, pullRequest: String(pr.number) });
    newIssues = await sonar.searchIssues({ projectKey: target.sonarProjectKey, pullRequest: String(pr.number) });
  }

  const testsPass = testResult.pass;
  const level = gateStatus(gate);
  const gateOk = level === "OK";
  const sha = testsPass ? await headSha(target, { run }) : previous.sha;

  if (sha) {
    let description = "quality gate OK";
    let state = "success";
    if (!testsPass) {
      description = "tests failed";
      state = "failure";
    } else if (!withinCap) {
      description = "diff exceeds cap";
      state = "failure";
    } else if (!gateOk) {
      description = "quality gate failed";
      state = "failure";
    }
    await setGateStatus(target, sha, { state, description, targetUrl: scanResult?.dashboardUrl }, { run });
  }

  ledger?.append({
    issueKey: item.issueKey,
    target: item.target,
    status: "verifying",
    tests: testsPass ? "pass" : "fail",
    gate: gateOk ? "OK" : (level ?? "no analysis"),
    diffAdded: diff.added,
    diffRemoved: diff.removed,
    withinCap,
    prNumber: pr?.number,
    prUrl: pr?.url,
  });
  logger?.log("Verifier", `verified ${item.id}`, {
    tests: testsPass ? "pass" : "fail",
    gate: gateOk ? "OK" : level,
    pr: pr?.number,
  });

  return {
    ...previous,
    branch,
    sha,
    tests: testsPass ? "pass" : "fail",
    testsTail: testResult.tail,
    gate: gateOk ? "OK" : "FAIL",
    gateValue: level,
    newIssues: newIssues.map((issue) => issue.key),
    diff,
    diffText,
    withinCap,
    pr: pr ? { number: pr.number, url: pr.url } : previous.pr,
  };
}

/** The failure description passed to Tirion for one rework pass. */
export function reworkFailure(previous) {
  const parts = [];
  if (previous.tests === "fail") parts.push(`Tests failed:\n${previous.testsTail ?? ""}`);
  if (previous.gate !== "OK") parts.push(`Quality gate: ${previous.gateValue ?? previous.gate}`);
  if (Array.isArray(previous.newIssues) && previous.newIssues.length > 0) {
    parts.push(`New issues: ${previous.newIssues.join(", ")}`);
  }
  if (previous.withinCap === false) {
    parts.push(`Diff exceeds cap: ${(previous.diff?.added ?? 0) + (previous.diff?.removed ?? 0)} lines`);
  }
  return parts.join("\n");
}

/** One rework pass when verify failed, then verify again; otherwise pass through. */
export async function reworkImpl({ input, previous }, deps = {}) {
  if (!isFixDecision(previous)) return previous;
  const verifyFailed =
    previous.tests !== "pass" || previous.gate !== "OK" || previous.withinCap !== true;
  if (!verifyFailed) return { ...previous, reworked: false };

  const { item, target, shift } = input;
  const { ledger, logger } = deps;
  const run = deps.run;
  ledger?.append({ issueKey: item.issueKey, target: item.target, status: "reworking", reason: reworkFailure(previous) });
  logger?.log("Reworker", `reworking ${item.id}`);

  const task = reworkPrompt({ previousPrompt: fixPrompt(input, previous), failure: reworkFailure(previous) });
  let reworkResult;
  try {
    reworkResult = await deps.tirion(
      { cwd: target.cloneDir, task, timeoutSec: shift.tirionTimeoutSeconds },
      { mcpConfigPath: shift.mcpConfigPath, toolDirs: deps.toolDirs, model: shift.tirionModel },
    );
  } catch (error) {
    const recorded = recordCrewError({ item, ledger, logger, role: "Reworker", error });
    return {
      ...previous,
      ...recorded,
      reason: `rework tirion error: ${recorded.reason}`,
      ranTirion: true,
    };
  }
  if (reworkResult.exitCode !== 0) {
    const stderr = redact(reworkResult.stderr ?? reworkResult.stdout ?? "");
    const line = firstMeaningfulLine(stderr);
    const reason = truncate(`rework tirion failed exit ${reworkResult.exitCode ?? "unknown"}: ${line}`);
    const error = new Error(reason);
    error.stderr = stderr;
    logger?.log("Reworker", `rework tirion failed ${item.id} exit ${reworkResult.exitCode ?? "unknown"}: ${line}`);
    return {
      ...previous,
      ...recordCrewError({ item, ledger, logger, role: "Reworker", error }),
      reason,
      ranTirion: true,
    };
  }
  ledger?.append({
    issueKey: item.issueKey,
    target: item.target,
    status: "reworking",
    sessionId: reworkResult.sessionId,
    usd: reworkResult.usd,
  });
  await commitAll(target, `nightshift: rework ${item.issueKey} ${item.rule || "coverage"}`, { run });

  const reVerified = await verifyImpl({ input, previous: { ...previous } }, deps);
  return { ...reVerified, reworked: true, ranTirion: true };
}

/** Merge only when everything is green and the reviewer approves; otherwise stop. */
export async function mergeImpl({ input, previous, review }, deps = {}) {
  const { item, target } = input;
  const { ledger, logger, sonar } = deps;
  const run = deps.run;

  if (previous.decision === "HUMAN") {
    const branch = previous.branch ?? branchName(item.issueKey);
    const pr = previous.pr?.number != null ? previous.pr : await findPr(target, branch, { run });
    if (pr?.number != null) {
      await markDraft(target, pr.number, { run });
      await commentPr(target, pr.number, `A human must decide: ${previous.reason ?? ""}`, { run });
      ledger?.append({
        issueKey: item.issueKey,
        target: item.target,
        status: "human",
        reason: previous.reason,
        prNumber: pr.number,
        prUrl: pr.url,
      });
    }
    return previous;
  }

  if (!isFixDecision(previous)) return previous;

  const parsedReview = parseReview(review);
  logger?.log("Reviewer", `review ${parsedReview.decision} ${item.id}: ${parsedReview.reason}`, {
    decision: parsedReview.decision,
    reason: parsedReview.reason,
  });

  const green =
    previous.pr?.number != null &&
    previous.tests === "pass" &&
    previous.withinCap === true &&
    previous.gate === "OK";

  if (green && parsedReview.decision === "APPROVE") {
    await markReady(target, previous.pr.number, { run });
    await mergePr(target, previous.pr.number, { run });
    ledger?.append({
      issueKey: item.issueKey,
      target: item.target,
      status: "merged",
      lane: item.lane,
      file: item.file,
      uncoveredLines: item.uncoveredLines,
      prNumber: previous.pr.number,
      prUrl: previous.pr.url,
      prGate: previous.gate,
      sessionId: previous.tirion?.sessionId,
      usd: previous.tirion?.usd,
    });
    logger?.log("Merger", `merged ${item.id}`);
    const mainScan = await deps.analyze(target, {}, { run, token: deps.token, logger });
    if (mainScan?.ceTaskId) await sonar.waitForTask(mainScan.ceTaskId);
    return { ...previous, merged: true, review: parsedReview };
  }

  if (green && parsedReview.decision === "HUMAN") {
    await markDraft(target, previous.pr.number, { run });
    await commentPr(target, previous.pr.number, `A human must decide: ${parsedReview.reason}`, { run });
    ledger?.append({
      issueKey: item.issueKey,
      target: item.target,
      status: "human",
      reason: parsedReview.reason,
      prNumber: previous.pr?.number,
      prUrl: previous.pr?.url,
    });
    logger?.log("Merger", `not merging ${item.id}: human`, { reason: parsedReview.reason });
    return { ...previous, merged: false, finalStatus: "human", reason: parsedReview.reason, review: parsedReview };
  }

  const why = reworkFailure(previous);
  if (previous.pr?.number != null) {
    await markDraft(target, previous.pr.number, { run });
    await commentPr(target, previous.pr.number, `Not merged: ${why}`, { run });
  }
  const finalStatus = previous.withinCap === true ? "human" : "failed";
  ledger?.append({
    issueKey: item.issueKey,
    target: item.target,
    status: finalStatus,
    reason: why,
    prNumber: previous.pr?.number,
    prUrl: previous.pr?.url,
  });
  logger?.log("Merger", `not merging ${item.id}: ${finalStatus}`, { reason: why });
  return { ...previous, merged: false, finalStatus, reason: why, review: parsedReview };
}

function stepSchema(...fields) {
  const properties = { input: { type: "object" } };
  for (const field of fields) properties[field] = {};
  return { type: "object", properties, required: ["input"] };
}

/** The six deterministic tools the workflow runs, wired to the injected deps. */
export function createToolkit(deps = {}) {
  const d = { tirion: runTirion, ...deps };
  const step = (name, impl, fields) => tool({
    name,
    description: `${name} step of the night shift workflow`,
    inputSchema: stepSchema(...fields),
    execute: async (args) => {
      try {
        return await impl(args, d);
      } catch (error) {
        return recordCrewError({
          item: args?.input?.item,
          ledger: d.ledger,
          logger: d.logger,
          role: STEP_ROLES[name] ?? name,
          error,
        });
      }
    },
  });
  return [
    step("guard", guardImpl, ["triage"]),
    step("prepare", prepareImpl, ["previous"]),
    step("fix", fixImpl, ["previous"]),
    step("verify", verifyImpl, ["previous"]),
    step("rework", reworkImpl, ["previous"]),
    step("merge", mergeImpl, ["previous"]),
  ];
}

/** The per-item Omega workflow: triage -> guard -> prepare -> fix -> verify -> rework -> review -> merge -> note -> final. */
export function buildWorkflow() {
  return defineWorkflow({
    id: "nightshift-fix-item",
    name: "Night shift fix one work item",
    steps: [
      inputStep(),
      agentStep("triage", triageAgent, { input: "{{input.triagePrompt}}" }),
      toolStep("guard", "guard", {
        arguments: { input: "{{input}}", triage: "{{nodes.triage.content}}" },
      }),
      toolStep("prepare", "prepare", { arguments: { input: "{{input}}", previous: "{{nodes.guard.content}}" } }),
      toolStep("fix", "fix", { arguments: { input: "{{input}}", previous: "{{nodes.prepare.content}}" } }),
      toolStep("verify", "verify", { arguments: { input: "{{input}}", previous: "{{nodes.fix.content}}" } }),
      toolStep("rework", "rework", { arguments: { input: "{{input}}", previous: "{{nodes.verify.content}}" } }),
      agentStep("review", reviewerAgent, { input: "{{input.reviewPrompt}}\n\nUnified diff (cut to 300 lines):\n{{nodes.rework.content.diffText}}" }),
      toolStep("merge", "merge", { arguments: { input: "{{input}}", previous: "{{nodes.rework.content}}", review: "{{nodes.review.content}}" } }),
      agentStep("note", noteAgent, { input: "Facts: {{nodes.merge.content}}" }),
      outputStep("final", { input: { result: "{{nodes.merge.content}}", note: "{{nodes.note.content}}" } }),
    ],
  });
}

/** Build the Omega app that runs the workflow (and the crew's own agents). */
export function createApp({ model, deps = {} } = {}) {
  return createOmega({
    providers: [model],
    agents: [triageAgent, noteAgent, reviewerAgent, reporterAgent],
    tools: createToolkit(deps),
  });
}

/** Path of a work item's checkpoint file (safe for any item id). */
export function checkpointFilePath(runsDir, itemId) {
  const safe = String(itemId).replace(/[^A-Za-z0-9._-]/g, "-");
  return resolve(runsDir, `${safe}.json`);
}

/** Persist one checkpoint atomically (temp file, then rename). */
export function saveCheckpoint({ runsDir, itemId, input, event, logger, now = () => new Date(), seenSteps = new Set() }) {
  const file = checkpointFilePath(runsDir, itemId);
  const record = {
    itemId,
    workflowRunId: event.workflowRunId,
    phase: event.checkpoint.phase,
    input,
    checkpoint: event.checkpoint,
    savedAt: now().toISOString(),
  };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(record));
  renameSync(tmp, file);

  const completed = event.checkpoint.completedNodeIds ?? [];
  const next = event.checkpoint.nextNodeIds ?? [];

  // The JSONL log keeps every checkpoint event.
  logger?.jsonl?.("Workflow", "checkpoint", { itemId, phase: event.checkpoint.phase, completed, next });

  // The human-readable log prints one line per step, the first time it completes.
  for (const step of completed) {
    if (step === "input" || seenSteps.has(step)) continue;
    seenSteps.add(step);
    logger?.log?.("Workflow", `checkpoint: ${itemId} done ${step} -> ${next.join(", ")}`, {
      itemId,
      step,
      next,
    });
  }

  return record;
}

/** Load a work item's saved checkpoint, or null. */
export function loadCheckpoint(runsDir, itemId) {
  const file = checkpointFilePath(runsDir, itemId);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Completed workflow steps (excluding the synthetic input node) and next steps. */
export function checkpointSteps(checkpoint) {
  const completed = (checkpoint?.completedNodeIds ?? []).filter((id) => id !== "input");
  const next = checkpoint?.nextNodeIds ?? [];
  return { completed, next };
}

/**
 * The `onEvent` handler: saves each `workflow.checkpointed` checkpoint and, in a
 * drill, logs and waits 30s once the named step has been checkpointed.
 */
export function checkpointSaver({ runsDir, itemId, input, logger, drillPauseStepId, drillPauseMs = DRILL_PAUSE_MS, now }) {
  const seenSteps = new Set();
  return (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    saveCheckpoint({ runsDir, itemId, input, event, logger, now, seenSteps });
    if (drillPauseStepId && event.checkpoint.completedNodeIds.includes(drillPauseStepId)) {
      logger?.log("Workflow", `drill_pause after ${drillPauseStepId}: safe to kill now`);
      return sleep(drillPauseMs);
    }
  };
}

/** Run a work item, or resume it from its last checkpoint; skip finished items. */
export async function runOrResume(input, deps = {}) {
  const {
    app,
    workflow,
    logger,
    runsDir = DEFAULT_RUNS_DIR,
    drillPauseStepId,
    drillPauseMs,
  } = deps;
  const itemId = input.item?.id ?? input.id;
  const saved = loadCheckpoint(runsDir, itemId);
  const onEvent = checkpointSaver({ runsDir, itemId, input, logger, drillPauseStepId, drillPauseMs });

  if (saved && saved.phase === "finished") {
    logger?.log("Workflow", `skip ${itemId}: already finished`);
    return null;
  }

  let result;
  if (saved?.checkpoint) {
    const { completed, next } = checkpointSteps(saved.checkpoint);
    logger?.log("Workflow", `resumed ${itemId} at step ${next.join(", ")} (completed: ${completed.join(", ")})`, {
      itemId,
      completed,
      next,
    });
    for (const step of completed) {
      logger?.log("Workflow", `skipped ${step}: already done before the restart`);
    }
    result = await app.resumeWorkflow(workflow, saved.input ?? input, { checkpoint: saved.checkpoint, onEvent });
  } else {
    result = await app.runWorkflow(workflow, input, { onEvent });
  }

  if (isCrewErrorResult(result)) {
    rmSync(checkpointFilePath(runsDir, itemId), { force: true });
  }
  return result;
}
