import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  branchName,
  changedPaths,
  cleanClone,
  ensureClone,
  ensureInstalled,
  excludeGenerated,
  findPr,
  prepareBranch,
  resetBranch,
  diffStat,
  changedFiles,
  commitAll,
  push,
  findOrCreatePr,
  setGateStatus,
  mergePr,
  markDraft,
  markReady,
  commentPr,
  headSha,
  unifiedDiff,
} from "../src/git.mjs";
import { run as procRun } from "../src/proc.mjs";

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });

function tmp() {
  return mkdtempSync(join(tmpdir(), "crew-git-"));
}

function target(dir) {
  return { repo: "owner/repo", cloneDir: dir };
}

test("branchName keeps only safe characters", () => {
  assert.equal(branchName("java:S1234"), "nightshift/java-S1234");
  assert.equal(branchName("abc.def_x-y"), "nightshift/abc.def_x-y");
});

test("ensureClone clones a missing directory", async () => {
  const dir = join(tmp(), "missing");
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return ok();
  };
  const result = await ensureClone(target(dir), { run });
  assert.deepEqual(result, { cloned: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "git");
  assert.deepEqual(calls[0].args, ["clone", "https://github.com/owner/repo.git", dir]);
});

test("ensureClone clones into an existing empty directory", async () => {
  const dir = join(tmp(), "existing-empty");
  mkdirSync(dir);
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return ok();
  };
  const result = await ensureClone(target(dir), { run });
  assert.deepEqual(result, { cloned: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ["clone", "https://github.com/owner/repo.git", dir]);
});

test("ensureClone errors on a non-empty directory that is not a clone", async () => {
  const dir = tmp();
  writeFileSync(join(dir, "stray.txt"), "content\n");
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return ok();
  };
  await assert.rejects(ensureClone(target(dir), { run }), (error) => {
    assert.ok(error.message.includes(dir));
    assert.ok(!error.message.includes("\n"));
    return true;
  });
  assert.equal(calls.length, 0);
});

test("ensureClone fetches and fast-forwards an existing clone", async () => {
  const dir = tmp();
  mkdirSync(join(dir, ".git"));
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ args, opts });
    return args[0] === "rev-parse" ? ok(`${dir}\n`) : ok();
  };
  const result = await ensureClone(target(dir), { run });
  assert.deepEqual(result, { cloned: false });
  assert.deepEqual(
    calls.map((c) => c.args),
    [
      ["rev-parse", "--show-toplevel"],
      ["fetch", "origin"],
      ["reset", "--hard"],
      ["clean", "-fd"],
      ["checkout", "main"],
      ["merge", "--ff-only", "origin/main"],
    ],
  );
  assert.ok(calls.every((c) => c.opts.cwd === dir));
});

test("ensureClone rejects a damaged .git that resolves to an enclosing repository", async () => {
  const parent = tmp();
  const git = (args, cwd) => procRun("git", args, { cwd });
  try {
    assert.equal((await git(["init", "-q"], parent)).code, 0);
    const dir = join(parent, "targets", "lib");
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    writeFileSync(join(dir, "lib.js"), "x\n");
    const calls = [];
    const run = async (cmd, args, opts) => {
      calls.push(args);
      return procRun(cmd, args, opts);
    };
    await assert.rejects(ensureClone(target(dir), { run }), (error) => {
      assert.match(error.message, /not a git clone/);
      return true;
    });
    assert.deepEqual(calls, [["rev-parse", "--show-toplevel"]]);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("ensureInstalled runs the install command once when node_modules is missing", async () => {
  const dir = tmp();
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return ok();
  };
  const result = await ensureInstalled({ cloneDir: dir, installCommand: "npm ci" }, { run });
  assert.deepEqual(result, { installed: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "npm");
  assert.deepEqual(calls[0].args, ["ci"]);
  assert.equal(calls[0].opts.cwd, dir);
});

test("ensureInstalled skips install when node_modules exists or no command is set", async () => {
  const dir = tmp();
  mkdirSync(join(dir, "node_modules"));
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    return ok();
  };
  assert.deepEqual(await ensureInstalled({ cloneDir: dir, installCommand: "npm ci" }, { run }), {
    installed: false,
    skipped: true,
  });
  assert.equal(calls.length, 0);
  assert.deepEqual(await ensureInstalled({ cloneDir: dir }, { run }), { installed: false });
});

test("prepareBranch reuses an existing branch and reports commits ahead", async () => {
  const dir = tmp();
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    if (args[0] === "rev-parse") return ok();
    if (args[0] === "rev-list") return ok("3\n");
    return ok();
  };
  const result = await prepareBranch(target(dir), "A-1", { run });
  assert.deepEqual(result, { reused: true, hasCommits: true });
  assert.deepEqual(calls[0], ["rev-parse", "--verify", "nightshift/A-1"]);
  assert.deepEqual(calls[1], ["reset", "--hard"]);
  assert.deepEqual(calls[2], ["clean", "-fd"]);
  assert.deepEqual(calls[3], ["checkout", "nightshift/A-1"]);
  assert.deepEqual(calls[4], ["rev-list", "--count", "origin/main..HEAD"]);
});

test("prepareBranch creates a new branch from origin/main", async () => {
  const dir = tmp();
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    if (args[0] === "rev-parse") return { code: 128, stdout: "", stderr: "not found" };
    return ok();
  };
  const result = await prepareBranch(target(dir), "A-1", { run });
  assert.deepEqual(result, { reused: false, hasCommits: false });
  assert.deepEqual(calls[1], ["reset", "--hard"]);
  assert.deepEqual(calls[2], ["clean", "-fd"]);
  assert.deepEqual(calls[3], ["checkout", "-b", "nightshift/A-1", "origin/main"]);
});

