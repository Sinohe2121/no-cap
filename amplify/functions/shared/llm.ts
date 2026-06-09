/**
 * Shared multi-provider LLM helper for the AI Lambdas (memo generation, audit
 * commentary, flux analysis…). Ported from the inline `callLlm` in
 * src/app/api/memos/generate/route.ts.
 *
 * Workbench change: the API key no longer comes from the LlmConfig DB row — it
 * is injected per-provider from APP_SECRETS via secret() at deploy time and read
 * here from process.env. Provider + model still come from the LlmConfig Data
 * model (read by the calling handler and passed in).
 */

export const PROVIDER_DEFAULTS: Record<string, string> = {
  openai: "gpt-4o",
  anthropic: "claude-3-5-sonnet-20241022",
  gemini: "gemini-1.5-pro",
};

/** Resolve the provider's API key from the function environment (secret-injected). */
function keyFor(provider: string): string {
  const key =
    provider === "openai" ? process.env.OPENAI_API_KEY
    : provider === "anthropic" ? process.env.ANTHROPIC_API_KEY
    : provider === "gemini" ? process.env.GEMINI_API_KEY
    : undefined;
  if (!key) throw new Error(`Missing API key for provider "${provider}" (set it in APP_SECRETS).`);
  return key;
}

export async function callLlm(provider: string, model: string, prompt: string): Promise<string> {
  const apiKey = keyFor(provider);

  if (provider === "openai") {
    const OpenAI = (await import("openai")).default;
    const client = new OpenAI({ apiKey });
    const res = await client.chat.completions.create({
      model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 3000,
    });
    return res.choices[0]?.message?.content ?? "";
  }

  if (provider === "anthropic") {
    const Anthropic = (await import("@anthropic-ai/sdk")).default;
    const client = new Anthropic({ apiKey });
    const res = await client.messages.create({
      model,
      max_tokens: 3000,
      messages: [{ role: "user", content: prompt }],
    });
    const block = res.content[0];
    return block.type === "text" ? block.text : "";
  }

  if (provider === "gemini") {
    const { GoogleGenerativeAI } = await import("@google/generative-ai");
    const genAI = new GoogleGenerativeAI(apiKey);
    const geminiModel = genAI.getGenerativeModel({ model });
    const res = await geminiModel.generateContent(prompt);
    return res.response.text();
  }

  throw new Error(`Unknown provider: ${provider}`);
}
