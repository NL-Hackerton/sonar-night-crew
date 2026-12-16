import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { run as defaultRun, runWithToolDirs } from "../src/proc.mjs";

const STATUS_CHECK = "sonarqube/quality-gate";

/** Branch protection payload: gate status required, PR with 0 approvals, admin enforced. */
export function protectionBody() {
  return {
    required_status_checks: { strict: true, contexts: [STATUS_CHECK] },
    enforce_admins: true,
    required_pull_request_reviews: { required_approving_review_count: 0 },
    restrictions: null,
  };
}

/** Protect `main` on one target repository. */
export async function protectTarget(target, deps) {
  const body = protectionBody();
  const result = await deps.run(
    "gh",
    ["api", "-X", "PUT", `repos/${target.repo}/branches/main/protection`, "--input", "-"],
    { input: JSON.stringify(body) },
  );
  if (result.code !== 0) {
    throw new Error(
      `Failed to protect main on ${target.repo}: ${(result.stderr || "").trim()}`,
    );
  }
  return { repo: target.repo, ...body };
}

/** Protect `main` on every configured target repository. */
export async function protectMain(targets, deps = {}) {
  const run = deps.run ?? defaultRun;
  const results = [];
  for (const target of targets) results.push(await protectTarget(target, { run }));
  return results;
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  try {
    const config = loadConfig();
    const results = await protectMain(config.targets, { run: runWithToolDirs(config.toolDirs) });
    for (const result of results) {
      const checks = result.required_status_checks.contexts.join(", ");
      const approvals = result.required_pull_request_reviews.required_approving_review_count;
      console.log(
        `Protected main on ${result.repo}: status checks ${checks}, ` +
          `${approvals} approvals required, enforce_admins=${result.enforce_admins}`,
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
