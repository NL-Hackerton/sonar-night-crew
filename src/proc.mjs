import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, dirname } from "node:path";

/**
 * The only executables the crew may run. The crew builds every argument
 * itself; model output travels through stdin or files, never as an argument.
 */
export const ALLOWED_COMMANDS = new Set(["git", "gh", "npx", "npm", "node", "tirion"]);

/**
 * The `PATH` child processes run with: the directory of the running Node binary
 * plus the standard system directories. It never uses the inherited `PATH`, so
 * a writable directory on the parent's path cannot swap in an attacker-controlled
 * binary (javascript:S4036, jssecurity:S8705).
 */
export const FIXED_PATH = [
  dirname(process.execPath),
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
].join(delimiter);

/**
 * Environment for a child process: a fixed `PATH`, a `HOME` (npm, npx, git and
 * gh all need it) and any extra variables such as `SONAR_TOKEN`. The extra
 * variables cannot weaken `PATH` back to an inherited value.
 */
export function safeEnv(extra = {}) {
  return { ...extra, HOME: extra.HOME ?? homedir(), PATH: FIXED_PATH };
}

function rejection(message) {
  return { code: null, stdout: "", stderr: message, timedOut: false, error: message };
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
export function run(cmd, args, { cwd, env, timeoutMs, input, modelArgs = false } = {}) {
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

    const detached = process.platform !== "win32";
    const child = spawn(cmd, argv, {
      cwd,
      env: safeEnv(env),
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
      finish({ code: null, stdout, stderr, timedOut, error: error.message });
    });

    child.on("close", (code) => {
      finish({ code, stdout, stderr, timedOut });
    });

    if (input !== undefined && input !== null) child.stdin.write(input);
    child.stdin.end();
  });
}
