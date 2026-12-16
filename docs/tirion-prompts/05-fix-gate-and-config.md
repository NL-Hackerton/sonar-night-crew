The latest SonarQube Cloud analysis of `main` (project `nightshift-crew_sonar-night-crew`) failed the quality gate: "Security Rating on New Code" is C. Use the SonarQube MCP tools to read the open issues and their rules (`mcp__sonarqube__search_sonar_issues_in_projects`, `mcp__sonarqube__show_rule`), then fix all of them properly, not by suppressing:

- `jssecurity:S8705` in src/proc.mjs: command argument injection via LLM-supplied CLI arguments. The crew must only ever run a fixed set of programs (git, gh, npx, npm, node, tirion) with arguments it builds itself. Enforce an allow-list of executables in `run`, reject arguments that start with `-` when they come from model output, and make the call sites pass model text only through stdin or files, never as an argument. Add tests.
- `javascript:S8786` in src/agents.mjs (regular expression with super-linear backtracking): rewrite without backtracking risk. Add a test.
- `javascript:S7737` in scripts/protect-main.mjs: do not use an object literal as a default parameter.
- `javascript:S4036` in scripts/sonar-scan.mjs: do not rely on the inherited PATH to find `npx`; resolve the executable path explicitly (for example from `process.execPath`'s directory) and pass a minimal, fixed environment.

Also make these configuration changes to match docs/design.md and the safety rules:
- `crew.config.json` `shift.diffCaps`: issue 40, coverage 150, selfrepair 60.
- `coverageLane: true` for target `big-js` and for the `crew` self-repair target; keep it off for `bignumber-js` (its tests run against the built dist/ file, so source coverage is not measured).
- The generated Tirion MCP config (src/shift.mjs) must add the header `SONARQUBE_READ_ONLY: "true"` so Tirion can never change an issue's status to pass the gate.
- For target `big-js`, add to its constraints: "Apply the same change to big.mjs, which is the ES module copy of big.js."

Run `npm test` until it passes. Commit with a short message. Do not push.
