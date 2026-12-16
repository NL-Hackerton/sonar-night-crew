import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAnalyzeArgs, analyzeTarget } from "../scripts/analyze.mjs";

function tmp() {
  return mkdtempSync(join(tmpdir(), "crew-analyze-"));
}

test("parseAnalyzeArgs reads the target flag", () => {
  assert.deepEqual(parseAnalyzeArgs(["--target", "chancejs"]), { target: "chancejs" });
  assert.deepEqual(parseAnalyzeArgs([]), { target: undefined });
});

test("analyzeTarget clones, installs, analyses and reports coverage measures", async () => {
  const dir = tmp();
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    return { code: 0, stdout: "", stderr: "" };
  };
  const target = {
    name: "chancejs",
    repo: "NL-Hackerton/chancejs",
    cloneDir: join(dir, "target"),
    sonarProjectKey: "nightshift-crew_chancejs",
    sources: "chance.js",
    tests: "test",
    testCommand: "npx ava",
    coverageCommand: "npx --yes c8 --reporter=lcov npx ava",
    installCommand: "npm install",
  };
  const analyzed = [];
  const analyze = async (t, opts, deps) => {
    analyzed.push({ t, opts, deps });
    return { ceTaskId: "ce1", ok: true };
  };
  const sonar = {
    async waitForTask(id) { calls.push(`wait ${id}`); },
    async componentMeasures() {
      return { component: { measures: [
        { metric: "coverage", value: "98.7" },
        { metric: "uncovered_lines", value: "20" },
      ] } };
    },
  };
  try {
    const result = await analyzeTarget(target, { run, token: "t", sonar, analyze });
    assert.deepEqual(result, {
      target: "chancejs",
      coverage: "98.7",
      uncoveredLines: "20",
      ceTaskId: "ce1",
      ok: true,
    });
    assert.equal(analyzed.length, 1);
    assert.equal(analyzed[0].opts.pullRequest, undefined);
    assert.equal(analyzed[0].deps.token, "t");
    assert.ok(calls.includes("wait ce1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
