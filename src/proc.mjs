import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, dirname } from "node:path";
import { DEFAULT_TOOL_DIRS } from "./config.mjs";

/**
 * The only executables the crew may run. The crew builds every argument
 * itself; model output travels through stdin or files, never as an argument.
 */
export const ALLOWED_COMMANDS = new Set(["git", "gh", "npx", "npm", "node", "tirion"]);

/** The system directories appended after the configured tool directories. */
const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** Expand a leading `~` (or `~/`) in each tool directory to the home directory. */
export function expandToolDirs(toolDirs = DEFAULT_TOOL_DIRS) {
  const home = homedir();
  return toolDirs.map((dir) => {
    if (dir === "~") return home;
    if (dir.startsWith("~/")) return home + dir.slice(1);
    return dir;
  });
}

/**
 * The `PATH` child processes run with: the directory of the running Node binary,
 * the configured tool directories, then the standard system directories. It never
 * uses the inherited `PATH`, so a writable directory on the parent's path cannot
 * swap in an attacker-controlled binary (javascript:S4036, jssecurity:S8705).
 */
export function buildPath(toolDirs = DEFAULT_TOOL_DIRS) {
  return [dirname(process.execPath), ...expandToolDirs(toolDirs), ...SYSTEM_DIRS].join(delimiter);
}

/**
 * Environment for a child process: a fixed `PATH`, a `HOME` (npm, npx, git and
 * gh all need it), an English locale and any extra variables such as
 * `SONAR_TOKEN`. The extra variables cannot weaken `PATH` back to an inherited
 * value or change the locale.
 */
export function safeEnv(extra = {}, toolDirs = DEFAULT_TOOL_DIRS) {
  return {
    ...extra,
    HOME: extra.HOME ?? homedir(),
    PATH: buildPath(toolDirs),
    LC_ALL: "C",
    LANG: "C",
  };
}

/**
 * Parse a configured command string into a sequence of executable/argument steps.
 * Commands are space-separated with no shell features (no quotes, globs, variables
 * or redirection); `&&` separates steps that run in sequence.
 */
export function parseCommand(command) {
  if (typeof command !== "string" || command.trim() === "") {
    throw new Error("command must be a non-empty string");
  }
  return command
    .split("&&")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => {
      const tokens = part.split(/\s+/).filter((token) => token !== "");
      return { cmd: tokens[0], args: tokens.slice(1) };
    });
}

/**
 * Run each step of a configured command in sequence with the injected runner,
 * stopping at the first non-zero exit code. Returns that result, or the last
 * (successful) one when every step exits zero.
 */
export async function runCommandSequence(runFn, command, options = {}) {
  const steps = parseCommand(command);
  let last = { code: 0, stdout: "", stderr: "" };
  for (const step of steps) {
    last = await runFn(step.cmd, step.args, options);
    if (last.code !== 0) return last;
  }
  return last;
}

function rejection(message) {
  return { code: null, stdout: "", stderr: message, timedOut: false, error: message };
}

/**
 * Bind `toolDirs` so every spawned command uses the one PATH without each call
 * site repeating the configuration.
 */
export function runWithToolDirs(toolDirs = DEFAULT_TOOL_DIRS) {
  return (cmd, args, options = {}) => run(cmd, args, { ...options, toolDirs });
}

/**
 * Run a command and collect its output. Never throws on a non-zero exit code;
 * resolves `{ code, stdout, stderr, timedOut }`. On timeout the whole process
 * group is killed so no grandchildren are left behind.
 *
 * `cmd` must be one of the allow-listed executables. When `modelArgs` is true,
 * every argument is treated as model-supplied data, and an argument that starts
 * with `-` is rejected so a model cannot inject extra CLI flags.
 */
export function run(cmd, args, { cwd, env, timeoutMs, input, modelArgs = false, toolDirs = DEFAULT_TOOL_DIRS } = {}) {
  return new Promise((resolvePromise) => {
    if (!ALLOWED_COMMANDS.has(cmd)) {
      resolvePromise(rejection(`command not allowed: ${cmd}`));
      return;
    }
    const argv = [];
    for (const arg of args ?? []) {
      if (typeof arg !== "string" || !/^[\t\n\x20-\x7E]*$/.test(arg)) {
        resolvePromise(rejection(`argument must be a plain text string: ${String(arg)}`));
        return;
      }
      if (modelArgs && !/^[^\s-][^\s]*$/.test(arg)) {
        resolvePromise(rejection(`model-supplied argument must not start with "-" and must be a single value: ${arg}`));
        return;
      }
      argv.push(arg);
    }

    const path = buildPath(toolDirs);
    const detached = process.platform !== "win32";
    const child = spawn(cmd, argv, {
      cwd,
      env: safeEnv(env, toolDirs),
      stdio: ["pipe", "pipe", "pipe"],
      detached,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    if (typeof timeoutMs === "number" && timeoutMs >= 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          if (detached && child.pid) {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          child.kill("SIGKILL");
        }
      }, timeoutMs);
    }

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.on("error", () => {});

    child.on("error", (error) => {
      if (error.code === "ENOENT") {
        const message = `could not spawn ${cmd}: ${error.message} (searched PATH: ${path})`;
        finish({ code: null, stdout, stderr: message, timedOut, error: message });
        return;
      }
      finish({ code: null, stdout, stderr, timedOut, error: error.message });
    });

    child.on("close", (code) => {
      finish({ code, stdout, stderr, timedOut });
    });

    if (input !== undefined && input !== null) child.stdin.write(input);
    child.stdin.end();
  });
}
