/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/admin/llm-config + /api/admin/llm-models — ported from
 * src/app/api/admin/{llm-config,llm-models}.
 *
 * Workbench change: the LLM API key is NOT stored here anymore — it lives in
 * APP_SECRETS (consumed by the memo-generate Lambda). This page now manages only
 * provider / model / system-prompt. Model lists are static (dynamic per-key
 * fetching needs the key, which is server-only) — note for a future Lambda.
 */
import { client } from "./_shared";

const ANTHROPIC_MODELS = [
  "claude-opus-4-5", "claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4-0", "claude-sonnet-4-0",
  "claude-3-7-sonnet-20250219", "claude-3-5-sonnet-20241022", "claude-3-5-haiku-20241022", "claude-3-opus-20240229",
];
const OPENAI_MODELS = ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "o1", "o1-mini", "o3-mini"];
const GEMINI_MODELS = ["gemini-1.5-pro", "gemini-1.5-flash", "gemini-2.0-flash", "gemini-2.5-pro"];

async function getConfigRow(): Promise<any> {
  return (await client.models.LlmConfig.list({ limit: 1 })).data?.[0] ?? null;
}

function shape(config: any) {
  return {
    configured: true,
    provider: config.provider,
    model: config.model,
    // Key is managed via APP_SECRETS, not stored in the DB.
    maskedKey: "•••• (managed via APP_SECRETS)",
    customSystemPrompt: config.customSystemPrompt ?? null,
  };
}

export async function getLlmConfig(): Promise<any> {
  const config = await getConfigRow();
  if (!config) return { configured: false };
  return shape(config);
}

export async function postLlmConfig(body: any): Promise<any> {
  const { provider, model, customSystemPrompt } = body;
  const existing = await getConfigRow();

  // System-prompt-only update.
  if (!provider && customSystemPrompt !== undefined) {
    if (!existing) throw new Error("No LLM provider configured yet.");
    const updated = (await client.models.LlmConfig.update({ id: existing.id, customSystemPrompt: customSystemPrompt ?? null })).data;
    return shape(updated);
  }
  if (!provider) throw new Error("provider is required");

  const data: any = { provider, model: model || null };
  if (customSystemPrompt !== undefined) data.customSystemPrompt = customSystemPrompt ?? null;
  const saved = existing
    ? (await client.models.LlmConfig.update({ id: existing.id, ...data })).data
    : (await client.models.LlmConfig.create(data)).data;
  return shape(saved);
}

export async function deleteLlmConfig(): Promise<any> {
  const existing = await getConfigRow();
  if (existing) await client.models.LlmConfig.delete({ id: existing.id });
  return { configured: false };
}

export async function llmModels(body: any): Promise<any> {
  const provider = body?.provider;
  if (provider === "openai") return { models: OPENAI_MODELS };
  if (provider === "anthropic") return { models: ANTHROPIC_MODELS };
  if (provider === "gemini") return { models: GEMINI_MODELS };
  throw new Error(`Unknown provider: ${provider}`);
}
