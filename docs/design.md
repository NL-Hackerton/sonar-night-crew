# Sonar Night Crew: design brief

This brief is the input given to Tirion. Tirion writes the code; this file describes what to build.

## The chore

Every team has a SonarQube backlog that nobody pays down. The crew does it overnight: it reads the open SonarQube Cloud issues of one or more target repositories, decides which ones are safe to fix unattended, hands each safe one to Tirion, and merges a change only when the tests pass and the SonarQube quality gate passes on that change. In the morning it leaves an honest report: what was merged, what was skipped and why, what failed, and what needs a human.

## Hard rules

1. Every code change in a target repository is written by Tirion (`tirion --prompt`). Crew code never edits target source files itself.
2. Nothing is merged unless the SonarQube quality gate of that change is `OK` and the target's tests pass. This check is deterministic code, not a model decision.
3. Progress is saved to disk after every step. If the process is killed at any moment and started again, finished issues are not processed again and an interrupted issue resumes from its last saved step.
4. Every step writes one timestamped line to `runs/<shift-id>.log` (human readable) and one JSON object to `runs/<shift-id>.jsonl`.
5. No secrets in the repository. Secrets come from environment variables loaded from `.env` (git-ignored). Logs never print tokens.
6. Cost and time caps: a per-issue Tirion timeout and a per-shift model budget. When the budget is used up the crew stops fixing and only reports.

## Roles (Omega agents and tools)

| Role | Kind | Job |
|---|---|---|
| Scout | tool | For each target: read open issues on `main` from the SonarQube Web API and add new ones to the ledger as `queued`. Also read the main quality gate. |
| Triage | Omega agent (LLM) | For one issue (rule key, rule name, message, file, line, code excerpt, target constraints) answer one line: `FIX: <instruction for Tirion>`, `SKIP: <reason>` or `HUMAN: <reason>`. Must respect target constraints (for example "ECMAScript 3 only": no let/const/arrow functions/template strings). Public API changes, behaviour changes and numeric precision changes are `HUMAN`. |
| Fixer | tool that supervises Tirion | Prepare a git branch `nightshift/<issueKey>` in a worktree of the target (idempotent), run Tirion headless with the triage instruction and the SonarQube issue details, record the Tirion session id, cost and exit status. |
| Verifier | tool | Run the target's tests; push the branch; open (or reuse) a GitHub pull request against `main`; run `@sonar/scan` in pull-request mode for that PR number; wait for the analysis task; read the quality gate for the PR. Result: `{tests, gate, newIssues}`. |
| Reworker | tool that supervises Tirion | If tests fail or the gate is not `OK`, give Tirion the failure (test output tail, new SonarQube issues on the PR) once, then verify again. If it still fails, the issue goes to `human` with the PR left open as a draft. |
| Reviewer | Omega agent (LLM) | Second opinion on the final change. Given the issue (or coverage item), the target constraints and the unified diff (cut to 300 lines), answer one line: `APPROVE: <why it is safe>` or `HUMAN: <the behaviour change or risk a person must judge>`. Any behaviour change (coercion, precision, error handling, public API, default values) or unparseable output is `HUMAN`. |
| Merger | tool (deterministic) | Merge the PR (squash) only if `tests === "pass"`, the diff is within its cap, `gate === "OK"` and the review is `APPROVE`. A `HUMAN` review leaves the PR as a draft with a comment quoting the reviewer and records the item `human`. Then re-analyse `main` so the next pull request is compared with the new main. Idempotent: if the PR is already merged, do nothing. |
| Reporter | Omega agent (LLM) + tool | At the end of the shift, write `runs/morning-report-<date>.md` and `.html` from the ledger facts only (merged with PR links, skipped with reasons, needs-you list, failures, restarts, cost, start and end time, main gate status with commit SHA). Optionally post it as a GitHub issue in the crew repository. |

## Flow

```
shift.mjs (loop until the shift ends)
  Scout -> ledger (queued issues)
  for each queued or in-flight issue, one Omega workflow run "fix-one-issue":
    triage -> prepare -> fix (Tirion) -> verify -> [rework (Tirion) -> verify] -> review -> merge -> note
    checkpoint saved after every step to state/runs/<issueKey>.json (write temp file, then rename)
  when no work: patrol (re-scan, check gates, log "nothing to do") and sleep
  Reporter at the end
```

