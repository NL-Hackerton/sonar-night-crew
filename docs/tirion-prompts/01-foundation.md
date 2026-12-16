Read AGENTS.md and docs/design.md first. Plan the work, then build it.

Build the foundation of the Sonar Night Crew in this repository:

1. `package.json` (name `sonar-night-crew`, `"type": "module"`, Node >= 22.18). Install `@future-agi/omega-core@1.4.2`, `@future-agi/omega-sdk@1.4.2`, `@future-agi/omega-memory@1.4.2` (exact versions) and dev dependency `c8`. Scripts: `test` = `c8 --reporter=lcov --reporter=text node --test test/`, `shift` = `node src/shift.mjs` (file comes later), `sonar` = `node scripts/sonar-scan.mjs`.
2. `crew.config.json` with the two targets from the design brief (name, GitHub repo, local clone dir under `state/targets/<name>`, SonarQube project key, sources, tests path, test command, build command if any, constraints text) and shift settings (shift length minutes 390, patrol interval minutes 30, per-issue Tirion timeout seconds 900, budget USD 3).
3. `src/env.mjs`: load `.env` from the repo root into `process.env` without overriding existing values (no dependency), and a `requireEnv(names)` helper that throws a clear error listing missing names.
4. `src/config.mjs`: read and validate `crew.config.json` (pure validation function + loader).
5. `src/log.mjs`: a shift logger that writes `HH:MM:SS  <role padded>  <message>` lines to `runs/<shiftId>.log` and JSON objects `{ts, shiftId, role, event, ...data}` to `runs/<shiftId>.jsonl`, also echoing the text line to stdout. It must redact anything that looks like a token (40-hex Sonar tokens, `sk-...`, `gsk_...`, `ghp_...`, `glpat-...`).
6. `src/ledger.mjs`: append-only JSONL ledger at `state/ledger.jsonl`. Records `{ts, issueKey, target, status, ...fields}`. Functions: `append(record)`, `currentState()` returning a Map issueKey -> merged latest record, `byStatus(status)`. Statuses: queued, triaged, fixing, verifying, reworking, merged, skipped, human, failed. Writes must be atomic per line (appendFile).
7. `src/sonar.mjs`: a small SonarQube Cloud Web API client (base URL `https://sonarcloud.io`, Bearer token from `SONAR_TOKEN`, injectable `fetch`): `searchIssues({projectKey, pullRequest?, branch?})` with paging, `qualityGate({projectKey, pullRequest?})` with fallback to `api/measures/component` `quality_gate_details`, `ceTask(id)`, `waitForTask(id, {timeoutMs, intervalMs})`, `showRule(key)`, `sourceLines(componentKey, from, to)`.
8. `scripts/sonar-scan.mjs`: run `npx --yes @sonar/scan@5.1.0` for this crew repository (project `nightshift-crew_sonar-night-crew`, organization `nightshift-crew`, sources `src,scripts`, tests `test`, lcov `coverage/lcov.info`, `sonar.qualitygate.wait=true`), passing the token only through the environment.
9. `.env.example` listing DEEPSEEK_API_KEY, GROQ_API_KEY, SONAR_TOKEN (no values).
10. Unit tests for env, config, log (including redaction), ledger and sonar (with a fake fetch). `npm test` must pass.

When done, run `npm test`, then use the SonarQube MCP tools to read the quality gate and open issues of project `nightshift-crew_sonar-night-crew` (it may have no analysis yet; that is fine). Commit the work with a short message. Do not push.
