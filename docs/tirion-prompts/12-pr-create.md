Fourth smoke run (runs/smoke-4.log): Tirion fixed the issue (session sess_824839e42cb9dafd), but the Verifier failed with `gh pr create failed: must provide --title and --body ... when not running interactively`, and the whole gh usage text was written into the log.

1. Fix `findOrCreatePr` so it always passes a non-empty `--title`, `--body-file -` with the body on stdin (or `--body`), `--base main` and `--head <branch>`. The PR body must say what the crew did: the SonarQube issue (key, rule, message, file:line, link `https://sonarcloud.io/project/issues?id=<projectKey>&open=<issueKey>`), or for coverage items the file and line range; the Tirion session id and cost; and the sentence "This pull request is merged only if the SonarQube quality gate passes on it (required status check sonarqube/quality-gate)." Add a test that fails on an empty title or body.
2. Error messages written to the log and the ledger must be one line: the first meaningful line of stderr, cut to 300 characters. Keep the full stderr in the JSONL log only, under a `stderr` field cut to 4000 characters.

Run `npm test` until it passes. Commit with a short message. Do not push.
