import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
} from "@future-agi/omega-core";
import { DEFAULT_TOOL_DIRS } from "./config.mjs";
import { buildPath } from "./proc.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const TIRION_PROFILE_ID = "tirion";
export const DEFAULT_TIRION_MODEL = "deepseek-v4-pro";
export const TIRION_RETRY_EXIT_CODE = 75;
export const DEFAULT_TIRION_STORE_PATH = resolve(ROOT, "state", "tirion-sessions.json");

function requirePositiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

/**
 * CLI arguments for `tirion --prompt - --format result-json ...`. The task
 * string is written to stdin (hence `--prompt -`); the MCP config path is
 * passed as a `@file` argument.
 */
export function tirionArgs({ timeoutSec, mcpConfigPath, model = DEFAULT_TIRION_MODEL } = {}) {
  requirePositiveInteger(timeoutSec, "timeoutSec");
  if (typeof mcpConfigPath !== "string" || mcpConfigPath.trim() === "") {
    throw new Error("mcpConfigPath is required");
  }
  if (typeof model !== "string" || model.trim() === "") {
    throw new Error("model is required");
  }
  return [
    "--prompt", "-",
    "--format", "result-json",
    "--timeout", String(timeoutSec),
    "--access", "workspace",
    "--allow-network",
    "--build-provider-profile", "deepseek",
    "--build-base-model", model,
    "--mcp-config", `@${mcpConfigPath}`,
  ];
}

/**
 * The host environment names Tirion gets: `HOME` always, plus `TIRION_HOME`,
 * `SONAR_TOKEN` and `DEEPSEEK_API_KEY` when set. `PATH` is not copied from the
 * host; the sandbox sets it from the configured tool directories. The Sonar token
 * reaches the worker only so the hosted SonarQube MCP server can authenticate, and
 * the DeepSeek key reaches it so `--build-provider-profile deepseek` can sign in.
 * Neither is ever logged. The sandbox copies these by name with
 * `inheritEnv: false`, so nothing else leaks in.
 */
export function tirionEnvNames(env = process.env) {
  const names = ["HOME"];
  for (const name of ["TIRION_HOME", "SONAR_TOKEN", "DEEPSEEK_API_KEY"]) {
    if (env && typeof env[name] === "string" && env[name] !== "") {
      names.push(name);
    }
  }
  return names;
}

/** Shell subagent profile that launches the Tirion CLI worker. */
export function tirionProfile({ timeoutSec, mcpConfigPath, model = DEFAULT_TIRION_MODEL } = {}) {
  return createShellSubagentProfile({
    id: TIRION_PROFILE_ID,
    name: "Tirion CLI worker",
    command: "tirion",
    args: tirionArgs({ timeoutSec, mcpConfigPath, model }),
    timeoutMs: requirePositiveInteger(timeoutSec, "timeoutSec") * 1000,
  });
}

/** Sandbox policy rooted at the target worktree, passing no inherited environment. */
export function tirionSandboxPolicy({ cwd, env = process.env, toolDirs = DEFAULT_TOOL_DIRS } = {}) {
  if (typeof cwd !== "string" || cwd.length === 0) {
    throw new Error("cwd is required");
  }
  return {
    mode: "local",
    root: resolve(cwd),
    inheritEnv: false,
    env: { PATH: buildPath(toolDirs), LC_ALL: "C", LANG: "C" },
    secretEnv: tirionEnvNames(env),
  };
}

/** Local sandbox rooted at the target worktree with the configured tool PATH. */
export function tirionSandbox(options = {}) {
  return new LocalSandbox(tirionSandboxPolicy(options));
}

function issueLocation(issue) {
  const file = issue?.file ?? issue?.component;
  if (typeof file !== "string" || file === "") return "";
  const line = issue?.line ?? issue?.textRange?.startLine;
  return line !== undefined && line !== null ? `${file}:${line}` : file;
}

/**
 * Prompt for fixing exactly one SonarQube issue: its key, rule key and name,
 * message, file:line, the code excerpt, the triage instruction and the target
 * constraints. The change stays minimal and the crew commits.
 */
export function issuePrompt({ target, issue, rule, excerpt, instruction } = {}) {
  const name = target?.name ?? "the target";
  const lines = [
    `Fix exactly this SonarQube issue in the ${name} repository.`,
    "",
    `Issue key: ${issue?.key ?? ""}`,
    `Rule: ${rule?.key ?? ""}${rule?.name ? ` (${rule?.name})` : ""}`,
    `Message: ${issue?.message ?? ""}`,
    `Location: ${issueLocation(issue)}`,
  ];
  if (excerpt) lines.push("", "Code excerpt:", String(excerpt));
  if (instruction) lines.push("", "Instruction:", String(instruction));
  if (target?.constraints) {
    lines.push("", `Target constraints: ${target.constraints}`);
  }
  if (target?.testCommand) {
    lines.push("", `Run the target's tests with: ${target.testCommand}`);
  }
  lines.push(
    "",
    "Requirements:",
    "- Fix exactly this issue and keep the change minimal.",
    "- Do not touch unrelated code.",
    "- Do not change public behaviour.",
    "- Read the rule with the SonarQube MCP tools if you need its details",
    "  (mcp__sonarqube__show_rule and mcp__sonarqube__search_sonar_issues_in_projects).",
    "- Never change the issue status.",
    "- Commit nothing: the crew commits.",
  );
  return lines.join("\n");
}

