import { spawn } from "node:child_process";

/**
 * The only executables the crew may run. The crew builds every argument
 * itself; model output travels through stdin or files, never as an argument.
 */
export const ALLOWED_COMMANDS = new Set(["git", "gh", "npx", "npm", "node", "tirion"]);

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
    if (modelArgs) {
      for (const arg of args ?? []) {
        if (typeof arg === "string" && arg.startsWith("-")) {
          resolvePromise(rejection(`model-supplied argument must not start with "-": ${arg}`));
          return;
        }
      }
    }

    const detached = process.platform !== "win32";
    const child = spawn(cmd, args, {
      cwd,
      env,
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
