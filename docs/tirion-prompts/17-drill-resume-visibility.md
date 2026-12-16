The pull-the-plug drill works functionally: in runs/dev-drill-1.log the process was killed with SIGKILL after the `fix` checkpoint of chancejs:AaKApGLJzvkN8GK5D8ZY, and the restarted process went on with `verify` and `merge` without calling Tirion again. But a viewer cannot see that it resumed. Fix with tests:

1. On restart the log says `shift started` and state/shift.json got a new `startedAt`. When state/shift.json exists for the same shift id, keep the original start time and log `shift resumed (started HH:MM, restart #n)`; count restarts in shift.json and in the report's Restarts section.
2. When an unfinished checkpoint is resumed, log one clear line from the Workflow role before anything else runs: `resumed <itemId> at step <next> (completed: <steps>)`, and log each skipped finished step once as `skipped <step>: already done before the restart`. The JSONL event must carry `{itemId, completed, next}`.
3. Add `npm run status` (scripts/status.mjs): prints the shift id, start time, restarts, and for every item in state/runs the checkpoint phase, completed steps and next step, plus the ledger status, as a compact table. It reads only files on disk.
4. The resumed item counts toward `--max-items`. When the item limit is reached, do not wait for pacing: end the shift and write the report right away.
5. Morning report files must not overwrite each other: name them `morning-report-<date>-<shiftId>.md/.html`.

Run `npm test` until it passes. Commit with a short message. Do not push.
