import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROLE_WIDTH = 10;

const SECRET_ENV_NAMES = [
  "SONAR_TOKEN",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
];

const TOKEN_PREFIX_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]+/g,
  /\bgsk_[A-Za-z0-9_-]+/g,
  /\bghp_[A-Za-z0-9]+/g,
  /\bgho_[A-Za-z0-9]+/g,
  /\bglpat-[A-Za-z0-9_-]+/g,
];

/** The exact secret values this process knows, from the named environment variables. */
export function collectSecretValues(env = process.env) {
  return SECRET_ENV_NAMES
    .map((name) => env?.[name])
    .filter((value) => typeof value === "string" && value.length > 0);
}

/** Replace exact secret values and known token prefixes with [REDACTED]. */
export function redact(text, secrets = collectSecretValues()) {
  if (typeof text !== "string") return text;
  let result = text;
  for (const secret of secrets) {
    if (secret.length > 0) result = result.split(secret).join("[REDACTED]");
  }
  for (const pattern of TOKEN_PREFIX_PATTERNS) {
    result = result.replace(pattern, "[REDACTED]");
  }
  return result;
}

/** Maximum length of a one-line error message kept in the log and ledger. */
export const ERROR_MESSAGE_LIMIT = 300;

/** Maximum length of a command's full stderr kept in the JSONL log only. */
export const STDERR_LIMIT = 4000;

/** Cut text to `limit` characters without adding an ellipsis. */
export function truncate(text, limit = ERROR_MESSAGE_LIMIT) {
  const value = String(text ?? "");
  return value.length > limit ? value.slice(0, limit) : value;
}

/** The first non-blank trimmed line of text, or "" when there is none. */
export function firstMeaningfulLine(text) {
  for (const line of String(text ?? "").split("\n")) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

function redactValue(value, secrets) {
  if (typeof value === "string") return redact(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, secrets));
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = redactValue(entry, secrets);
    return out;
  }
  return value;
}

function padRole(role) {
  return String(role).padEnd(ROLE_WIDTH);
}

function formatTime(date) {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export class ShiftLogger {
  constructor({
    runsDir = resolve(ROOT, "runs"),
    shiftId,
    now = () => new Date(),
    stdout = process.stdout,
    env = process.env,
  } = {}) {
    if (typeof shiftId !== "string" || shiftId.length === 0) {
      throw new Error("shiftId is required");
    }
    this.runsDir = runsDir;
    this.shiftId = shiftId;
    this.now = now;
    this.stdout = stdout;
    this.secrets = collectSecretValues(env);
    this.logPath = resolve(runsDir, `${shiftId}.log`);
    this.jsonlPath = resolve(runsDir, `${shiftId}.jsonl`);
  }

  #record(date, role, event, data) {
    return redactValue({
      ts: date.toISOString(),
      shiftId: this.shiftId,
      role,
      event,
      ...data,
    }, this.secrets);
  }

  #human(date, role, event) {
    const textLine = `${formatTime(date)}  ${padRole(role)}  ${redact(String(event ?? ""), this.secrets)}`;
    this.#append(this.logPath, `${textLine}\n`);
    if (this.stdout && typeof this.stdout.write === "function") {
      this.stdout.write(`${textLine}\n`);
    }
    return textLine;
  }

  log(role, event, data = {}) {
    const date = new Date(this.now());
    const record = this.#record(date, role, event, data);
    this.#append(this.jsonlPath, `${JSON.stringify(record)}\n`);
    this.#human(date, role, event);
    return record;
  }

  /** Write only the JSONL record: no human-readable line and no stdout echo. */
  jsonl(role, event, data = {}) {
    const date = new Date(this.now());
    const record = this.#record(date, role, event, data);
    this.#append(this.jsonlPath, `${JSON.stringify(record)}\n`);
    return record;
  }

  #append(file, data) {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, data);
  }
}
