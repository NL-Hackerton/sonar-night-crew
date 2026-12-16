import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_TOOL_DIRS } from "../src/config.mjs";
import { loadEnv, requireEnv } from "../src/env.mjs";
import { redact } from "../src/log.mjs";
import { lastLines } from "../src/scanner.mjs";
import { writeMcpConfig } from "../src/shift.mjs";
import { runTirion } from "../src/tirion.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_DIR = resolve(ROOT, "state", "diag", "ready");

function git(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
  return result.stdout;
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
  loadEnv();
  requireEnv(["SONAR_TOKEN", "DEEPSEEK_API_KEY"]);
  const mcpConfigPath = writeMcpConfig();
  prepareRepo();

  const result = await runTirion(
    { cwd: REPO_DIR, task: "Reply with the single word READY.", timeoutSec: 120 },
    { mcpConfigPath, env: process.env, toolDirs: DEFAULT_TOOL_DIRS },
  );

  const report = {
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
