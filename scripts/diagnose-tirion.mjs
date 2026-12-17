import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_TOOL_DIRS, loadConfig } from "../src/config.mjs";
import { loadEnv, requireEnv } from "../src/env.mjs";
import { ensureClone } from "../src/git.mjs";
import { redact } from "../src/log.mjs";
import { safeEnv } from "../src/proc.mjs";
import { lastLines } from "../src/scanner.mjs";
import { selectTargets, writeMcpConfig } from "../src/shift.mjs";
import { runTirion } from "../src/tirion.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_DIR = resolve(ROOT, "state", "diag", "ready");

function git(args, cwd) {
  // Same fixed tool PATH as every other crew command, never the caller's PATH.
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: safeEnv({}, DEFAULT_TOOL_DIRS) });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
  return result.stdout;
}

/** Non-throwing runner shaped like `proc.run`, for `ensureClone`. */
function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { cwd: options.cwd, encoding: "utf8" });
  const detail = [result.error?.message, result.stderr].filter(Boolean).join("\n").trim();
  return { code: result.status ?? null, stdout: result.stdout ?? "", stderr: detail };
}

/** Build a throwaway git repository so Tirion has a clean workspace to read. */
function prepareRepo() {
  rmSync(REPO_DIR, { recursive: true, force: true });
  mkdirSync(REPO_DIR, { recursive: true });
  git(["init"], REPO_DIR);
  writeFileSync(resolve(REPO_DIR, "README.md"), "# diag\n");
  git(["add", "."], REPO_DIR);
  git(
    ["-c", "user.name=night-shift-diagnose", "-c", "user.email=diag@example.invalid", "commit", "-m", "init"],
    REPO_DIR,
  );
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { target: { type: "string" } },
  });

  loadEnv();
  requireEnv(["SONAR_TOKEN", "DEEPSEEK_API_KEY"]);
  const mcpConfigPath = writeMcpConfig();

  let cwd;
  if (values.target) {
    const config = loadConfig();
    const targets = selectTargets(config.targets, [values.target]);
    await ensureClone(targets[0], { run });
    cwd = targets[0].cloneDir;
  } else {
    prepareRepo();
    cwd = REPO_DIR;
  }

  const result = await runTirion(
    { cwd, task: "Reply with the single word READY.", timeoutSec: 120 },
    { mcpConfigPath, env: process.env, toolDirs: DEFAULT_TOOL_DIRS },
  );

  const report = {
    target: values.target ?? null,
    cwd,
    status: result.status,
    exitCode: result.exitCode,
    finalText: result.finalText,
    usd: result.usd,
    stderrTail: redact(lastLines(result.stderr ?? "", 30)),
  };
  console.log(JSON.stringify(report, null, 2));

  const ready = result.exitCode === 0 && /READY/i.test(result.finalText ?? "");
  console.log(`Tirion answered READY: ${ready ? "yes" : "no"}`);
  process.exitCode = ready ? 0 : 1;
}

main().catch((error) => {
  console.error(error.message ?? error);
  process.exit(1);
});
