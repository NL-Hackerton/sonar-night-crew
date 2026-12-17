import { agent } from "@future-agi/omega-core";
import { CREW_ROUTER_ID } from "./models.mjs";

export const TRIAGE_AGENT_ID = "triage";
export const NOTE_AGENT_ID = "note";
export const REVIEWER_AGENT_ID = "reviewer";
export const REPORTER_AGENT_ID = "reporter";

const UNPARSEABLE_REASON = "unparseable triage output";
const UNPARSEABLE_REVIEW_REASON = "unparseable review output";

/**
 * Parse a one-line triage decision. Accepts `FIX: ...`, `SKIP: ...` or
 * `HUMAN: ...` (leading whitespace tolerated); anything else is `HUMAN`.
 */
export function parseTriage(text) {
  if (typeof text !== "string") {
    return { decision: "HUMAN", reason: UNPARSEABLE_REASON };
  }
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const decision = line.slice(0, colon).trim();
    if (decision !== "FIX" && decision !== "SKIP" && decision !== "HUMAN") continue;
    const reason = line.slice(colon + 1).trim();
    if (reason !== "") return { decision, reason };
  }
  return { decision: "HUMAN", reason: UNPARSEABLE_REASON };
}

/**
 * Parse a one-line review decision. Accepts `APPROVE: ...` or `HUMAN: ...`
 * (leading whitespace tolerated); anything else is `HUMAN`.
 */
export function parseReview(text) {
  if (typeof text !== "string") {
    return { decision: "HUMAN", reason: UNPARSEABLE_REVIEW_REASON };
  }
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const decision = line.slice(0, colon).trim();
    if (decision !== "APPROVE" && decision !== "HUMAN") continue;
    const reason = line.slice(colon + 1).trim();
    if (reason !== "") return { decision, reason };
  }
  return { decision: "HUMAN", reason: UNPARSEABLE_REVIEW_REASON };
}

/**
 * Deterministic override for the triage model: a rule not on the allow-list is
 * `SKIP`, a rule on the always-human list is `HUMAN`, and otherwise there is no
 * override (null, let the model decide).
 */
/**
 * Deterministic per-target skip list: a rule named in `skipRules` is `SKIP` with
 * the configured reason, decided before the triage model is trusted.
 */
export function skipRuleGuard({ ruleKey, skipRules = [], reason } = {}) {
  if (Array.isArray(skipRules) && skipRules.includes(ruleKey)) {
    return {
      decision: "SKIP",
      reason: typeof reason === "string" && reason.trim() !== ""
        ? reason
        : `${ruleKey} is in the target's skip list`,
    };
  }
  return null;
}

export function ruleGuard({ ruleKey, allowList = [], alwaysHuman = [] } = {}) {
  if (!Array.isArray(allowList) || !allowList.includes(ruleKey)) {
    return { decision: "SKIP", reason: `${ruleKey} is not on the allow-list` };
  }
  if (Array.isArray(alwaysHuman) && alwaysHuman.includes(ruleKey)) {
    return { decision: "HUMAN", reason: `${ruleKey} always requires a human` };
  }
  return null;
}

/**
 * Deterministic `humanWhen` guard: an allowed rule whose message contains one of
 * the configured fragments is `HUMAN` with that entry's reason, whatever the
 * model said.
 */
export function humanWhenGuard({ ruleKey, message, humanWhen = [] } = {}) {
  if (!Array.isArray(humanWhen)) return null;
  const text = String(message ?? "");
  for (const entry of humanWhen) {
    if (!entry || typeof entry !== "object" || entry.rule !== ruleKey) continue;
    const includes = Array.isArray(entry.messageIncludes) ? entry.messageIncludes : [];
    const matched = includes.some(
      (fragment) => typeof fragment === "string" && fragment !== "" && text.includes(fragment),
    );
    if (!matched) continue;
    return {
      decision: "HUMAN",
      reason:
        typeof entry.reason === "string" && entry.reason.trim() !== ""
          ? entry.reason
          : `${ruleKey} needs a human`,
    };
  }
  return null;
}

export function triageInstructions() {
  return [
    "You are the triage agent of the Sonar Night Crew.",
    "You are given one SonarQube issue (rule key, rule name, message, file, line and code excerpt),",
    "the target's constraints, an allow-list of rule keys and an always-human list of rule keys.",
    "Answer with exactly one line in one of these three forms:",
    "  FIX: <a short, minimal instruction for Tirion that fixes only this issue>",
    "  SKIP: <reason>",
    "  HUMAN: <reason>",
    "A rule not on the allow-list is SKIP. A rule on the always-human list is HUMAN.",
    "Public API changes, behaviour changes and numeric precision changes (for example javascript:S6534) are always HUMAN.",
    "Number.isNaN and Number.isFinite do not coerce their argument: replacing isNaN/isFinite with them can change behaviour for non-number input, so such a change is HUMAN.",
    "Respect the target constraints (for example 'ECMAScript 3 only': no let/const/arrow functions/template strings).",
    "A FIX instruction must keep the change minimal, touch no unrelated code and change no public behaviour.",
    "Output nothing else.",
  ].join("\n");
}

export function reviewerInstructions() {
  return [
    "You are the reviewer agent of the Sonar Night Crew, giving a second opinion on a change Tirion produced.",
    "You are given one SonarQube issue (rule key and name, message, file and line) or one coverage item,",
    "the target's constraints, and the unified diff Tirion produced (cut to 300 lines).",
    "Answer with exactly one line in one of these two forms:",
    "  APPROVE: <why the change is safe>",
    "  HUMAN: <the behaviour change or risk a person must judge>",
    "The change must fix only the reported issue and touch no unrelated code.",
    "Any change in behaviour for some input is HUMAN: coercion, numeric precision, error handling, public API, or default values.",
    "Added tests must exercise existing behaviour and must not change source files.",
    "If the diff is empty, missing or cannot be understood, answer HUMAN.",
    "Output nothing else.",
  ].join("\n");
}

export function noteInstructions() {
  return [
    "You are the note agent of the Sonar Night Crew.",
    "Write a two-sentence factual result note from the facts you are given only.",
    "Do not invent facts, do not add commentary, and keep it to exactly two sentences.",
  ].join("\n");
}

export function reporterInstructions() {
  return [
    "You are the reporter agent of the Sonar Night Crew.",
    "Write the morning report narrative from the JSON fact sheet you are given, and nothing else.",
    "Do not state a verdict: the report already shows the code-generated verdict line at the top, so do not repeat it.",
    "Include, in order: the needs-you list; what was merged;",
    "what failed and why; crew-side errors; restarts; the quality gate status; and the cost.",
    "State failures plainly and honestly; never soften or omit a failure.",
    "Do not invent facts beyond the fact sheet.",
  ].join("\n");
}

export const triageAgent = agent({
  id: TRIAGE_AGENT_ID,
  name: "Triage",
  model: CREW_ROUTER_ID,
  instructions: triageInstructions(),
});

export const reviewerAgent = agent({
  id: REVIEWER_AGENT_ID,
  name: "Reviewer",
  model: CREW_ROUTER_ID,
  instructions: reviewerInstructions(),
});

export const noteAgent = agent({
  id: NOTE_AGENT_ID,
  name: "Note",
  model: CREW_ROUTER_ID,
  instructions: noteInstructions(),
});

export const reporterAgent = agent({
  id: REPORTER_AGENT_ID,
  name: "Reporter",
  model: CREW_ROUTER_ID,
  instructions: reporterInstructions(),
});
