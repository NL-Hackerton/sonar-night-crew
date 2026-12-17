# Sonar Night Crew

The Sonar Night Crew works overnight so no one has to: it reads the open SonarQube Cloud issues of its target repositories, decides which ones are safe to fix unattended, hands each safe one to Tirion, and merges a change only when the target's tests pass and the SonarQube quality gate of that change is `OK`. In the morning it leaves an honest report — what was merged, what was skipped and why, what failed, and what needs a human. Every change to a target repository is written by Tirion; the crew's own code only supervises, verifies and merges.

## Agent roles

| Role | Kind | Job |
| --- | --- | --- |
| Scout | tool | Read open issues on each target's `main` and its main quality gate. |
| Triage | Omega agent (LLM) | For one issue answer `FIX: <instruction>`, `SKIP: <reason>` or `HUMAN: <reason>`, respecting target constraints. |
| Fixer | tool that supervises Tirion | Prepare an idempotent branch, run Tirion headless, commit, and record the session id and cost. |
| Verifier | tool | Run the tests, push a pull request, scan it, read its quality gate and new issues. |
| Reworker | tool that supervises Tirion | On a failed verify, hand Tirion the failure once and verify again. |
| Reviewer | Omega agent (LLM) | Second opinion on the final diff: `APPROVE: <why>` or `HUMAN: <risk>`; any behaviour change or unparseable output is `HUMAN`. |
| Merger | tool (deterministic) | Merge only when tests pass, the diff is within its cap, the gate is `OK` and the review is `APPROVE`; a `HUMAN` review leaves a draft PR quoting the reviewer. |
| Reporter | Omega agent + tool | Write the morning report from the ledger facts only. |

## Safety rules

- **Gate-only merge through branch protection.** `main` requires the `sonarqube/quality-gate` status check, so a PR can only be merged after the gate passes; the merger still re-checks tests, diff size, the gate and the reviewer's `APPROVE` before merging.
- **Rule allow-list.** Only rules on a target's allow-list are eligible for unattended fixes; `alwaysHuman` rules are always routed to a human.
- **Line caps.** Each lane has a diff size cap; an oversized change is never merged.
- **Budget.** A per-shift model budget stops new fixes once spent, and the crew only reports.
- **Human queue.** Anything the triage, the verifier or the reviewer cannot safely finish is left as a draft PR and reported under "Needs you".

## Run it

```sh
cp .env.example .env          # fill in DEEPSEEK_API_KEY, GROQ_API_KEY, SONAR_TOKEN
npm ci
node scripts/protect-main.mjs
npm run shift -- --minutes 390
```

`npm run shift` accepts `--minutes <n>`, `--max-items <n>`, `--targets a,b` and `--shift-id <id>`. A restart continues the same shift (same id, log files and checkpoints) from `state/shift.json`.

## Pacing

After an item that ran Tirion, the crew waits `shift.minMinutesBetweenFixes` minutes (default 6) before it starts the next Tirion item, logging `pacing: next fix at HH:MM`; items that end in SKIP or HUMAN at triage do not wait. The reason: a real team wants a readable trickle of small pull requests overnight, and SonarQube's analysis of `main` after each merge must settle before the next pull request is compared with it.

## Pull-the-plug drill

Every step is checkpointed to `state/runs/<itemId>.json`. Kill the process at any moment and run it again: finished items are skipped and an interrupted item resumes from its last saved step.

```sh
NIGHTSHIFT_DRILL_PAUSE=fix npm run shift   # logs "drill_pause after fix: safe to kill now", then waits 30s
# kill the process during the wait
npm run shift                              # resumes from the saved checkpoint
```

## Logs and reports

- Human-readable shift log: `runs/<shift-id>.log`
- Structured records: `runs/<shift-id>.jsonl`
- Ledger (append-only): `state/ledger.jsonl`
- Checkpoints: `state/runs/<itemId>.json`
- Morning reports: `runs/morning-report-<date>.md` and `runs/morning-report-<date>.html`, published as a GitHub issue in `NL-Hackerton/sonar-night-crew`.

## SonarQube Cloud

- Crew: https://sonarcloud.io/project/overview?id=nightshift-crew_sonar-night-crew
- Target `big-js`: https://sonarcloud.io/project/overview?id=nightshift-crew_big-js
- Target `bignumber-js`: https://sonarcloud.io/project/overview?id=nightshift-crew_bignumber-js

## AI tools used

- **Tirion** wrote all of the code in this repository (see `docs/tirion-log.md`).
- **DeepSeek and Groq models** run the crew's own triage, note and reporter agents at runtime.
- An **operator assistant based on Claude** wrote the design brief and the prompts in `docs/tirion-prompts/` and ran Tirion, but wrote no code.
- **Sonar Vortex** was not available on the free SonarQube Cloud plan, so the crew runs SonarQube analysis itself (`npx @sonar/scan`) and Tirion uses the hosted SonarQube MCP server to read issues, rules and gates.
