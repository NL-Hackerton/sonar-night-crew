Two small changes, with tests where code changes:

1. In crew.config.json, the `chancejs` target has no package-lock.json (it ships a yarn.lock), so `npm ci` fails. Change its install command to `npm install --no-audit --no-fund`.
2. Make the model Tirion uses for night fixes configurable: `shift.tirionModel` in crew.config.json, default `deepseek-v4-flash` (cheaper for small, single-issue fixes), passed to `tirionArgs`. Keep the existing default constant in src/tirion.mjs as the fallback.

Run `npm test`. Commit with a short message. Do not push.
