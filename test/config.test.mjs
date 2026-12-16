import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig, loadConfig } from "../src/config.mjs";

function validConfig() {
  return {
    targets: [
      {
        name: "big-js",
        repo: "NL-Hackerton/big.js",
        cloneDir: "state/targets/big-js",
        sonarProjectKey: "nightshift-crew_big-js",
        sources: "big.js",
        tests: "test",
        testCommand: "node ./test/runner.js",
        buildCommand: null,
        constraints: "ECMAScript 3 only",
      },
    ],
    shift: {
      shiftLengthMinutes: 390,
      patrolIntervalMinutes: 30,
      tirionTimeoutSeconds: 900,
      budgetUSD: 3,
    },
  };
}

test("validateConfig accepts a valid config", () => {
  const result = validateConfig(validConfig());
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.config.targets[0].name, "big-js");
});

test("validateConfig rejects empty targets", () => {
  const result = validateConfig({
    targets: [],
    shift: {
      shiftLengthMinutes: 1,
      patrolIntervalMinutes: 1,
      tirionTimeoutSeconds: 1,
      budgetUSD: 0,
    },
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("targets")));
});

test("validateConfig rejects missing target fields", () => {
  const config = validConfig();
  delete config.targets[0].sonarProjectKey;
  const result = validateConfig(config);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("targets[0].sonarProjectKey")));
});

test("validateConfig rejects bad shift numbers", () => {
  const config = validConfig();
  config.shift.shiftLengthMinutes = 0;
  config.shift.budgetUSD = -1;
  const result = validateConfig(config);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("shift.shiftLengthMinutes")));
  assert.ok(result.errors.some((e) => e.includes("shift.budgetUSD")));
});

test("loadConfig reads and validates a file", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-config-"));
  const file = join(dir, "crew.config.json");
  writeFileSync(file, JSON.stringify(validConfig()));
  try {
    const config = loadConfig(file);
    assert.equal(config.targets.length, 1);
    assert.equal(config.shift.budgetUSD, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig throws on invalid JSON and invalid config", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-config-"));
  const badJson = join(dir, "bad.json");
  const badConfig = join(dir, "bad-config.json");
  writeFileSync(badJson, "{ not json");
  writeFileSync(badConfig, JSON.stringify({ targets: [] }));
  try {
    assert.throws(() => loadConfig(badJson), /Invalid JSON/);
    assert.throws(() => loadConfig(badConfig), /Invalid config/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
