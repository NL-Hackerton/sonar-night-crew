import { createProviderFromModel, modelRouter } from "@future-agi/omega-core";

export const CREW_ROUTER_ID = "crew-model";
const DEEPSEEK_MODEL = "deepseek:deepseek-chat";
const GROQ_MODEL = "groq:openai/gpt-oss-120b";

/**
 * Model specs the crew's own agents run on: DeepSeek first, Groq only when it
 * is enabled. Kept separate from `crewModel` so tests can assert the fallback
 * without building providers or calling a model.
 */
export function crewProviderSpecs({ groq = Boolean(process.env.GROQ_API_KEY) } = {}) {
  const specs = [DEEPSEEK_MODEL];
  if (groq) specs.push(GROQ_MODEL);
  return specs;
}

/**
 * The model provider the crew's own agents run on: a router that tries DeepSeek
 * first and falls back to Groq when `GROQ_API_KEY` is set. API keys are read
 * lazily from `env` when a request is sent, so building this needs no network.
 */
export function crewModel(env = process.env, { groq = Boolean(env.GROQ_API_KEY) } = {}) {
  const providers = crewProviderSpecs({ groq }).map((spec) =>
    createProviderFromModel(spec, { env }),
  );
  return modelRouter({ id: CREW_ROUTER_ID, providers });
}
