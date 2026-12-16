Read AGENTS.md and docs/design.md. Look at the existing modules in src/ and their tests, and follow the same style (pure functions plus thin I/O wrappers with injectable runners). Plan first, then build.

Add these modules with unit tests (no real git, network, gh or scanner calls in tests: inject a fake `run(cmd, args, opts)` that returns `{code, stdout, stderr}`):

1. `src/proc.mjs`: `run(cmd, args, {cwd, env, timeoutMs, input})` using `node:child_process` `spawn`, resolving `{code, stdout, stderr, timedOut}` and never throwing on a non-zero exit. Kill the process group on timeout.

2. `src/git.mjs` (target repositories; uses `git` and the GitHub CLI `gh`, which is already authenticated on the machine):
   - `ensureClone(target)` clones `https://github.com/<repo>.git` into the target's local dir if missing, else `git fetch origin` and fast-forward `main`.
   - `branchName(issueKey)` -> `nightshift/<safe key>` (only `[A-Za-z0-9._-]`).
   - `prepareBranch(target, issueKey)` idempotent: if the branch already exists locally, check it out and report `{reused: true, hasCommits}` (commits ahead of `origin/main`); otherwise create it from `origin/main`.
   - `resetBranch(target, issueKey)` hard-resets the branch to `origin/main` (used before a retried fix).
   - `diffStat(target)` -> `{files, added, removed}` of the branch against `origin/main` (from `git diff --numstat origin/main...HEAD`), and `changedFiles(target)`.
   - `commitAll(target, message)` (no-op when nothing changed), `push(target, branch)` with `--force-with-lease`.
   - `findOrCreatePr(target, branch, {title, body, draft})` using `gh pr list --head <branch> --state all --json number,state,url,isDraft` first, then `gh pr create`. Returns `{number, url, state, created}`.
   - `setGateStatus(target, sha, {state, description, targetUrl})` posts a commit status with context `sonarqube/quality-gate` through `gh api repos/<repo>/statuses/<sha>`.
   - `mergePr(target, number)` -> `gh pr merge <n> --squash --delete-branch`; idempotent: if `gh pr view` says MERGED, return `{alreadyMerged: true}`.
   - `markDraft(target, number)` and `commentPr(target, number, body)`.
   - `headSha(target)`.

3. `src/scanner.mjs`:
   - `scanArgs({organization, projectKey, sources, tests, exclusions, lcovPath, pullRequest})` returns the `-D` argument list for `npx --yes @sonar/scan@5.1.0` (pull request mode adds `sonar.pullrequest.key/branch/base=main`). Always add `sonar.qualitygate.wait=true` and `sonar.qualitygate.timeout=300`. Never put the token in the args.
   - `runScan(target, {pullRequest}, deps)` runs the scanner in the target dir with `SONAR_TOKEN` in the environment, reads `.scannerwork/report-task.txt`, and returns `{ok, ceTaskId, dashboardUrl, code, tail}` (tail = last 30 lines of output, redacted).
   - `parseReportTask(text)`.
   - `runTests(target, deps)` runs the target's build command (if any) and test command and returns `{pass, code, tail}`; `coverage(target)` runs the tests under `npx --yes c8 --reporter=lcov` so `coverage/lcov.info` exists for the scanner.

4. `scripts/protect-main.mjs`: for each target in crew.config.json, set GitHub branch protection on `main` through `gh api -X PUT repos/<repo>/branches/main/protection` requiring the status check `sonarqube/quality-gate` and a pull request (0 approvals, so the crew can merge after the gate), with `enforce_admins: true`. Print what it set.

Run `npm test` until it passes. Then call the SonarQube MCP tools to read the quality gate and open issues of `nightshift-crew_sonar-night-crew` (analysed on main) and fix any issue in files you touched. Commit with a short message. Do not push.
