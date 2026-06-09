import { defineFunction, secret } from "@aws-amplify/backend";

/**
 * memo-generate — AI policy-memo generator, ported from
 * src/app/api/memos/generate/route.ts. Canonical AI-Lambda pattern: provider +
 * model come from the LlmConfig Data model; the API keys are injected from
 * APP_SECRETS via secret() (resolved at deploy time → process.env).
 *
 * NOTE: secret() resolves at DEPLOY time. All three keys must exist in
 * APP_SECRETS before the first deploy that includes this function, even if only
 * one provider is used (set placeholder values for the unused providers).
 *
 * Deferred vs. the Next.js route: the optional sample-document upload (PDF/DOCX
 * via multipart) is not in this custom mutation — file upload needs a function
 * URL + base64 handling. Tracked as a follow-up (see PR body).
 */
export const memoGenerate = defineFunction({
  name: "memo-generate",
  timeoutSeconds: 120,
  memoryMB: 1024,
  environment: {
    OPENAI_API_KEY: secret("OPENAI_API_KEY"),
    ANTHROPIC_API_KEY: secret("ANTHROPIC_API_KEY"),
    GEMINI_API_KEY: secret("GEMINI_API_KEY"),
  },
});
