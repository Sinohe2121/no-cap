/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * BambooHR config (client-side GlobalConfig CRUD). The directory sync/import
 * delegates to the bamboohr Lambda. Ported from
 * src/app/api/integrations/bamboohr-config + bamboohr.
 */
import { client, listAll } from "./_shared";

const BAMBOO_KEYS = ["bamboo_subdomain", "bamboo_api_key"];
const BAMBOO_LABELS: Record<string, string> = { bamboo_subdomain: "BambooHR Subdomain", bamboo_api_key: "BambooHR API Key" };

export async function getBambooConfig(): Promise<any> {
  const rows = (await listAll(client.models.GlobalConfig)).filter((r) => BAMBOO_KEYS.includes(r.key));
  const config: Record<string, string> = {};
  for (const r of rows) config[r.key] = r.key === "bamboo_api_key" ? "••••••••" : r.value;
  return { config, isConfigured: !!(config.bamboo_subdomain && config.bamboo_api_key) };
}

export async function saveBambooConfig(body: any): Promise<any> {
  const existing = (await listAll(client.models.GlobalConfig)).filter((r) => BAMBOO_KEYS.includes(r.key));
  const byKey = new Map(existing.map((r) => [r.key, r]));
  for (const key of BAMBOO_KEYS) {
    const val = body[key];
    if (val && val !== "" && val !== "••••••••") {
      const ex = byKey.get(key);
      if (ex) await client.models.GlobalConfig.update({ id: ex.id, value: String(val).trim() });
      else await client.models.GlobalConfig.create({ key, value: String(val).trim(), label: BAMBOO_LABELS[key] });
    }
  }
  return { ok: true };
}