test("resetBranch checks out then hard-resets to origin/main", async () => {
  const dir = tmp();
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    return ok();
  };
  const result = await resetBranch(target(dir), "A-1", { run });
  assert.deepEqual(result, { branch: "nightshift/A-1" });
  assert.deepEqual(calls, [
    ["reset", "--hard"],
    ["clean", "-fd"],
    ["checkout", "nightshift/A-1"],
    ["reset", "--hard", "origin/main"],
  ]);
});

test("diffStat sums the numstat output", async () => {
  const run = async () => ok("3\t2\tsrc/a.mjs\n1\t0\tsrc/b.mjs\n");
  const result = await diffStat(target(tmp()), { run });
  assert.deepEqual(result, { files: 2, added: 4, removed: 2 });
});

test("unifiedDiff runs git diff and cuts the output to maxLines", async () => {
  const run = async (cmd, args) => {
    assert.equal(cmd, "git");
    assert.deepEqual(args, ["diff", "origin/main...HEAD"]);
    return ok(Array.from({ length: 5 }, (_, i) => `line ${i}`).join("\n"));
  };
  const result = await unifiedDiff(target(tmp()), { run }, 3);
  assert.equal(result, "line 0\nline 1\nline 2");
});

test("changedFiles lists file names", async () => {
  const run = async () => ok("src/a.mjs\nsrc/b.mjs\n");
  const result = await changedFiles(target(tmp()), { run });
  assert.deepEqual(result, ["src/a.mjs", "src/b.mjs"]);
});

test("commitAll is a no-op when nothing changed", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    return ok("");
  };
  const result = await commitAll(target(tmp()), "fix", { run });
  assert.deepEqual(result, { committed: false });
  assert.equal(calls.length, 1);
});

test("commitAll stages and commits when there are changes", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    if (args[0] === "status") return ok(" M src/a.mjs\n");
    return ok();
  };
  const result = await commitAll(target(tmp()), "fix issue", { run });
  assert.deepEqual(result, { committed: true });
  assert.deepEqual(calls, [
    ["status", "--porcelain"],
    ["add", "--", "src/a.mjs"],
    ["commit", "-m", "fix issue"],
  ]);
});

test("commitAll never stages generated directories", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    if (args[0] === "status") {
      return ok(" M src/a.mjs\n?? .scannerwork/report-task.txt\n?? coverage/lcov.info\n?? node_modules/pkg/index.js\n?? .nyc_output/out.json\n");
    }
    return ok();
  };
  const result = await commitAll(target(tmp()), "fix issue", { run });
  assert.deepEqual(result, { committed: true });
  assert.deepEqual(calls, [
    ["status", "--porcelain"],
    ["add", "--", "src/a.mjs"],
    ["commit", "-m", "fix issue"],
  ]);
});

test("commitAll is a no-op when only generated files changed", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    if (args[0] === "status") return ok("?? .scannerwork/report-task.txt\n?? coverage/lcov.info\n");
    return ok();
  };
  const result = await commitAll(target(tmp()), "fix", { run });
  assert.deepEqual(result, { committed: false });
  assert.deepEqual(calls, [["status", "--porcelain"]]);
});

