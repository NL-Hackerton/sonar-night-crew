import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SELF_REPAIR_TARGET,
  buildItems,
  coverageItem,
  coverageLane,
  filterNewItems,
  isTerminal,
  issueItem,
  issueLane,
  measureValue,
  mostUncoveredComponent,
  selfRepairLane,
  uncoveredLinesFromSources,
} from "../src/lanes.mjs";

const target = (name = "big-js") => ({
  name,
  repo: "NL-Hackerton/big.js",
  cloneDir: "state/targets/big-js",
  sonarProjectKey: `nightshift-crew_${name}`,
  sources: "src",
  tests: "test",
  testCommand: "npm test",
  buildCommand: null,
  constraints: "ES3 only",
  allowList: ["javascript:S7767"],
  alwaysHuman: ["javascript:S6534"],
});

const issue = (key, rule = "javascript:S7767") => ({
  key,
  rule,
  component: "big.js",
  message: "remove this",
  line: 12,
  textRange: { startLine: 12 },
});

test("issueItem builds a lane item from a SonarQube issue", () => {
  assert.deepEqual(issueItem(target(), issue("A-1")), {
    id: "big-js:A-1",
    lane: "issue",
    target: "big-js",
    issueKey: "A-1",
    rule: "javascript:S7767",
    ruleName: "",
    message: "remove this",
    file: "big.js",
    line: 12,
    excerpt: "",
    severity: undefined,
    type: undefined,
  });
});

test("coverageItem builds a tests-only item", () => {
  assert.deepEqual(coverageItem(target(), "big.js", [3, 7]), {
    id: "big-js:coverage:big.js",
    lane: "coverage",
    target: "big-js",
    issueKey: "coverage:big.js",
    rule: "coverage",
    ruleName: "Coverage",
    message: "add tests for uncovered lines of big.js",
    file: "big.js",
    line: null,
    excerpt: "",
    uncoveredLines: [3, 7],
  });
});

test("measureValue reads a component tree measure", () => {
  assert.equal(measureValue({ measures: [{ metric: "uncovered_lines", value: "42" }] }, "uncovered_lines"), "42");
  assert.equal(measureValue({ measures: [] }, "uncovered_lines"), undefined);
});

test("mostUncoveredComponent picks the file with the most uncovered lines", () => {
  const best = mostUncoveredComponent([
    { key: "k:a", path: "a.js", measures: [{ metric: "uncovered_lines", value: "2" }] },
    { key: "k:b", path: "b.js", measures: [{ metric: "uncovered_lines", value: "9" }] },
    { key: "k:c", path: "c.js", measures: [{ metric: "coverage", value: "50" }] },
  ]);
  assert.deepEqual(best, { key: "k:b", path: "b.js", uncovered: 9 });
  assert.equal(mostUncoveredComponent([]), null);
});

test("uncoveredLinesFromSources keeps only lineHits === 0", () => {
  assert.deepEqual(
    uncoveredLinesFromSources([
      { line: 1, lineHits: 3 },
      { line: 2, lineHits: 0 },
      { line: 3, lineHits: 0 },
    ]),
    [2, 3],
  );
});

test("isTerminal recognises the finished statuses only", () => {
  for (const status of ["merged", "skipped", "human", "failed"]) {
    assert.equal(isTerminal(status), true);
  }
  for (const status of ["queued", "triaged", "fixing", "verifying", "reworking"]) {
    assert.equal(isTerminal(status), false);
  }
});

test("filterNewItems drops items with a terminal ledger status", () => {
  const state = new Map([["A-1", { status: "merged" }], ["A-2", { status: "queued" }]]);
  const items = [issueItem(target(), issue("A-1")), issueItem(target(), issue("A-2"))];
  assert.deepEqual(filterNewItems(items, state).map((item) => item.issueKey), ["A-2"]);
});

test("issueLane reads open issues for every target", async () => {
  const calls = [];
  const sonar = {
    async searchIssues({ projectKey }) {
      calls.push(projectKey);
      return projectKey.endsWith("big-js")
        ? [issue("A-1")]
        : [issue("B-2")];
    },
  };
  const items = await issueLane([target("big-js"), target("bignumber-js")], { sonar });
  assert.deepEqual(calls, ["nightshift-crew_big-js", "nightshift-crew_bignumber-js"]);
  assert.deepEqual(items.map((item) => item.issueKey), ["A-1", "B-2"]);
});

test("SELF_REPAIR_TARGET is a coverage-lane self-repair target", () => {
  assert.equal(SELF_REPAIR_TARGET.name, "crew");
  assert.equal(SELF_REPAIR_TARGET.sonarProjectKey, "nightshift-crew_sonar-night-crew");
  assert.equal(SELF_REPAIR_TARGET.coverageLane, true);
});

test("selfRepairLane reads the crew project", async () => {
  const sonar = {
    async searchIssues({ projectKey }) {
      assert.equal(projectKey, SELF_REPAIR_TARGET.sonarProjectKey);
      return [issue("C-3")];
    },
  };
  const items = await selfRepairLane({ sonar });
  assert.equal(items.length, 1);
  assert.equal(items[0].target, "crew");
  assert.equal(items[0].issueKey, "C-3");
});

test("coverageLane builds one item per target with coverageLane", async () => {
  const coverageTarget = { ...target(), coverageLane: true };
  const sonar = {
    async componentTree({ component }) {
      assert.equal(component, "nightshift-crew_big-js");
      return {
        components: [
          { key: "k:big.js", path: "big.js", measures: [{ metric: "uncovered_lines", value: "5" }] },
        ],
      };
    },
    async sourceLines(key) {
      assert.equal(key, "k:big.js");
      return [
        { line: 1, lineHits: 1 },
        { line: 2, lineHits: 0 },
        { line: 5, lineHits: 0 },
      ];
    },
  };
  const items = await coverageLane([target(), coverageTarget], { sonar });
  assert.equal(items.length, 1);
  assert.equal(items[0].lane, "coverage");
  assert.deepEqual(items[0].uncoveredLines, [2, 5]);
});

test("buildItems orders issue, self-repair and coverage lanes and filters terminal items", async () => {
  const sonar = {
    async searchIssues({ projectKey }) {
      if (projectKey === SELF_REPAIR_TARGET.sonarProjectKey) return [issue("SELF-1")];
      return [issue("A-1"), issue("A-2")];
    },
    async componentTree() {
      return {
        components: [
          { key: "k:big.js", path: "big.js", measures: [{ metric: "uncovered_lines", value: "1" }] },
        ],
      };
    },
    async sourceLines() {
      return [{ line: 1, lineHits: 0 }];
    },
  };
  const coverageTarget = { ...target(), coverageLane: true };
  const ledger = {
    currentState: () => new Map([["A-1", { status: "merged" }]]),
  };
  const items = await buildItems([coverageTarget], ledger, { sonar });
  assert.deepEqual(
    items.map((item) => item.id),
    ["big-js:A-2", "crew:SELF-1", "big-js:coverage:big.js"],
  );
});
