# Sonar Night Crew

Demo video (2 min 18 s): https://youtu.be/CITGmohouns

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

- **Gate-only merge through branch protection.** The `main` branch of every target repository requires the `sonarqube/quality-gate` status check (the crew's own repository is not protected this way), so a PR can only be merged after the gate passes; the merger still re-checks tests, diff size, the gate and the reviewer's `APPROVE` before merging.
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
- Morning reports: `runs/morning-report-<date>-<shift-id>.md` and `.html`, published as a GitHub issue in `NL-Hackerton/sonar-night-crew`. `npm run report -- --shift-id <id>` rebuilds a report from the ledger and the shift log alone.

## The unattended night run

Shift `night-2026-12-17b` ran unattended from 08:26 to 15:57 KST (7 h 31 min) on 2026-12-17. The shift process received no input and was not restarted while it ran. In parallel the operator kept developing the crew on other branches (Tirion sessions 19 and 20, the Reviewer agent and the report dashboard); the running process had already loaded its code and did not pick those changes up. The crew worked through every eligible item by 11:15 (the last merge) and from 11:22 it only patrolled every 30 minutes, finding nothing new to do. Logs: `runs/night-2026-12-17b.log` and `.jsonl` (its first 14 minutes, before a restart, are in `runs/night-2026-12-17.log`). Morning report: `runs/morning-report-2026-12-17-night-2026-12-17b.md`, published as [issue #10](https://github.com/NL-Hackerton/sonar-night-crew/issues/10).

| Merged | Needs you | Skipped | Failed | Crew errors | Model cost |
| --- | --- | --- | --- | --- | --- |
| 19 | 0 | 39 | 0 | 2 | $0.52 |

Every merged pull request passed its own SonarQube quality gate on the first attempt, so the Reworker never had to send a failure back to Tirion, and the `main` gates of all targets stayed `OK`. The Reviewer agent was added after this shift had started, so it did not take part in this run.

What went wrong, from the log, and what was changed afterwards:

1. **The shift did not stop at its deadline.** `--minutes 390` computed the deadline as a `Date` plus a number, which is a string, so the comparison never became true. The run was stopped by hand with SIGINT at 15:57 after its last patrol. Fixed in PR #5.
2. **Two crew errors on `big-js`.** A test wrote `.git/info/exclude` into an empty target directory, which left a bare `.git/info` folder behind. git ignores such a folder and resolves to the enclosing repository, so the `big-js` baseline failed, the coverage item ran against the crew's own checkout, and `git add` failed. No change reached any repository. Fixed in PRs #5 and #9: the crew now checks that a clone resolves to itself and never creates `.git` on its own, and coverage items respect a failing baseline. For the same reason the `big-js` commit shown under "Main quality gate" in that report is the crew's own commit, not `big-js`'s.
3. **The rebuilt report of a stopped shift had no window or gates.** Fixed in PR #11.

## SonarQube Cloud

- Crew: https://sonarcloud.io/project/overview?id=nightshift-crew_sonar-night-crew
- Target `big-js`: https://sonarcloud.io/project/overview?id=nightshift-crew_big-js (its baseline failed in the night run because of the damaged clone described above, so it got no fixes that night; fixed afterwards)
- Target `bignumber-js`: https://sonarcloud.io/project/overview?id=nightshift-crew_bignumber-js
- Target `chancejs`: https://sonarcloud.io/project/overview?id=nightshift-crew_chancejs

## AI tools used

- **Tirion** wrote the crew's code in Tirion sessions 1–20 (see `docs/tirion-log.md`) and every change the crew made to its target repositories.
- **DeepSeek and Groq models** run the crew's own triage, note and reporter agents at runtime.
- An **operator assistant based on Claude** wrote the design brief and the prompts in `docs/tirion-prompts/` and ran Tirion. After the night run it also wrote the fixes in PRs #5 (commit `004195e`), #6, #7, #8, #9, #11 and #12 directly, without Tirion: the defects above and the SonarQube findings on the report writer.
- **Sonar Vortex** was not available on the free SonarQube Cloud plan, so the crew runs SonarQube analysis itself (`npx @sonar/scan`) and Tirion uses the hosted SonarQube MCP server to read issues, rules and gates.
