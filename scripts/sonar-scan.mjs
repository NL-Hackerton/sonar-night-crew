import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv, requireEnv } from "../src/env.mjs";
import { safeEnv } from "../src/proc.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE_BIN = dirname(process.execPath);
const NPX = join(NODE_BIN, process.platform === "win32" ? "npx.cmd" : "npx");

loadEnv();
const { SONAR_TOKEN } = requireEnv(["SONAR_TOKEN"]);

const args = [
  "--yes",
  "@sonar/scan@5.1.0",
  "-Dsonar.organization=nightshift-crew",
  "-Dsonar.projectKey=nightshift-crew_sonar-night-crew",
  "-Dsonar.sources=src,scripts",
  "-Dsonar.tests=test",
  "-Dsonar.javascript.lcov.reportPaths=coverage/lcov.info",
  "-Dsonar.qualitygate.wait=true",
];

const result = spawnSync(NPX, args, {
  cwd: ROOT,
  stdio: "inherit",
  env: safeEnv({ SONAR_TOKEN }),
});

if (result.error) {
  console.error(`Failed to run @sonar/scan: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
