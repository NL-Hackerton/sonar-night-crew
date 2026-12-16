import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { validateConfig, loadConfig, DEFAULT_TOOL_DIRS } from "../src/config.mjs";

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

test("loadConfig resolves every target cloneDir to an absolute path", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-config-"));
  const file = join(dir, "crew.config.json");
  writeFileSync(file, JSON.stringify(validConfig()));
  try {
    const config = loadConfig(file);
    assert.ok(isAbsolute(config.targets[0].cloneDir));
    assert.match(config.targets[0].cloneDir, /state[/\\]targets[/\\]big-js$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateConfig accepts allowList and alwaysHuman arrays", () => {
  const config = validConfig();
  config.targets[0].allowList = ["javascript:S7767"];
  config.targets[0].alwaysHuman = ["javascript:S6534"];
  const result = validateConfig(config);
  assert.equal(result.ok, true);
  assert.deepEqual(result.config.targets[0].allowList, ["javascript:S7767"]);
});

test("validateConfig accepts skipRules with a reason", () => {
  const config = validConfig();
  config.targets[0].skipRules = ["javascript:S7767"];
  config.targets[0].skipRulesReason = "ES3 only";
  assert.equal(validateConfig(config).ok, true);
  assert.deepEqual(validateConfig(config).config.targets[0].skipRules, ["javascript:S7767"]);
});

test("validateConfig accepts humanWhen entries", () => {
  const config = validConfig();
  config.targets[0].humanWhen = [
    { rule: "javascript:S7773", messageIncludes: ["isNaN", "isFinite"], reason: "coercion change" },
  ];
  assert.equal(validateConfig(config).ok, true);
  assert.deepEqual(validateConfig(config).config.targets[0].humanWhen, config.targets[0].humanWhen);
});

test("validateConfig rejects malformed humanWhen entries", () => {
  const missingReason = validConfig();
  missingReason.targets[0].humanWhen = [{ rule: "javascript:S7773", messageIncludes: ["isNaN"] }];
  assert.equal(validateConfig(missingReason).ok, false);
  assert.ok(validateConfig(missingReason).errors.some((e) => e.includes("humanWhen[0].reason")));

  const emptyIncludes = validConfig();
  emptyIncludes.targets[0].humanWhen = [{ rule: "javascript:S7773", messageIncludes: [], reason: "x" }];
  assert.equal(validateConfig(emptyIncludes).ok, false);
  assert.ok(validateConfig(emptyIncludes).errors.some((e) => e.includes("humanWhen[0].messageIncludes")));
});

test("validateConfig rejects skipRules without a reason or with a malformed list", () => {
  const config = validConfig();
  config.targets[0].skipRules = ["javascript:S7767"];
  assert.equal(validateConfig(config).ok, false);
  assert.ok(validateConfig(config).errors.some((e) => e.includes("skipRulesReason")));

  const bad = validConfig();
  bad.targets[0].skipRules = [""];
  assert.equal(validateConfig(bad).ok, false);
  assert.ok(validateConfig(bad).errors.some((e) => e.includes("skipRules")));
});

test("validateConfig accepts optional installCommand and coverageCommand", () => {
  const config = validConfig();
  config.targets[0].installCommand = "npm ci";
  config.targets[0].coverageCommand = "npx --yes c8 --reporter=lcov npx ava";
  assert.equal(validateConfig(config).ok, true);
  assert.equal(validateConfig(config).config.targets[0].installCommand, "npm ci");
});

test("validateConfig accepts a tirionModel and rejects a malformed one", () => {
  const config = validConfig();
  config.shift.tirionModel = "deepseek-v4-flash";
  assert.equal(validateConfig(config).ok, true);
  assert.equal(validateConfig(config).config.shift.tirionModel, "deepseek-v4-flash");

  const bad = validConfig();
  bad.shift.tirionModel = "";
  const result = validateConfig(bad);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("shift.tirionModel")));
});

test("validateConfig rejects a bad coverageItemsPerTarget", () => {
  const config = validConfig();
  config.shift.coverageItemsPerTarget = 0;
  assert.equal(validateConfig(config).ok, false);
  assert.ok(validateConfig(config).errors.some((e) => e.includes("coverageItemsPerTarget")));
});

test("validateConfig accepts minMinutesBetweenFixes and rejects a negative one", () => {
  const config = validConfig();
  config.shift.minMinutesBetweenFixes = 6;
  assert.equal(validateConfig(config).ok, true);

  const bad = validConfig();
  bad.shift.minMinutesBetweenFixes = -1;
  assert.equal(validateConfig(bad).ok, false);
  assert.ok(validateConfig(bad).errors.some((e) => e.includes("minMinutesBetweenFixes")));
});

test("validateConfig rejects malformed allowList and alwaysHuman", () => {
  const config = validConfig();
  config.targets[0].allowList = "javascript:S7767";
  assert.equal(validateConfig(config).ok, false);

  const config2 = validConfig();
  config2.targets[0].alwaysHuman = [""];
  const result = validateConfig(config2);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("targets[0].alwaysHuman")));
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

test("validateConfig accepts an explicit toolDirs array", () => {
  const config = validConfig();
  config.toolDirs = ["/opt/homebrew/bin", "~/.local/bin"];
  assert.equal(validateConfig(config).ok, true);
});

test("validateConfig rejects malformed toolDirs", () => {
  const badType = validConfig();
  badType.toolDirs = "/opt/homebrew/bin";
  assert.equal(validateConfig(badType).ok, false);

  const badEntry = validConfig();
  badEntry.toolDirs = ["/opt/homebrew/bin", ""];
  const result = validateConfig(badEntry);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("toolDirs")));
});

test("loadConfig applies the default toolDirs when absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-config-"));
  const file = join(dir, "crew.config.json");
  writeFileSync(file, JSON.stringify(validConfig()));
  try {
    assert.deepEqual(loadConfig(file).toolDirs, DEFAULT_TOOL_DIRS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig keeps an explicit toolDirs array", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-config-"));
  const file = join(dir, "crew.config.json");
  const config = validConfig();
  config.toolDirs = ["/custom/tools"];
  writeFileSync(file, JSON.stringify(config));
  try {
    assert.deepEqual(loadConfig(file).toolDirs, ["/custom/tools"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
