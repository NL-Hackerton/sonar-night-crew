The first start of the night shift (runs/night-2026-12-17.log) found `baseline big-js: fail` with `Cannot find module .../state/targets/big-js/test/runner.js`: the directory state/targets/big-js existed but was empty (no `.git`), so `ensureClone` skipped the clone. Fix `ensureClone`: a target directory without `.git` is not a clone; if it is empty, clone into it; if it has other content, return a crew error naming the directory. Add tests.

Also rename the aborted log files runs/night-2026-12-17.log and .jsonl to runs/dev/aborted-start-2026-12-17.log/.jsonl (they record a start that was stopped after one minute to fix this bug), and remove state/shift.json if its shiftId is night-2026-12-17 so the real night shift starts fresh.

Run `npm test` until it passes. Commit with a short message. Do not push.
