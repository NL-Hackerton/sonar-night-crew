Seventh smoke run (runs/smoke-7.log, runs/dev/morning-report-2026-12-17.md): three SonarQube issues in chancejs were fixed by Tirion, passed the gate on their pull requests and were merged. The report has problems; fix them with tests:

1. Scope: the report listed crew errors from earlier shifts. A morning report covers one shift: only ledger records written between this shift's start and end (add `shiftId` to every ledger record and filter on it; for older records without `shiftId`, use the time window).
2. The verdict appears twice (once from code, once in the narrative). Keep the code-generated verdict line at the top and tell the reporter agent not to repeat it.
3. Every reason in a table cell must be one line, cut to 200 characters, with `|` escaped.
4. The HTML report must contain the same sections as the Markdown report, with a small summary bar at the top (merged, needs you, skipped, failed, crew errors, cost, duration) and links to each PR and to the SonarQube project.

Also add pacing, configurable in crew.config.json `shift.minMinutesBetweenFixes` (default 6): after an item that ran Tirion (whatever its outcome), wait that long before starting the next Tirion item, logging `pacing: next fix at HH:MM`; items that end in SKIP or HUMAN at triage do not wait. The reason, which the README must state: a real team wants a readable trickle of small pull requests overnight, and SonarQube's analysis of `main` after each merge must settle before the next pull request is compared with it.

Run `npm test` until it passes. Commit with a short message. Do not push.