## Omega API to use (`@future-agi/omega-core` 1.4.2)

- `createOmega({ providers, agents, tools })`, `agent({ id, name, model, instructions, tools })`, `tool({ name, description, inputSchema, execute })`.
- `defineWorkflow({ id, name, steps })` with `inputStep()`, `agentStep(id, agent, { input })`, `toolStep(id, tool, { arguments, retry })`, `outputStep(id, { inputFrom })`. Templates like `{{input.key}}` and `{{nodes.triage.content}}`.
- `app.runWorkflow(workflow, input, { onEvent })` and `app.resumeWorkflow(workflow, input, { checkpoint, onEvent })`. Save the checkpoint on events with `kind === "workflow.checkpointed"`. Checkpoint `phase` is one of `after_superstep`, `waiting`, `failed`, `finished`.
- Models: `createProviderFromModel("deepseek:deepseek-chat")` reads `DEEPSEEK_API_KEY`; `createProviderFromModel("groq:openai/gpt-oss-120b")` reads `GROQ_API_KEY`; `modelRouter({ id, providers })` for fallback.
- Tirion as a supervised CLI worker: `SubagentSupervisor`, `FileSubagentSessionStore`, `createShellSubagentProfile({ id, name, command, args, timeoutMs })`, `LocalSandbox({ mode: "local", root, inheritEnv: false, secretEnv: [...] })`. The task string goes to the command's stdin (`tirion --prompt -`).
- The local clone of the Omega repository with the cookbook is available read-only; recipes 39 (crash-safe workflow), 46 (team), 52 (supervise CLI subagents) are the references. In code, import from `@future-agi/omega-core`, never from `@omega/*`.

## SonarQube Cloud

- Organization `nightshift-crew` (EU, `https://sonarcloud.io`), free plan: only `main` branch analysis and pull requests targeting `main`.
- Analysis: `npx @sonar/scan@5.1.0` with `-Dsonar.organization`, `-Dsonar.projectKey`, `-Dsonar.sources`, `-Dsonar.tests`, `-Dsonar.javascript.lcov.reportPaths=coverage/lcov.info`, and for a PR `-Dsonar.pullrequest.key=<number> -Dsonar.pullrequest.branch=<branch> -Dsonar.pullrequest.base=main`. Token in env `SONAR_TOKEN`. `-Dsonar.qualitygate.wait=true`. The task id is in `.scannerwork/report-task.txt` (`ceTaskId=`).
- Web API (Bearer token): `GET api/issues/search?componentKeys=&pullRequest=|branch=&issueStatuses=OPEN,CONFIRMED&ps=500`, `GET api/ce/task?id=`, `GET api/qualitygates/project_status?projectKey=&pullRequest=` (fallback `GET api/measures/component?component=&pullRequest=&metricKeys=quality_gate_details`), `GET api/rules/show?key=&organization=`, `GET api/sources/lines?key=&from=&to=`.

## Tirion (headless)

`tirion --prompt - --format result-json --timeout <s> --access workspace --allow-network --mcp-config @<file>` with `--build-provider-profile deepseek --build-base-model deepseek-v4-pro`. The JSON result has `final_text`, `outcome.status`, `session_id`, `usage.turn.estimated_usd_micros`. Exit code 75 means the provider connection was lost and a retry is safe. The MCP config gives Tirion the hosted SonarQube MCP server (`https://api.sonarcloud.io/mcp`) so it can read the issue, the rule and the quality gate itself.

## Targets

Configured in `crew.config.json`:

| name | repo | SonarQube project | sources | tests | constraints |
|---|---|---|---|---|---|
| big-js | NL-Hackerton/big.js | nightshift-crew_big-js | big.js | `node ./test/runner.js` | ECMAScript 3 only; keep big.mjs in sync with big.js |
| bignumber-js | NL-Hackerton/bignumber.js | nightshift-crew_bignumber-js | bignumber.js | `npm run build && npm test` | ECMAScript 3 only; dist/ is generated by `npm run build` |

## Quality bar for the crew's own code

The crew repository itself is analysed in SonarQube Cloud project `nightshift-crew_sonar-night-crew` and must pass the default "Sonar way" gate on `main`, with coverage from `c8` (`npm test` with `node --test`). Keep functions small with low cognitive complexity; every module has unit tests with fakes for network, git, Tirion and SonarQube.
