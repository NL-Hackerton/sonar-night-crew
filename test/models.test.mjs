import { test } from "node:test";
import assert from "node:assert/strict";
import { CREW_ROUTER_ID, crewModel, crewProviderSpecs } from "../src/models.mjs";

test("crewProviderSpecs starts with DeepSeek and adds Groq only when enabled", () => {
  assert.deepEqual(crewProviderSpecs({ groq: false }), ["deepseek:deepseek-chat"]);
  assert.deepEqual(crewProviderSpecs({ groq: true }), [
    "deepseek:deepseek-chat",
    "groq:openai/gpt-oss-120b",
  ]);
});

test("crewProviderSpecs reads GROQ_API_KEY from the process env by default", () => {
  const prev = process.env.GROQ_API_KEY;
  try {
    delete process.env.GROQ_API_KEY;
    assert.deepEqual(crewProviderSpecs(), ["deepseek:deepseek-chat"]);
    process.env.GROQ_API_KEY = "present";
    assert.deepEqual(crewProviderSpecs(), [
      "deepseek:deepseek-chat",
      "groq:openai/gpt-oss-120b",
    ]);
  } finally {
    if (prev === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prev;
  }
});

test("crewModel builds a router with the crew id without sending a request", () => {
  const model = crewModel({}, { groq: false });
  assert.equal(model.id, CREW_ROUTER_ID);

  const withGroq = crewModel({}, { groq: true });
  assert.equal(withGroq.id, CREW_ROUTER_ID);
});
