import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_ENV_PATH = resolve(ROOT, ".env");

function unquote(value) {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Load a dotenv-style file into `process.env` without overriding existing
 * values. Returns the number of variables set.
 */
export function loadEnv({ path = DEFAULT_ENV_PATH } = {}) {
  if (!existsSync(path)) return 0;

  let count = 0;
  const content = readFileSync(path, "utf8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;

    const key = trimmed.slice(0, eq).trim();
    if (key === "") continue;

    if (process.env[key] !== undefined) continue;

    process.env[key] = unquote(trimmed.slice(eq + 1).trim());
    count += 1;
  }
  return count;
}

/**
 * Require the named environment variables, throwing a clear error listing the
 * missing (unset or empty) ones. Returns an object mapping name -> value.
 */
export function requireEnv(names) {
  const missing = names.filter(
    (name) => process.env[name] === undefined || process.env[name] === "",
  );
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}`,
    );
  }

  const result = {};
  for (const name of names) result[name] = process.env[name];
  return result;
}
