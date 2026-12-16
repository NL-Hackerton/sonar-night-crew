import { test } from "node:test";
import assert from "node:assert/strict";
import { protectionBody, protectTarget, protectMain } from "../scripts/protect-main.mjs";

test("protectionBody requires the gate, a PR with 0 approvals and admin enforcement", () => {
  const body = protectionBody();
  assert.equal(body.enforce_admins, true);
  assert.equal(body.restrictions, null);
  assert.equal(body.required_pull_request_reviews.required_approving_review_count, 0);
  assert.deepEqual(body.required_status_checks.contexts, ["sonarqube/quality-gate"]);
});

test("protectTarget PUTs the protection with the body on stdin", async () => {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await protectTarget({ repo: "owner/repo" }, { run });
  assert.equal(result.repo, "owner/repo");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "gh");
  assert.deepEqual(calls[0].args, [
    "api",
    "-X",
    "PUT",
    "repos/owner/repo/branches/main/protection",
    "--input",
    "-",
  ]);
  const body = JSON.parse(calls[0].opts.input);
  assert.deepEqual(body, protectionBody());
});

test("protectTarget throws on a gh failure", async () => {
  const run = async () => ({ code: 1, stdout: "", stderr: "bad request" });
  await assert.rejects(protectTarget({ repo: "owner/repo" }, { run }), /bad request/);
});

test("protectMain protects every target", async () => {
  const repos = [];
  const run = async (cmd, args) => {
    repos.push(args[3]);
    return { code: 0, stdout: "", stderr: "" };
  };
  const results = await protectMain([{ repo: "owner/a" }, { repo: "owner/b" }], { run });
  assert.equal(results.length, 2);
  assert.deepEqual(repos, [
    "repos/owner/a/branches/main/protection",
    "repos/owner/b/branches/main/protection",
  ]);
});
