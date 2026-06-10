/**
 * Jira integration endpoints for the /api adapter.
 *
 * Two kinds of handler live here:
 *  - DATA-ONLY (run fully in the browser against GlobalConfig): get/save config
 *    and read the last-sync timestamp. These mirror the source jira-config GET /
 *    POST-save and jira-sync GET routes.
 *  - PROXY (delegate to the jira-proxy Lambda, since the browser can't call
 *    *.atlassian.net directly): test connection, list fields, ticket sync,
 *    user-id sync. These map to the `jiraProxy(action)` custom mutation.
 */
import { client, listAll, findGlobalConfig } from "./_shared";

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Custom mutations declared with `.returns(a.json())` map to the AppSync
 * AWSJSON scalar, which travels over the wire as a JSON *string*. Depending on
 * the aws-amplify client version, `res.data` may arrive already-parsed (object)
 * or as that raw string. If it's a string, the caller reading `.ok`/`.message`
 * off it gets `undefined` — which is exactly why Test Connection rendered an
 * error icon with no detail text. Normalize to an object defensively.
 */
function unwrapJson(data: any): any {
  if (typeof data === "string") {
    try {
      return JSON.parse(data);
    } catch {
      return { ok: false, message: data, error: data };
    }
  }
  return data;
}

const JIRA_KEYS = [
  "jira_host",
  "jira_user_email",
  "jira_api_token",
  "jira_project_keys",
  "jira_sync_days",
  "jira_last_sync",
  "jira_custom_fields",
];

const SAFE_LABEL: Record<string, string> = {
  jira_host: "Jira Host URL",
  jira_user_email: "Jira Account Email",
  jira_api_token: "Jira API Token",
  jira_project_keys: "Jira Project Keys",
  jira_sync_days: "Sync Window (days)",
  jira_last_sync: "Last Sync",
  jira_custom_fields: "Import Columns",
};

/** GET /api/integrations/jira-config — current config with the token masked. */
export async function getJiraConfig(): Promise<any> {
  const rows = (await listAll(client.models.GlobalConfig)).filter((r) => JIRA_KEYS.includes(r.key));
  const config: Record<string, string> = {};
  for (const row of rows) {
    config[row.key] = row.key === "jira_api_token" ? "••••••••" : row.value;
  }
  return {
    config,
    isConfigured: !!(config.jira_host && config.jira_user_email && config.jira_api_token),
  };
}

/** POST /api/integrations/jira-config (no action) — upsert config fields. */
export async function saveJiraConfig(body: Record<string, any>): Promise<any> {
  const updates: { key: string; value: string }[] = [];
  for (const key of JIRA_KEYS) {
    if (body[key] !== undefined && body[key] !== "" && body[key] !== "••••••••") {
      updates.push({ key, value: String(body[key]).trim() });
    }
  }
  if (updates.length === 0) {
    throw Object.assign(new Error("No valid fields provided"), { status: 400 });
  }

  // No native upsert in Amplify Data → list-then-write per key.
  const existing = (await listAll(client.models.GlobalConfig)).filter((r) => JIRA_KEYS.includes(r.key));
  const byKey = new Map(existing.map((r) => [r.key, r]));
  for (const { key, value } of updates) {
    const row = byKey.get(key);
    if (row) await client.models.GlobalConfig.update({ id: row.id, value });
    else await client.models.GlobalConfig.create({ key, value, label: SAFE_LABEL[key] || key });
  }
  return { ok: true, saved: updates.map((u) => u.key) };
}

/** GET /api/integrations/jira-sync — last sync timestamp. */
export async function getJiraLastSync(): Promise<any> {
  const row = await findGlobalConfig("jira_last_sync");
  return { lastSync: row?.value ?? null };
}

/**
 * Invoke the jira-proxy Lambda for a credential-bearing action.
 *
 * Returns the Lambda's JSON payload. On a framework-level failure (mutation
 * not authorized, missing on the generated client, GraphQL/network error) it
 * returns a shape-compatible error object rather than throwing — so the
 * integrations page renders the real message instead of a blank red box.
 * `message` is what Test Connection / Load Fields read; `error` is what Sync /
 * Sync-Users read.
 */
export async function jiraProxy(
  action: "test" | "fields" | "sync" | "sync-users" | "preview" | "import" | "ticket",
  payload?: Record<string, any>,
): Promise<any> {
  let res: any;
  try {
    // AWSJSON arguments must be sent as a JSON *string* (same as the bambooHr
    // rows arg) — passing a raw object makes AppSync reject the variable.
    res = await client.mutations.jiraProxy(
      payload === undefined ? { action } : { action, payload: JSON.stringify(payload) },
    );
  } catch (e: any) {
    const msg = e?.message || "Jira request failed (client error)";
    return { ok: false, message: msg, error: msg };
  }
  if (res?.errors?.length) {
    const msg = res.errors.map((x: any) => x?.message).filter(Boolean).join("; ") || "Jira request failed";
    return { ok: false, message: msg, error: msg };
  }
  return unwrapJson(res.data);
}
