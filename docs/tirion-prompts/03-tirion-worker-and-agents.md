Read AGENTS.md and docs/design.md, and look at src/ and test/ for the existing style. The Omega type declarations are in node_modules/@future-agi/omega-core/dist/*.d.ts (subagents.d.ts, sandbox.d.ts, framework.d.ts, models.d.ts). The Omega cookbook (recipes 39, 45, 46, 52) is in ../.private/ref/omega/examples/cookbook/ if you need an example; import only from `@future-agi/omega-core`. Plan first, then build.

Add with unit tests:

1. `src/tirion.mjs` — Tirion as a supervised Omega CLI worker:
   - `tirionArgs({timeoutSec, mcpConfigPath, model})` -> args for `tirion --prompt - --format result-json --timeout <s> --access workspace --allow-network --build-provider-profile deepseek --build-base-model <model> --mcp-config @<path>`.
   - A profile built with `createShellSubagentProfile` and a `LocalSandbox` rooted at the target worktree with `inheritEnv: false` and only the env names Tirion needs (`HOME`, `PATH`, `TIRION_HOME` if set). Run it through `SubagentSupervisor` with a `FileSubagentSessionStore` at `state/tirion-sessions.json`, so every Tirion run is a recorded Omega subagent session.
   - `parseTirionResult(stdout)` -> `{status, sessionId, finalText, usd}` from Tirion's result JSON (`outcome.status`, `session_id`, `final_text`, `usage.turn.estimated_usd_micros` / 1e6, or `usage.session...` when present). Tolerate junk before the JSON.
   - `runTirion({cwd, task, timeoutSec}, deps)` returns `{status, sessionId, usd, finalText, exitCode, retryable}`; exit code 75 is retryable once.
   - Prompt builders (pure functions, return strings):
     - `issuePrompt({target, issue, rule, excerpt, instruction})`: fix exactly this SonarQube issue (key, rule key and name, message, file:line, the code excerpt, the triage instruction, the target constraints), keep the change minimal, do not touch unrelated code, do not change public behaviour, run the target's tests, use the SonarQube MCP tools (`mcp__sonarqube__show_rule`, `mcp__sonarqube__search_sonar_issues_in_projects`) to read the rule if needed, never change issue status, commit nothing (the crew commits).
     - `coveragePrompt({target, file, uncoveredLines, constraints})`: add tests only (no source edits) that exercise the listed uncovered lines through the public API, following the target's existing test style.
     - `reworkPrompt({previousPrompt, failure})`: the previous attempt failed (test output tail and/or the new SonarQube issues on the pull request); fix only that.
2. `src/models.mjs`: build the Omega model for the crew's own agents: `createProviderFromModel("deepseek:deepseek-chat")` and, when `GROQ_API_KEY` is set, `createProviderFromModel("groq:openai/gpt-oss-120b")`, combined with `modelRouter` so a failure falls back to Groq. Export `crewModel()` and the router id.
3. `src/agents.mjs`: Omega agents created with `agent({...})`:
   - `triageAgent`: instructions implement the triage contract from docs/design.md (one line `FIX: ...`, `SKIP: ...` or `HUMAN: ...`), using the rule allow-list and the target constraints passed in the input; numeric precision rules such as `javascript:S6534`, public API or behaviour changes are always `HUMAN`.
   - `noteAgent`: writes a two-sentence factual result note from given facts only.
   - `reporterAgent`: writes the morning report narrative (verdict line, needs-you list, what was merged, what failed and why, restarts, gate status, cost) from a JSON fact sheet only; must state failures plainly.
   - `parseTriage(text)` -> `{decision: "FIX"|"SKIP"|"HUMAN", reason}`; anything unparseable is `HUMAN`.
   - A deterministic `ruleGuard({ruleKey, allowList, alwaysHuman})` that can override the model: not on the allow-list -> SKIP, in alwaysHuman -> HUMAN. Add `allowList` and `alwaysHuman` per target to crew.config.json (start the allow-list with the rules seen on the targets: javascript:S7767, javascript:S7773, javascript:S2703, javascript:S2310, javascript:S8786; alwaysHuman: javascript:S6534).

Tests must use fakes (no model, no Tirion process). Run `npm test` until it passes, then read the SonarQube quality gate and open issues of `nightshift-crew_sonar-night-crew` through the MCP tools and fix issues in files you touched. Commit with a short message. Do not push.