test("changedPaths keeps real changes and drops generated, renamed and untracked artefact paths", () => {
  const status = [
    "M  src/a.mjs",
    "?? .scannerwork/report-task.txt",
    "?? coverage/lcov.info",
    " D node_modules/pkg/index.js",
    "R  old.js -> src/new.js",
  ].join("\n");
  assert.deepEqual(changedPaths(status), ["src/a.mjs", "src/new.js"]);
  assert.deepEqual(changedPaths(""), []);
});

test("excludeGenerated does not invent a .git directory where no clone exists", () => {
  const dir = tmp();
  assert.deepEqual(excludeGenerated(target(dir)), { written: false });
  assert.equal(existsSync(join(dir, ".git")), false);
});

test("excludeGenerated writes the generated directories once to .git/info/exclude", () => {
  const dir = tmp();
  mkdirSync(join(dir, ".git"));
  const result = excludeGenerated(target(dir));
  assert.deepEqual(result, { written: true });
  const content = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
  for (const line of [".scannerwork/", "coverage/", "node_modules/", ".nyc_output/"]) {
    assert.ok(content.includes(line));
  }
  assert.deepEqual(excludeGenerated(target(dir)), { written: false });
});

test("push force-with-lease", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    return ok();
  };
  const result = await push(target(tmp()), "nightshift/A-1", { run });
  assert.deepEqual(result, { pushed: true });
  assert.deepEqual(calls[0], ["push", "--force-with-lease", "origin", "nightshift/A-1"]);
});

test("findOrCreatePr reuses an existing pull request", async () => {
  const run = async (cmd, args) => {
    if (args[1] === "list") {
      return ok(JSON.stringify([{ number: 7, state: "OPEN", url: "https://github.com/o/r/pull/7", isDraft: false }]));
    }
    return ok();
  };
  const result = await findOrCreatePr(
    target(tmp()),
    "nightshift/A-1",
    { title: "fix", body: "b", draft: false },
    { run },
  );
  assert.deepEqual(result, {
    number: 7,
    state: "OPEN",
    url: "https://github.com/o/r/pull/7",
    created: false,
  });
});

test("findOrCreatePr creates and reports a new pull request", async () => {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ args, opts });
    if (args[1] === "list") {
      const items = calls.filter((c) => c.args[1] === "list").length === 1
        ? []
        : [{ number: 9, state: "OPEN", url: "https://github.com/o/r/pull/9", isDraft: false }];
      return ok(JSON.stringify(items));
    }
    return ok();
  };
  const result = await findOrCreatePr(
    target(tmp()),
    "nightshift/A-1",
    { title: "fix", body: "body", draft: true },
    { run },
  );
  assert.deepEqual(result, {
    number: 9,
    state: "OPEN",
    url: "https://github.com/o/r/pull/9",
    created: true,
  });
  const create = calls.find((c) => c.args[1] === "create");
  assert.deepEqual(create.args, ["pr", "create", "--base", "main", "--head", "nightshift/A-1", "--title", "fix", "--body-file", "-", "--draft"]);
  assert.equal(create.opts.input, "body");
});

test("findOrCreatePr rejects an empty title or body", async () => {
  const run = async (cmd, args) => {
    if (args[1] === "list") return ok("[]");
    return ok();
  };
  await assert.rejects(
    findOrCreatePr(target(tmp()), "nightshift/A-1", { title: "", body: "body" }, { run }),
    /title must be a non-empty string/,
  );
  await assert.rejects(
    findOrCreatePr(target(tmp()), "nightshift/A-1", { title: "fix", body: "   " }, { run }),
    /body must be a non-empty string/,
  );
});

test("findOrCreatePr reports a one-line gh error with the full stderr attached", async () => {
  const run = async (cmd, args) => {
    if (args[1] === "list") return ok("[]");
    return {
      code: 1,
      stdout: "",
      stderr: "must provide `--title` and `--body` when not running interactively\n\nUsage: gh pr create [flags]\n  -a, --assignee login\n",
    };
  };
  await assert.rejects(
    findOrCreatePr(target(tmp()), "nightshift/A-1", { title: "fix", body: "body" }, { run }),
    (error) => {
      assert.equal(error.message, "gh pr create failed: must provide `--title` and `--body` when not running interactively");
      assert.match(error.stderr, /^must provide/);
      assert.ok(!error.message.includes("\n"));
      return true;
    },
  );
});

