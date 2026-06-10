import { getAmplifyDataClientConfig } from "@aws-amplify/backend/function/runtime";
import { env } from "$amplify/env/flux-analysis";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../data/resource";

const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

import { callLlm } from "../shared/llm";
import { PROVIDER_DEFAULTS, buildFluxPrompt } from "./prompt";

export const handler: Schema["fluxAnalysis"]["functionHandler"] = async (event) => {
  const { comparisonData, prompt, labelA, labelB } = event.arguments as any;
  if (!comparisonData || !prompt) throw new Error("comparisonData and prompt are required");
  let data: any;
  try {
    data = typeof comparisonData === "string" ? JSON.parse(comparisonData) : comparisonData;
  } catch {
    throw new Error("comparisonData is not valid JSON");
  }
  if (!data?.periodA || !data?.periodB) throw new Error("comparisonData must include periodA and periodB");

  const cfg = (await client.models.LlmConfig.list({ limit: 1 })).data?.[0];
  if (!cfg) throw new Error("No LLM provider configured. Go to Admin → AI Configuration.");
  const model = cfg.model || PROVIDER_DEFAULTS[cfg.provider] || "gpt-4o";

  const fullPrompt = buildFluxPrompt(labelA || "Period A", labelB || "Period B", data.periodA, data.periodB, prompt);
  const commentary = await callLlm(cfg.provider, model, fullPrompt);
  return { commentary } as unknown as ReturnType<typeof JSON.parse>;
};
