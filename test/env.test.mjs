import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnv, requireEnv } from "../src/env.mjs";

function tempEnv(contents) {
  const dir = mkdtempSync(join(tmpdir(), "crew-env-"));
  const file = join(dir, ".env");
  writeFileSync(file, contents);
  return { dir, file };
}

test("loadEnv parses KEY=VALUE, comments and quotes", () => {
  const { dir, file } = tempEnv('FOO=bar\n# comment\nBAZ="hello world"\nNO_EQ\n');
  const prevFoo = process.env.FOO;
  const prevBaz = process.env.BAZ;
  delete process.env.FOO;
  delete process.env.BAZ;
  try {
    const count = loadEnv({ path: file });
    assert.equal(count, 2);
    assert.equal(process.env.FOO, "bar");
    assert.equal(process.env.BAZ, "hello world");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (prevFoo === undefined) delete process.env.FOO;
    else process.env.FOO = prevFoo;
    if (prevBaz === undefined) delete process.env.BAZ;
    else process.env.BAZ = prevBaz;
  }
});

test("loadEnv does not override existing values", () => {
  const { dir, file } = tempEnv("FOO=new\n");
  const prev = process.env.FOO;
  process.env.FOO = "existing";
  try {
    loadEnv({ path: file });
    assert.equal(process.env.FOO, "existing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.FOO;
    else process.env.FOO = prev;
  }
});

test("loadEnv returns 0 for a missing file", () => {
  assert.equal(loadEnv({ path: join(tmpdir(), "does-not-exist.env") }), 0);
});

test("requireEnv returns values and throws listing missing names", () => {
  const prevFoo = process.env.FOO;
  const prevMissing = process.env.REQ_MISSING;
  process.env.FOO = "x";
  delete process.env.REQ_MISSING;
  try {
    assert.deepEqual(requireEnv(["FOO"]), { FOO: "x" });
    assert.throws(
      () => requireEnv(["FOO", "REQ_MISSING"]),
      /Missing required environment variables: REQ_MISSING/,
    );
  } finally {
    if (prevFoo === undefined) delete process.env.FOO;
    else process.env.FOO = prevFoo;
    if (prevMissing === undefined) delete process.env.REQ_MISSING;
    else process.env.REQ_MISSING = prevMissing;
  }
});
