import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NOTE_AGENT_ID,
  REPORTER_AGENT_ID,
  REVIEWER_AGENT_ID,
  TRIAGE_AGENT_ID,
  humanWhenGuard,
  noteAgent,
  noteInstructions,
  parseReview,
  parseTriage,
  reporterAgent,
  reporterInstructions,
  reviewerAgent,
  reviewerInstructions,
  ruleGuard,
  skipRuleGuard,
  triageAgent,
  triageInstructions,
} from "../src/agents.mjs";
import { CREW_ROUTER_ID } from "../src/models.mjs";

test("parseTriage reads FIX, SKIP and HUMAN decisions", () => {
  assert.deepEqual(parseTriage("FIX: replace var with the closest ES3 form"), {
    decision: "FIX",
    reason: "replace var with the closest ES3 form",
  });
  assert.deepEqual(parseTriage("SKIP: too risky"), { decision: "SKIP", reason: "too risky" });
  assert.deepEqual(parseTriage("HUMAN: changes public API"), {
    decision: "HUMAN",
    reason: "changes public API",
  });
});

test("parseTriage tolerates whitespace and a trailing newline", () => {
  assert.deepEqual(parseTriage("  FIX:   trim it  "), { decision: "FIX", reason: "trim it" });
  assert.deepEqual(parseTriage("SKIP: nope\n"), { decision: "SKIP", reason: "nope" });
});

test("parseTriage treats anything unparseable as HUMAN", () => {
  for (const input of [undefined, null, 42, "", "no decision here", "MAYBE: perhaps", "FIX:"]) {
    assert.deepEqual(parseTriage(input), { decision: "HUMAN", reason: "unparseable triage output" });
  }
});

test("parseTriage takes the first decision line only", () => {
  assert.deepEqual(parseTriage("preamble\nFIX: first\nSKIP: ignored"), {
    decision: "FIX",
    reason: "first",
  });
});

test("parseTriage handles a long reason and trailing whitespace without backtracking", () => {
  const reason = "x".repeat(10000);
  assert.deepEqual(parseTriage(`FIX: ${reason}   `), { decision: "FIX", reason });
});

test("ruleGuard skips rules off the allow-list and defers to the model otherwise", () => {
  const allowList = ["javascript:S7767"];
  assert.deepEqual(ruleGuard({ ruleKey: "javascript:S9999", allowList }), {
    decision: "SKIP",
    reason: "javascript:S9999 is not on the allow-list",
  });
  assert.equal(ruleGuard({ ruleKey: "javascript:S7767", allowList }), null);
});

test("ruleGuard marks always-human rules HUMAN", () => {
  assert.deepEqual(
    ruleGuard({
      ruleKey: "javascript:S6534",
      allowList: ["javascript:S6534"],
      alwaysHuman: ["javascript:S6534"],
    }),
    { decision: "HUMAN", reason: "javascript:S6534 always requires a human" },
  );
});

test("skipRuleGuard skips a rule on the target's skip list with the configured reason", () => {
  assert.deepEqual(
    skipRuleGuard({ ruleKey: "javascript:S7767", skipRules: ["javascript:S7767"], reason: "ES3 only" }),
    { decision: "SKIP", reason: "ES3 only" },
  );
  assert.equal(skipRuleGuard({ ruleKey: "javascript:S9999", skipRules: ["javascript:S7767"] }), null);
  assert.deepEqual(skipRuleGuard({ ruleKey: "javascript:S7767", skipRules: ["javascript:S7767"] }), {
    decision: "SKIP",
    reason: "javascript:S7767 is in the target's skip list",
  });
});

test("ruleGuard defaults missing lists and tolerates non-array lists", () => {
  assert.deepEqual(ruleGuard({ ruleKey: "javascript:S7767" }), {
    decision: "SKIP",
    reason: "javascript:S7767 is not on the allow-list",
  });
  assert.deepEqual(ruleGuard({ ruleKey: "x", allowList: "not-an-array" }), {
    decision: "SKIP",
    reason: "x is not on the allow-list",
  });
});

test("humanWhenGuard routes a matching rule and message fragment to HUMAN", () => {
  const humanWhen = [
    { rule: "javascript:S7773", messageIncludes: ["isNaN", "isFinite"], reason: "coercion change" },
  ];
  assert.deepEqual(
    humanWhenGuard({ ruleKey: "javascript:S7773", message: "Prefer Number.isNaN over isNaN", humanWhen }),
    { decision: "HUMAN", reason: "coercion change" },
  );
  assert.equal(humanWhenGuard({ ruleKey: "javascript:S7773", message: "something else", humanWhen }), null);
  assert.equal(humanWhenGuard({ ruleKey: "javascript:S9999", message: "isNaN", humanWhen }), null);
  assert.equal(humanWhenGuard({ ruleKey: "javascript:S7773", message: "isNaN" }), null);
});

test("parseReview reads APPROVE and HUMAN decisions", () => {
  assert.deepEqual(parseReview("APPROVE: the change only touches the reported line"), {
    decision: "APPROVE",
    reason: "the change only touches the reported line",
  });
  assert.deepEqual(parseReview("HUMAN: Number.isNaN does not coerce"), {
    decision: "HUMAN",
    reason: "Number.isNaN does not coerce",
  });
});

test("parseReview treats anything unparseable as HUMAN", () => {
  for (const input of [undefined, null, 42, "", "no decision", "FIX: x", "APPROVE:"]) {
    assert.deepEqual(parseReview(input), { decision: "HUMAN", reason: "unparseable review output" });
  }
});

test("parseReview takes the first decision line only and tolerates whitespace", () => {
  assert.deepEqual(parseReview("preamble\n  APPROVE:   safe  \nHUMAN: ignored"), {
    decision: "APPROVE",
    reason: "safe",
  });
  assert.deepEqual(parseReview("HUMAN: nope\n"), { decision: "HUMAN", reason: "nope" });
});

test("the agents are Omega agents on the crew router model", () => {
  assert.equal(triageAgent.spec.id, TRIAGE_AGENT_ID);
  assert.equal(noteAgent.spec.id, NOTE_AGENT_ID);
  assert.equal(reviewerAgent.spec.id, REVIEWER_AGENT_ID);
  assert.equal(reporterAgent.spec.id, REPORTER_AGENT_ID);
  for (const spec of [triageAgent.spec, noteAgent.spec, reviewerAgent.spec, reporterAgent.spec]) {
    assert.equal(spec.model, CREW_ROUTER_ID);
  }
});

test("the instructions name the required contract", () => {
  assert.match(triageInstructions(), /FIX:/);
  assert.match(triageInstructions(), /SKIP:/);
  assert.match(triageInstructions(), /HUMAN:/);
  assert.match(triageInstructions(), /javascript:S6534/);
  assert.match(triageInstructions(), /ECMAScript 3 only/);
  assert.match(triageInstructions(), /Number\.isNaN/);

  assert.match(noteInstructions(), /two-sentence/);
  assert.match(reviewerInstructions(), /APPROVE:/);
  assert.match(reviewerInstructions(), /HUMAN:/);
  assert.match(reviewerInstructions(), /fix only the reported issue/);
  assert.match(reviewerInstructions(), /coercion/);
  assert.match(reviewerInstructions(), /must not change source files/);
  assert.match(reporterInstructions(), /quality gate/);
  assert.match(reporterInstructions(), /failures plainly/);
  assert.match(reporterInstructions(), /do not repeat it/i);
  assert.ok(!/one-line verdict/.test(reporterInstructions()));
});