test("setGateStatus posts the quality-gate status", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    return ok();
  };
  const result = await setGateStatus(
    target(tmp()),
    "abc123",
    { state: "success", description: "gate ok", targetUrl: "https://sonarcloud.io/x" },
    { run },
  );
  assert.equal(result.state, "success");
  assert.equal(result.context, "sonarqube/quality-gate");
  const args = calls[0];
  assert.deepEqual(args.slice(0, 4), ["api", "repos/owner/repo/statuses/abc123", "-X", "POST"]);
  assert.ok(args.includes("state=success"));
  assert.ok(args.includes("context=sonarqube/quality-gate"));
  assert.ok(args.includes("description=gate ok"));
  assert.ok(args.includes("target_url=https://sonarcloud.io/x"));
});

test("mergePr returns alreadyMerged without merging", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    return ok(JSON.stringify({ state: "MERGED" }));
  };
  const result = await mergePr(target(tmp()), 7, { run });
  assert.deepEqual(result, { alreadyMerged: true });
  assert.equal(calls.length, 1);
});

test("mergePr squashes and deletes the branch", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    return args[1] === "view" ? ok(JSON.stringify({ state: "OPEN" })) : ok();
  };
  const result = await mergePr(target(tmp()), 7, { run });
  assert.deepEqual(result, { alreadyMerged: false, merged: true });
  assert.deepEqual(calls[1], ["pr", "merge", "7", "--squash", "--delete-branch"]);
});

test("markDraft and commentPr and headSha use the expected commands", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    return ok(args[0] === "rev-parse" ? "deadbeef\n" : "");
  };
  assert.deepEqual(await markDraft(target(tmp()), 7, { run }), { draft: true });
  assert.deepEqual(await commentPr(target(tmp()), 7, "hello", { run }), { commented: true });
  assert.equal(await headSha(target(tmp()), { run }), "deadbeef");
  assert.ok(calls.some((c) => c[0] === "pr" && c[1] === "ready" && c[3] === "--undo"));
  assert.ok(calls.some((c) => c[0] === "pr" && c[1] === "comment" && c[3] === "--body"));
});

test("markReady marks a draft pull request ready", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    return ok();
  };
  assert.deepEqual(await markReady(target(tmp()), 7, { run }), { draft: false });
  assert.deepEqual(calls[0], ["pr", "ready", "7"]);
});

test("a failed checkout is a one-line crew error", async () => {
  const dir = tmp();
  mkdirSync(join(dir, ".git"));
  try {
    const run = async (cmd, args) => {
      if (args[0] === "rev-parse") return ok(dir);
      if (args[0] === "checkout") {
        return {
          code: 1,
          stdout: "",
          stderr: "error: local changes would be overwritten\nPlease commit or stash\n",
        };
      }
      return ok();
    };
    await assert.rejects(ensureClone(target(dir), { run }), (error) => {
      assert.equal(error.message, "checkout main failed: error: local changes would be overwritten");
      assert.ok(!error.message.includes("\n"));
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanClone discards changes and untracked files but keeps ignored node_modules", async () => {
  const dir = tmp();
  const git = (args) => procRun("git", args, { cwd: dir });
  try {
    assert.equal((await git(["init", "-q"])).code, 0);
    writeFileSync(join(dir, "tracked.txt"), "original\n");
    assert.equal((await git(["add", "tracked.txt"])).code, 0);
    assert.equal(
      (await git(["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "init"])).code,
      0,
    );
    writeFileSync(join(dir, "tracked.txt"), "modified\n");
    writeFileSync(join(dir, "untracked.txt"), "junk\n");
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "dep.js"), "kept\n");
    excludeGenerated(target(dir));
    await cleanClone(target(dir), procRun);
    assert.equal(readFileSync(join(dir, "tracked.txt"), "utf8"), "original\n");
    assert.equal(existsSync(join(dir, "untracked.txt")), false);
    assert.equal(readFileSync(join(dir, "node_modules", "dep.js"), "utf8"), "kept\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findPr returns the existing pull request or null", async () => {
  const empty = async (cmd, args) => ok("[]");
  assert.equal(await findPr(target(tmp()), "nightshift/A-1", { run: empty }), null);

  const run = async (cmd, args) =>
    ok(JSON.stringify([{ number: 3, state: "OPEN", url: "https://github.com/o/r/pull/3", isDraft: true }]));
  assert.deepEqual(await findPr(target(tmp()), "nightshift/A-1", { run }), {
    number: 3,
    state: "OPEN",
    url: "https://github.com/o/r/pull/3",
  });
});
