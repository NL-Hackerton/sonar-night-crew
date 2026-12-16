import { spawn } from "node:child_process";

/**
 * Run a command and collect its output. Never throws on a non-zero exit code;
 * resolves `{ code, stdout, stderr, timedOut }`. On timeout the whole process
 * group is killed so no grandchildren are left behind.
 */
export function run(cmd, args, { cwd, env, timeoutMs, input } = {}) {
  return new Promise((resolvePromise) => {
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
