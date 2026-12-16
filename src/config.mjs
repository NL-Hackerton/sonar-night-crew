import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_CONFIG_PATH = resolve(ROOT, "crew.config.json");

/** Tool directories prepended to the fixed PATH (a leading `~` expands to the home directory). */
export const DEFAULT_TOOL_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "~/.local/bin"];

const TARGET_STRING_FIELDS = [
  "name",
  "repo",
  "cloneDir",
  "sonarProjectKey",
  "sources",
  "tests",
  "testCommand",
  "constraints",
];

const TARGET_STRING_ARRAY_FIELDS = ["allowList", "alwaysHuman", "skipRules"];

const TARGET_OPTIONAL_STRING_FIELDS = ["buildCommand", "installCommand", "coverageCommand"];

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Pure validation: returns { ok, errors, config }. `config` is the input when
 * valid, otherwise null.
 */
export function validateConfig(config) {
  const errors = [];

  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    return { ok: false, errors: ["config must be an object"], config: null };
  }

  const { targets, shift } = config;

  if (!Array.isArray(targets) || targets.length === 0) {
    errors.push("targets must be a non-empty array");
  } else {
    targets.forEach((target, index) => {
      const prefix = `targets[${index}]`;
      if (typeof target !== "object" || target === null || Array.isArray(target)) {
        errors.push(`${prefix} must be an object`);
        return;
      }
      for (const field of TARGET_STRING_FIELDS) {
        if (!isNonEmptyString(target[field])) {
          errors.push(`${prefix}.${field} must be a non-empty string`);
        }
      }
      for (const field of TARGET_OPTIONAL_STRING_FIELDS) {
        const value = target[field];
        if (value !== undefined && value !== null && !isNonEmptyString(value)) {
          errors.push(`${prefix}.${field} must be a non-empty string or null`);
        }
      }
      for (const field of TARGET_STRING_ARRAY_FIELDS) {
        const value = target[field];
        if (value === undefined) continue;
        if (!Array.isArray(value) || value.some((item) => !isNonEmptyString(item))) {
          errors.push(`${prefix}.${field} must be an array of non-empty strings`);
        }
      }
      if (
        Array.isArray(target.skipRules) &&
        target.skipRules.length > 0 &&
        !isNonEmptyString(target.skipRulesReason)
      ) {
        errors.push(`${prefix}.skipRulesReason must be a non-empty string when skipRules is set`);
      }
      if (target.humanWhen !== undefined) {
        if (!Array.isArray(target.humanWhen)) {
          errors.push(`${prefix}.humanWhen must be an array`);
        } else {
          target.humanWhen.forEach((entry, entryIndex) => {
            const p = `${prefix}.humanWhen[${entryIndex}]`;
            if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
              errors.push(`${p} must be an object`);
              return;
            }
            if (!isNonEmptyString(entry.rule)) {
              errors.push(`${p}.rule must be a non-empty string`);
            }
            if (
              !Array.isArray(entry.messageIncludes) ||
              entry.messageIncludes.length === 0 ||
              entry.messageIncludes.some((item) => !isNonEmptyString(item))
            ) {
              errors.push(`${p}.messageIncludes must be a non-empty array of non-empty strings`);
            }
            if (!isNonEmptyString(entry.reason)) {
              errors.push(`${p}.reason must be a non-empty string`);
            }
          });
        }
      }
    });
  }

  if (typeof shift !== "object" || shift === null || Array.isArray(shift)) {
    errors.push("shift must be an object");
  } else {
    for (const [field, minimum] of [
      ["shiftLengthMinutes", 1],
      ["patrolIntervalMinutes", 1],
      ["tirionTimeoutSeconds", 1],
    ]) {
      const value = shift[field];
      if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
        errors.push(`shift.${field} must be a number >= ${minimum}`);
      }
    }
    const budget = shift.budgetUSD;
    if (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0) {
      errors.push("shift.budgetUSD must be a number >= 0");
    }
    if (
      shift.minMinutesBetweenFixes !== undefined &&
      (typeof shift.minMinutesBetweenFixes !== "number" ||
        !Number.isFinite(shift.minMinutesBetweenFixes) ||
        shift.minMinutesBetweenFixes < 0)
    ) {
      errors.push("shift.minMinutesBetweenFixes must be a number >= 0");
    }
    if (
      shift.tirionModel !== undefined &&
      !isNonEmptyString(shift.tirionModel)
    ) {
      errors.push("shift.tirionModel must be a non-empty string");
    }
    if (
      shift.coverageItemsPerTarget !== undefined &&
      (!Number.isInteger(shift.coverageItemsPerTarget) || shift.coverageItemsPerTarget < 1)
    ) {
      errors.push("shift.coverageItemsPerTarget must be a positive integer");
    }
  }

  if (
    config.toolDirs !== undefined &&
    (!Array.isArray(config.toolDirs) || config.toolDirs.some((dir) => !isNonEmptyString(dir)))
  ) {
    errors.push("toolDirs must be an array of non-empty strings");
  }

  return { ok: errors.length === 0, errors, config: errors.length === 0 ? config : null };
}

/** Resolve one target clone directory to an absolute path under the crew repository root. */
export function resolveTargetCloneDir(cloneDir) {
  return resolve(ROOT, cloneDir);
}

/** Return a copy of the config with every target's cloneDir resolved to an absolute path. */
export function resolveTargetPaths(config) {
  return {
    ...config,
    targets: (config.targets ?? []).map((target) => ({
      ...target,
      cloneDir: resolveTargetCloneDir(target.cloneDir),
    })),
  };
}

/** Read, parse and validate a crew.config.json file, returning it or throwing. */
export function loadConfig(path = DEFAULT_CONFIG_PATH) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`Cannot read config ${path}: ${error.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${error.message}`);
  }

  const result = validateConfig(parsed);
  if (!result.ok) {
    throw new Error(`Invalid config ${path}: ${result.errors.join("; ")}`);
  }
  return resolveTargetPaths({ ...result.config, toolDirs: result.config.toolDirs ?? DEFAULT_TOOL_DIRS });
}
