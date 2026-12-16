# Instructions for coding agents in this repository

- Read `docs/design.md` before changing code. It is the product brief.
- Node.js 22.18 or later, ES modules (`.mjs`), no TypeScript build step.
- Dependencies: `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` pinned to `1.4.2`. Never install anything from the `@omega` npm scope. Dev dependency: `c8`. Do not add other runtime dependencies without a clear need.
- Tests use `node:test` and `node:assert/strict`, live in `test/*.test.mjs`, and never call the network, git remotes, Tirion or SonarQube for real: inject fakes.
- `npm test` runs `c8 --reporter=lcov --reporter=text node --test test/`.
- Keep functions short and cognitive complexity low; prefer pure functions plus thin I/O wrappers so they can be tested.
- Secrets only from environment variables (`.env` is git-ignored, `.env.example` lists the names). Never log a token.
- Commit messages: imperative, short subject line.
