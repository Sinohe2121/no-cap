import { defineFunction, secret } from "@aws-amplify/backend";

/**
 * flux-analysis — AI flux/variance commentary, ported from
 * src/app/api/reports/flux-analysis/route.ts. Same AI-Lambda pattern as
 * memo-generate: provider/model from LlmConfig, API keys from APP_SECRETS via
 * secret(). Exposed as the `fluxAnalysis` custom mutation.
 */
export const fluxAnalysis = defineFunction({
  name: "flux-analysis",
  timeoutSeconds: 120,
  memoryMB: 1024,
  environment: {
    OPENAI_API_KEY: secret("OPENAI_API_KEY"),
    ANTHROPIC_API_KEY: secret("ANTHROPIC_API_KEY"),
    GEMINI_API_KEY: secret("GEMINI_API_KEY"),
  },
});
