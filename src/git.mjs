import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { firstMeaningfulLine, truncate } from "./log.mjs";
import { runCommandSequence } from "./proc.mjs";

const CONTEXT = "sonarqube/quality-gate";

/** Directories generated in a target worktree that must never be committed. */
export const GENERATED_DIRS = [".scannerwork/", "coverage/", "node_modules/", ".nyc_output/"];

function targetDir(target) {
  return resolve(target.cloneDir);
}

export function assertOk(result, action) {
  if (result.code !== 0) {
    const stderr = result.stderr ?? "";
    const stdout = result.stdout ?? "";
    const line = firstMeaningfulLine(stderr) || firstMeaningfulLine(stdout) || "unknown error";
    const error = new Error(truncate(`${action} failed: ${line}`));
    error.stderr = stderr;
    error.stdout = stdout;
    error.code = result.code;
    throw error;
  }
  return result;
}

/** `nightshift/<key>` keeping only `[A-Za-z0-9._-]` in the key. */
export function branchName(issueKey) {
  const safe = String(issueKey).replace(/[^A-Za-z0-9._-]/g, "-");
  return `nightshift/${safe}`;
}

/** Append the generated-directory exclude lines to the clone's `.git/info/exclude`, once. */
export function excludeGenerated(target) {
  // Never create .git on its own: a bare .git/info directory is not a clone,
  // and git would then resolve every command to an enclosing repository.
  if (!existsSync(resolve(targetDir(target), ".git"))) return { written: false };
  const infoDir = resolve(targetDir(target), ".git", "info");
  const file = resolve(infoDir, "exclude");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const missing = GENERATED_DIRS.filter((line) => !existing.includes(line));
  if (missing.length === 0) return { written: false };
  mkdirSync(infoDir, { recursive: true });
  const prefix = existing !== "" && !existing.endsWith("\n") ? "\n" : "";
  appendFileSync(file, `${prefix}${missing.join("\n")}\n`);
  return { written: true };
}

/** Discard local changes and untracked (non-ignored) files in a clone. */
export async function cleanClone(target, run) {
  const cloneDir = targetDir(target);
  assertOk(await run("git", ["reset", "--hard"], { cwd: cloneDir }), "clean clone: reset --hard");
  assertOk(await run("git", ["clean", "-fd"], { cwd: cloneDir }), "clean clone: clean -fd");
}