/**
 * Prompt for adding tests only (no source edits) that exercise the listed
 * uncovered lines through the public API, in the target's existing test style.
 */
export function coveragePrompt({ target, file, uncoveredLines, constraints } = {}) {
  const name = target?.name ?? "the target";
  const lines = [
    `Add tests only (no source edits) for the ${name} repository.`,
    `Exercise the uncovered lines of ${file ?? "the file"} through the public API,`,
    "following the target's existing test style.",
  ];
  if (Array.isArray(uncoveredLines) && uncoveredLines.length > 0) {
    lines.push("", `Uncovered lines: ${uncoveredLines.join(", ")}`);
  }
  const targetConstraints = constraints ?? target?.constraints;
  if (targetConstraints) lines.push("", `Target constraints: ${targetConstraints}`);
  if (target?.testCommand) {
    lines.push("", `Run the target's tests with: ${target.testCommand}`);
  }
  lines.push(
    "",
    "Do not edit source files. Do not change public behaviour.",
    "Commit nothing: the crew commits.",
  );
  return lines.join("\n");
}

/**
 * Prompt for the single rework pass: the previous attempt failed, so fix only
 * the reported failure (test output tail and/or new SonarQube issues).
 */
export function reworkPrompt({ previousPrompt, failure } = {}) {
  const lines = [
    "Your previous attempt to fix this issue failed. Fix only the failure described below.",
  ];
  if (previousPrompt) lines.push("", "Previous prompt:", String(previousPrompt));
  if (failure) lines.push("", "Failure:", String(failure));
  lines.push(
    "",
    "Keep the change minimal, do not touch unrelated code, and do not change public behaviour.",
    "Commit nothing: the crew commits.",
  );
  return lines.join("\n");
}

/** Find the first `{...}` object in `text`, tracking strings and nesting. */
function extractJsonObject(text) {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Parse Tirion's result JSON, tolerating any junk before it. Returns null when
 * no JSON object parses. Cost prefers `usage.turn.estimated_usd_micros` and
 * falls back to `usage.session.estimated_usd_micros`.
 */
export function parseTirionResult(stdout) {
  if (typeof stdout !== "string") return null;
  const jsonText = extractJsonObject(stdout);
  if (jsonText === null) return null;
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;

  const outcome = data.outcome ?? {};
  const usage = data.usage ?? {};
  const turn = usage.turn ?? {};
  const session = usage.session ?? {};
  const micros =
    typeof turn.estimated_usd_micros === "number"
      ? turn.estimated_usd_micros
      : typeof session.estimated_usd_micros === "number"
        ? session.estimated_usd_micros
        : 0;

  return {
    status: typeof outcome.status === "string" ? outcome.status : undefined,
    sessionId: typeof data.session_id === "string" ? data.session_id : undefined,
    finalText: typeof data.final_text === "string" ? data.final_text : "",
    usd: micros / 1e6,
  };
}

/**
 * Run one Tirion task as a recorded Omega subagent session and parse its result.
 * `deps` supplies the MCP config path and, in tests, fakes for the supervisor,
 * profile, sandbox, store path, model and environment.
 */
export async function runTirion({ cwd, task, timeoutSec }, deps = {}) {
  if (typeof cwd !== "string" || cwd.length === 0) throw new Error("cwd is required");
  if (typeof task !== "string" || task.length === 0) throw new Error("task is required");
  requirePositiveInteger(timeoutSec, "timeoutSec");

  const mcpConfigPath = deps.mcpConfigPath;
  if (typeof mcpConfigPath !== "string" || mcpConfigPath.length === 0) {
    throw new Error("deps.mcpConfigPath is required");
  }
  const model = deps.model ?? DEFAULT_TIRION_MODEL;
  const env = deps.env ?? process.env;
  const cwdPath = resolve(cwd);

  const supervisor =
    deps.supervisor ??
    new SubagentSupervisor({
      store: new FileSubagentSessionStore(deps.storePath ?? DEFAULT_TIRION_STORE_PATH),
    });
  const profile = deps.profile ?? tirionProfile({ timeoutSec, mcpConfigPath, model });
  const sandbox = deps.sandbox ?? tirionSandbox({ cwd: cwdPath, env, toolDirs: deps.toolDirs });

  try {
    const session = await supervisor.start({ task, profile, sandbox, cwd: cwdPath });
    const record = await supervisor.wait(session.id);
    const stdout = record.result?.stdout ?? "";
    const stderr = record.result?.stderr ?? "";
    const parsed = parseTirionResult(stdout);
    const exitCode = record.result?.exitCode;
    return {
      status: parsed?.status,
      sessionId: parsed?.sessionId,
      usd: parsed?.usd ?? 0,
      finalText: parsed?.finalText ?? "",
      exitCode,
      retryable: exitCode === TIRION_RETRY_EXIT_CODE,
      stdout,
      stderr,
    };
  } finally {
    supervisor.dispose?.();
  }
}
