/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * BambooHR config. Non-secret config (subdomain) is client-side GlobalConfig
 * CRUD; the API key is saved via the jira-proxy Lambda's save-secret action
 * into the write-only IntegrationSecret model (clients can't read it back).
 * The directory sync/import delegates to the bamboohr Lambda.
 */
import { client, listAll } from "./_shared";
import { jiraProxy } from "./jira";

const BAMBOO_KEYS = ["bamboo_subdomain", "bamboo_api_key"];
const BAMBOO_LABELS: Record<string, string> = { bamboo_subdomain: "BambooHR Subdomain", bamboo_api_key: "BambooHR API Key" };

export async function getBambooConfig(): Promise<any> {
  const rows = (await listAll(client.models.GlobalConfig)).filter((r) => [...BAMBOO_KEYS, "bamboo_api_key_set"].includes(r.key));
  const config: Record<string, string> = {};
  let keySet = false;
  for (const r of rows) {
    if (r.key === "bamboo_api_key_set") { keySet = r.value === "true"; continue; }
    config[r.key] = r.key === "bamboo_api_key" ? "••••••••" : r.value;
  }
  if (keySet && !config.bamboo_api_key) config.bamboo_api_key = "••••••••";
  return { config, isConfigured: !!(config.bamboo_subdomain && config.bamboo_api_key) };
}

export async function saveBambooConfig(body: any): Promise<any> {
  const existing = (await listAll(client.models.GlobalConfig)).filter((r) => BAMBOO_KEYS.includes(r.key));
  const byKey = new Map(existing.map((r) => [r.key, r]));
  for (const key of BAMBOO_KEYS) {
    const val = body[key];
    if (!val || val === "" || val === "••••••••") continue;
    if (key === "bamboo_api_key") {
      // Secret: server-side upsert into IntegrationSecret (also migrates away
      // any legacy world-readable GlobalConfig copy).
      const res = await jiraProxy("save-secret", { key, value: String(val).trim() });
      if (res?.ok === false) return res;
      continue;
    }
    const ex = byKey.get(key);
    if (ex) await client.models.GlobalConfig.update({ id: ex.id, value: String(val).trim() });
    else await client.models.GlobalConfig.create({ key, value: String(val).trim(), label: BAMBOO_LABELS[key] });
  }
  return { ok: true };
}