function isEmptyDirectory(path) {
  try {
    return statSync(path).isDirectory() && readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

async function cloneTarget(target, run, cloneDir) {
  const url = `https://github.com/${target.repo}.git`;
  assertOk(await run("git", ["clone", url, cloneDir], {}), `clone ${url}`);
  excludeGenerated(target);
  return { cloned: true };
}

/** Clone the target if missing, else fetch, clean and fast-forward `main`. */
export async function ensureClone(target, deps) {
  const run = deps.run;
  const cloneDir = targetDir(target);
  if (!existsSync(cloneDir)) return cloneTarget(target, run, cloneDir);
  if (!existsSync(resolve(cloneDir, ".git"))) {
    if (isEmptyDirectory(cloneDir)) return cloneTarget(target, run, cloneDir);
    throw new Error(`target directory is not a git clone: ${cloneDir}`);
  }
  // A damaged .git directory makes git fall back to an enclosing repository,
  // so every later git command would act on that repository instead.
  const toplevel = assertOk(
    await run("git", ["rev-parse", "--show-toplevel"], { cwd: cloneDir }),
    "rev-parse --show-toplevel",
  ).stdout.trim();
  if (!toplevel || realpathSync(toplevel) !== realpathSync(cloneDir)) {
    throw new Error(`target directory is not a git clone: ${cloneDir} (git resolves to ${toplevel || "nothing"})`);
  }
  assertOk(await run("git", ["fetch", "origin"], { cwd: cloneDir }), "fetch origin");
  excludeGenerated(target);
  await cleanClone(target, run);
  assertOk(await run("git", ["checkout", "main"], { cwd: cloneDir }), "checkout main");
  assertOk(
    await run("git", ["merge", "--ff-only", "origin/main"], { cwd: cloneDir }),
    "fast-forward main",
  );
  return { cloned: false };
}

/** Run the target's install command once, when its `node_modules` is missing. */
export async function ensureInstalled(target, deps) {
  const run = deps.run;
  if (!target.installCommand) return { installed: false };
  const cloneDir = targetDir(target);
  if (existsSync(resolve(cloneDir, "node_modules"))) return { installed: false, skipped: true };
  assertOk(await runCommandSequence(run, target.installCommand, { cwd: cloneDir }), `install (${target.installCommand})`);
  return { installed: true };
}

/** Reuse an existing branch or create it from `origin/main`. */
export async function prepareBranch(target, issueKey, deps) {
  const run = deps.run;
  const branch = branchName(issueKey);
  const cloneDir = targetDir(target);

  const probe = await run("git", ["rev-parse", "--verify", branch], { cwd: cloneDir });
  await cleanClone(target, run);
  if (probe.code === 0) {
    assertOk(await run("git", ["checkout", branch], { cwd: cloneDir }), `checkout ${branch}`);
    const ahead = assertOk(
      await run("git", ["rev-list", "--count", "origin/main..HEAD"], { cwd: cloneDir }),
      "count commits ahead",
    );
    return { reused: true, hasCommits: Number.parseInt(ahead.stdout.trim(), 10) > 0 };
  }

  assertOk(
    await run("git", ["checkout", "-b", branch, "origin/main"], { cwd: cloneDir }),
    `create ${branch}`,
  );
  return { reused: false, hasCommits: false };
}

/** Hard-reset the branch to `origin/main` (used before a retried fix). */
export async function resetBranch(target, issueKey, deps) {
  const run = deps.run;
  const branch = branchName(issueKey);
  const cloneDir = targetDir(target);
  await cleanClone(target, run);
  assertOk(await run("git", ["checkout", branch], { cwd: cloneDir }), `checkout ${branch}`);
  assertOk(await run("git", ["reset", "--hard", "origin/main"], { cwd: cloneDir }), "reset branch");
  return { branch };
}

/** `{ files, added, removed }` of the branch against `origin/main`. */
export async function diffStat(target, deps) {
  const run = deps.run;
  const result = assertOk(
    await run("git", ["diff", "--numstat", "origin/main...HEAD"], { cwd: targetDir(target) }),
    "git diff --numstat",
  );
  const stat = { files: 0, added: 0, removed: 0 };
  for (const line of result.stdout.split("\n")) {
    if (line.trim() === "") continue;
    const [added, removed] = line.split("\t");
    stat.files += 1;
    stat.added += Number.parseInt(added, 10) || 0;
    stat.removed += Number.parseInt(removed, 10) || 0;
  }
  return stat;
}

/** The unified diff of the branch against `origin/main`, cut to `maxLines` lines. */
export async function unifiedDiff(target, deps, maxLines = 300) {
  const run = deps.run;
  const result = assertOk(
    await run("git", ["diff", "origin/main...HEAD"], { cwd: targetDir(target) }),
    "git diff",
  );
  return result.stdout.split("\n").slice(0, maxLines).join("\n");
}

/** File names changed on the branch against `origin/main`. */
export async function changedFiles(target, deps) {
  const run = deps.run;
  const result = assertOk(
    await run("git", ["diff", "--name-only", "origin/main...HEAD"], { cwd: targetDir(target) }),
    "git diff --name-only",
  );
  return result.stdout.split("\n").filter((line) => line.trim() !== "");
}

/** Paths from `git status --porcelain` with the generated directories filtered out. */
export function changedPaths(statusText, excludes = GENERATED_DIRS) {
  const paths = [];
  for (const line of String(statusText ?? "").split("\n")) {
    if (line.trim() === "") continue;
    const entry = line.length > 3 ? line.slice(3) : line;
    const arrow = entry.indexOf(" -> ");
    const path = arrow === -1 ? entry : entry.slice(arrow + 4);
    if (path === "") continue;
    if (excludes.some((dir) => path === dir.slice(0, -1) || path.startsWith(dir))) continue;
    paths.push(path);
  }
  return paths;
}

/** Stage and commit only the paths the fix changed; a no-op when nothing changed. */
export async function commitAll(target, message, deps) {
  const run = deps.run;
  const cloneDir = targetDir(target);
  const status = assertOk(
    await run("git", ["status", "--porcelain"], { cwd: cloneDir }),
    "git status",
  );
  const paths = changedPaths(status.stdout);
  if (paths.length === 0) return { committed: false };
  assertOk(await run("git", ["add", "--", ...paths], { cwd: cloneDir }), "git add");
  assertOk(await run("git", ["commit", "-m", message], { cwd: cloneDir }), "git commit");
  return { committed: true };
}

/** Push the branch with `--force-with-lease`. */
export async function push(target, branch, deps) {
  const run = deps.run;
  assertOk(
    await run("git", ["push", "--force-with-lease", "origin", branch], { cwd: targetDir(target) }),
    `push ${branch}`,
  );
  return { pushed: true };
}

async function listPrs(run, cloneDir, branch) {
  const result = assertOk(
    await run(
      "gh",
      ["pr", "list", "--head", branch, "--state", "all", "--json", "number,state,url,isDraft"],
      { cwd: cloneDir },
    ),
    "gh pr list",
  );
  const items = JSON.parse(result.stdout.trim() || "[]");
  return Array.isArray(items) ? items : [];
}

function prSummary(pr) {
  return { number: pr.number, url: pr.url, state: pr.state };
}

/** The existing pull request for a branch, or null when there is none. */
export async function findPr(target, branch, deps) {
  const run = deps.run;
  const existing = await listPrs(run, targetDir(target), branch);
  return existing.length > 0 ? prSummary(existing[0]) : null;
}

/** Reuse an existing pull request for the branch or create a new one. */
export async function findOrCreatePr(target, branch, { title, body, draft } = {}, deps) {
  const run = deps.run;
  const cloneDir = targetDir(target);

  const existing = await listPrs(run, cloneDir, branch);
  if (existing.length > 0) return { ...prSummary(existing[0]), created: false };

  if (typeof title !== "string" || title.trim() === "") {
    throw new Error("findOrCreatePr: title must be a non-empty string");
  }
  if (typeof body !== "string" || body.trim() === "") {
    throw new Error("findOrCreatePr: body must be a non-empty string");
  }

  const createArgs = ["pr", "create", "--base", "main", "--head", branch, "--title", title, "--body-file", "-"];
  if (draft) createArgs.push("--draft");
  assertOk(await run("gh", createArgs, { cwd: cloneDir, input: body }), "gh pr create");

  const after = await listPrs(run, cloneDir, branch);
  if (after.length === 0) throw new Error("gh pr create produced no pull request");
  return { ...prSummary(after[0]), created: true };
}

/** Post the `sonarqube/quality-gate` commit status for a SHA. */
export async function setGateStatus(target, sha, { state, description, targetUrl } = {}, deps) {
  const run = deps.run;
  const args = [
    "api",
    `repos/${target.repo}/statuses/${sha}`,
    "-X",
    "POST",
    "-f",
    `state=${state}`,
    "-f",
    `context=${CONTEXT}`,
  ];
  if (description !== undefined && description !== null) args.push("-f", `description=${description}`);
  if (targetUrl !== undefined && targetUrl !== null) args.push("-f", `target_url=${targetUrl}`);
  assertOk(await run("gh", args, { cwd: targetDir(target) }), "post commit status");
  return { state, context: CONTEXT };
}

function prState(stdout) {
  try {
    return JSON.parse(stdout.trim()).state;
  } catch {
    return "";
  }
}

/** Squash-merge a PR, idempotent when it is already merged. */
export async function mergePr(target, number, deps) {
  const run = deps.run;
  const cloneDir = targetDir(target);
  const view = assertOk(
    await run("gh", ["pr", "view", String(number), "--json", "state"], { cwd: cloneDir }),
    "gh pr view",
  );
  if (prState(view.stdout) === "MERGED") return { alreadyMerged: true };
  assertOk(
    await run("gh", ["pr", "merge", String(number), "--squash", "--delete-branch"], { cwd: cloneDir }),
    "gh pr merge",
  );
  return { alreadyMerged: false, merged: true };
}

/** Mark a pull request as a draft. */
export async function markDraft(target, number, deps) {
  const run = deps.run;
  assertOk(
    await run("gh", ["pr", "ready", String(number), "--undo"], { cwd: targetDir(target) }),
    "mark draft",
  );
  return { draft: true };
}

/** Mark a draft pull request ready for review before merging. */
export async function markReady(target, number, deps) {
  const run = deps.run;
  assertOk(
    await run("gh", ["pr", "ready", String(number)], { cwd: targetDir(target) }),
    "mark ready",
  );
  return { draft: false };
}

/** Add a comment to a pull request. */
export async function commentPr(target, number, body, deps) {
  const run = deps.run;
  assertOk(
    await run("gh", ["pr", "comment", String(number), "--body", body], { cwd: targetDir(target) }),
    "comment PR",
  );
  return { commented: true };
}

/** Current `HEAD` SHA of the target clone. */
export async function headSha(target, deps) {
  const run = deps.run;
  const result = assertOk(
    await run("git", ["rev-parse", "HEAD"], { cwd: targetDir(target) }),
    "rev-parse HEAD",
  );
  return result.stdout.trim();
}
