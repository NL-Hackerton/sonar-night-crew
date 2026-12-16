import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROLE_WIDTH = 10;

const TOKEN_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]+/g,
  /\bgsk_[A-Za-z0-9_-]+/g,
  /\bghp_[A-Za-z0-9]+/g,
  /\bglpat-[A-Za-z0-9_-]+/g,
  /[0-9a-f]{40}/gi,
];

/** Replace anything that looks like a secret token with [REDACTED]. */
export function redact(text) {
  if (typeof text !== "string") return text;
  let result = text;
  for (const pattern of TOKEN_PATTERNS) {
    result = result.replace(pattern, "[REDACTED]");
  }
  return result;
}

function redactValue(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = redactValue(entry);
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
  } = {}) {
    if (typeof shiftId !== "string" || shiftId.length === 0) {
      throw new Error("shiftId is required");
    }
    this.runsDir = runsDir;
    this.shiftId = shiftId;
    this.now = now;
    this.stdout = stdout;
    this.logPath = resolve(runsDir, `${shiftId}.log`);
    this.jsonlPath = resolve(runsDir, `${shiftId}.jsonl`);
  }

  log(role, event, data = {}) {
    const date = new Date(this.now());
    const record = redactValue({
      ts: date.toISOString(),
      shiftId: this.shiftId,
      role,
      event,
      ...data,
    });
    const textLine = `${formatTime(date)}  ${padRole(role)}  ${redact(String(event ?? ""))}`;

    this.#append(this.logPath, `${textLine}\n`);
    this.#append(this.jsonlPath, `${JSON.stringify(record)}\n`);
    if (this.stdout && typeof this.stdout.write === "function") {
      this.stdout.write(`${textLine}\n`);
    }
    return record;
  }

  #append(file, data) {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, data);
  }
}
