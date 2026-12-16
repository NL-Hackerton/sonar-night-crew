Sixth smoke run (runs/smoke-6.log): every item failed with `checkout main failed: error: ... local changes would be overwritten by checkout` (the message is in Korean because git follows the machine locale). Fix with tests:

1. Target clones must be cleaned before every branch switch: in `ensureClone`/`prepareBranch`/baseline, run `git reset --hard` and `git clean -fd` (keep ignored and excluded files such as `node_modules/`), then check out. A failed checkout is a crew error with a one-line message.
2. Run every child process with `LC_ALL=C` and `LANG=C` in its environment so git, gh and npm messages are in English in logs and reports.
3. The morning report file name and title used the UTC date (2026-12-16) although the shift ran on 2026-12-17 local time. Use the local date of the shift start (the machine's time zone, Asia/Seoul here), and show times in the report with the zone (for example `07:17 KST`).
4. Smoke-test shifts (a shift id that starts with `smoke-` or `dev-`) must not publish a GitHub issue; they only write the report files under `runs/dev/`.

Run `npm test` until it passes. Commit with a short message. Do not push.
