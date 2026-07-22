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
import { client, listAll, findGlobalConfig, parsePeriodLabel, periodLabelsThrough } from "./_shared";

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
  "jira_story_points_field",
];

const SAFE_LABEL: Record<string, string> = {
  jira_host: "Jira Host URL",
  jira_user_email: "Jira Account Email",
  jira_api_token: "Jira API Token",
  jira_project_keys: "Jira Project Keys",
  jira_sync_days: "Sync Window (days)",
  jira_last_sync: "Last Sync",
  jira_custom_fields: "Import Columns",
  jira_story_points_field: "Story Points Field ID",
};

/** GET /api/integrations/jira-config — current config with the token masked. */
export async function getJiraConfig(): Promise<any> {
  const rows = (await listAll(client.models.GlobalConfig)).filter((r) => [...JIRA_KEYS, "jira_api_token_set"].includes(r.key));
  const config: Record<string, string> = {};
  let tokenSet = false;
  for (const row of rows) {
    if (row.key === "jira_api_token_set") { tokenSet = row.value === "true"; continue; }
    config[row.key] = row.key === "jira_api_token" ? "••••••••" : row.value;
  }
  // The token now lives in the write-only IntegrationSecret model; the Lambda
  // maintains a non-secret jira_api_token_set marker so the UI can show
  // "configured" without ever reading the token.
  if (tokenSet && !config.jira_api_token) config.jira_api_token = "••••••••";
  return {
    config,
    isConfigured: !!(config.jira_host && config.jira_user_email && config.jira_api_token),
  };
}

/** POST /api/integrations/jira-config (no action) — upsert config fields.
 *  Non-secret fields write GlobalConfig directly; the API token routes through
 *  the Lambda's save-secret action into the write-only IntegrationSecret model. */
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

  const secretUpdates = updates.filter((u) => u.key === "jira_api_token");
  const plainUpdates = updates.filter((u) => u.key !== "jira_api_token");
  for (const { key, value } of secretUpdates) {
    const res = await jiraProxy("save-secret", { key, value });
    if (res?.ok === false) return res;
  }

  // No native upsert in Amplify Data → list-then-write per key.
  const existing = (await listAll(client.models.GlobalConfig)).filter((r) => JIRA_KEYS.includes(r.key));
  const byKey = new Map(existing.map((r) => [r.key, r]));
  for (const { key, value } of plainUpdates) {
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
  action: "test" | "fields" | "sync" | "sync-users" | "preview" | "import" | "import-finalize" | "ticket" | "save-secret",
  payload?: Record<string, any>,
): Promise<any> {
  let res: any;
  try {
    // AWSJSON arguments must be sent as a JSON *string* — passing a raw
    // object makes AppSync reject the variable.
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

// ─── Orchestrated preview/import — Vercel-parity for big periods ─────────────
// AppSync hard-caps every resolver call at 30s, so a single Lambda call can't
// scan a large Jira instance or write 1000+ tickets the way the original
// Next.js server routes could. Instead, the BROWSER plays the long-running
// orchestrator (the role Vercel's server played): it loops small Lambda chunks
// with no overall time limit, then computes the cross-chunk pieces (missing
// carry-forwards, prior-period filters) directly against the Data client.

const labelChronoKey = (label: string | null): number | null => {
  if (!label) return null;
  const p = parsePeriodLabel(label);
  return p ? p.year * 12 + (p.month - 1) : null;
};

/** Full sync: loop Lambda chunks until the cursor is exhausted — one call
 *  paginating a large Jira instance blows AppSync's hard 30s resolver cap. */
export async function jiraSyncFull(): Promise<any> {
  let cursor: { keyIdx?: number; pageToken?: string } | undefined = undefined;
  let synced = 0, skipped = 0, errors = 0;
  const byProject: Record<string, number> = {};
  const unmatched = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const r: any = await jiraProxy("sync", cursor ? { cursor } : undefined);
    if (r?.error || r?.ok === false || r?.configRequired) return r;
    synced += r.synced ?? 0;
    skipped += r.skipped ?? 0;
    errors += r.errors ?? 0;
    for (const [k, v] of Object.entries(r.byProject ?? {})) byProject[k] = (byProject[k] || 0) + (v as number);
    for (const id of r.unmatchedAccountIds ?? []) unmatched.add(id);
    if (r.done !== false) break;
    cursor = r.cursor;
  }
  const projectSummary = Object.entries(byProject).map(([k, v]) => `${k}: ${v}`).join(", ");
  return {
    message: `Synced ${synced} ticket${synced !== 1 ? "s" : ""}${skipped > 0 ? ` (${skipped} skipped — no matching developer)` : ""}${errors > 0 ? ` (${errors} errors)` : ""}`,
    synced, skipped, errors, byProject, projectSummary,
    unmatchedAccountIds: unmatched.size > 0 ? Array.from(unmatched) : undefined,
  };
}

/** Full-universe preview: loop Lambda chunks until Jira pagination exhausts. */
export async function jiraPreviewFull(body: any): Promise<any> {
  const params = {
    startDate: body?.startDate,
    endDate: body?.endDate,
    rosterOnly: body?.rosterOnly,
    year: body?.year,
    month: body?.month,
  };

  const newInPeriod: any[] = [];
  const carryForwardMatched: any[] = [];
  const carryForwardUnexpected: any[] = [];
  const fetchedKeys = new Set<string>();
  const seenTicketIds = new Set<string>();
  let customFieldsConfig: any[] = [];
  let periodLabel: string | null = null;
  let previousPeriodLabel: string | null = null;

  let pageToken: string | null = null;
  do {
    const r: any = await jiraProxy("preview", pageToken ? { ...params, pageToken } : params);
    if (r?.__error) return r;
    if (r?.ok === false) return r;

    customFieldsConfig = r.customFieldsConfig ?? customFieldsConfig;
    periodLabel = r.periodLabel ?? periodLabel;
    previousPeriodLabel = r.previousPeriodLabel ?? previousPeriodLabel;
    for (const k of r.fetchedKeys ?? []) fetchedKeys.add(k);
    // Dedupe across chunks by ticketId (Jira pagination can shift between calls).
    for (const row of r.buckets?.newInPeriod ?? []) {
      if (!seenTicketIds.has(row.ticketId)) { seenTicketIds.add(row.ticketId); newInPeriod.push(row); }
    }
    for (const row of r.buckets?.carryForwardMatched ?? []) {
      if (!seenTicketIds.has(row.ticketId)) { seenTicketIds.add(row.ticketId); carryForwardMatched.push(row); }
    }
    for (const row of r.buckets?.carryForwardUnexpected ?? []) {
      if (!seenTicketIds.has(row.ticketId)) { seenTicketIds.add(row.ticketId); carryForwardUnexpected.push(row); }
    }
    pageToken = r.nextPageToken ?? null;
  } while (pageToken);

  // ── Cross-chunk: Audit-A missing carry-forwards (needs the FULL key set) ──
  const { year, month } = params;
  let missingCarryForwards: any[] = [];
  if (year && month && previousPeriodLabel) {
    const currentKey = year * 12 + (month - 1);
    const [allTickets, developers] = await Promise.all([
      listAll(client.models.JiraTicket),
      listAll(client.models.Developer),
    ]);
    const devNameById = new Map(developers.map((d: any) => [d.id, d.name]));
    const priorPeriodExists = allTickets.some((t: any) => {
      const k = labelChronoKey(t.importPeriod ?? null);
      return k !== null && k < currentKey;
    });
    if (priorPeriodExists) {
      const priorLabels = new Set(
        periodLabelsThrough(year, month).filter((l) => {
          const k = labelChronoKey(l);
          return k !== null && k < currentKey;
        }),
      );
      const startOfCurrent = new Date(year, month - 1, 1);
      missingCarryForwards = allTickets
        .filter((t: any) => {
          if (!priorLabels.has(t.importPeriod)) return false;
          const resolved = t.resolutionDate ? new Date(t.resolutionDate) : null;
          const stillOpen = !resolved || resolved >= startOfCurrent;
          return stillOpen && !fetchedKeys.has(t.ticketId);
        })
        .map((t: any) => ({
          ticketId: t.ticketId,
          importPeriod: t.importPeriod,
          resolutionDate: t.resolutionDate ?? null,
          assigneeName: t.assigneeId ? devNameById.get(t.assigneeId) ?? null : null,
          summary: t.summary,
          customFields: t.customFields ?? {},
        }));
    }
  }

  // ── Cross-chunk: prior period's saved column filters for UI pre-fill ──
  let previousPeriodFilters: Record<string, string[]> | null = null;
  if (previousPeriodLabel) {
    // Paginated filtered read — limit:1 + filter misses rows on DynamoDB.
    const priorFilter = (
      await listAll(client.models.JiraImportFilter, { filter: { importPeriod: { eq: previousPeriodLabel } } })
    )[0];
    if (priorFilter?.columnFilters) {
      const cf = typeof priorFilter.columnFilters === "string"
        ? (() => { try { return JSON.parse(priorFilter.columnFilters); } catch { return null; } })()
        : priorFilter.columnFilters;
      if (cf && typeof cf === "object") previousPeriodFilters = cf as Record<string, string[]>;
    }
  }

  return {
    tickets: [...newInPeriod, ...carryForwardMatched, ...carryForwardUnexpected],
    customFieldsConfig,
    buckets: { newInPeriod, carryForwardMatched, carryForwardUnexpected, missingCarryForwards },
    periodLabel,
    previousPeriodLabel,
    previousPeriodFilters,
  };
}

/** Any-size import: write tickets in Lambda chunks, then one finalize pass. */
export async function jiraImportFull(body: any): Promise<any> {
  const tickets: any[] = body?.tickets ?? [];
  const importPeriod = body?.importPeriod ?? null;
  const columnFilters = body?.columnFilters ?? null;

  const CHUNK = 300;
  let importedCount = 0;
  let updatedCount = 0;
  let failedCount = 0;
  const writeErrors: string[] = [];
  const projectsCreatedNames = new Set<string>();
  for (let i = 0; i < tickets.length; i += CHUNK) {
    const r: any = await jiraProxy("import", { tickets: tickets.slice(i, i + CHUNK), importPeriod });
    if (r?.__error) return r;
    if (r?.ok === false) return r;
    importedCount += r.importedCount ?? 0;
    updatedCount += r.updatedCount ?? 0;
    failedCount += r.failedCount ?? 0;
    if (writeErrors.length < 5) writeErrors.push(...(r.errors ?? []));
    for (const n of r.projectsCreatedNames ?? []) projectsCreatedNames.add(n);
  }

  // Every row failed → this is an error, not a success with zeros. Surface the
  // real per-row reason so the cause is visible (not a silent no-op import).
  if (importedCount + updatedCount === 0 && failedCount > 0) {
    return { __status: 500, __error: `Import failed — ${failedCount} ticket write(s) rejected. First error: ${writeErrors[0] ?? "unknown"}` };
  }

  // keepTicketIds defines the period's ticket set: finalize deletes rows
  // stamped with this importPeriod that aren't in the current selection
  // (leftovers from an earlier, broader import of the same period). Booked
  // rows (allocatedAmount > 0) are never deleted.
  const fin: any = await jiraProxy("import-finalize", {
    importPeriod,
    columnFilters,
    keepTicketIds: tickets.map((t: any) => t.ticketId),
  });
  if (fin?.__error) return fin;
  if (fin?.ok === false) return fin;

  return {
    message: failedCount > 0
      ? `Import partially successful — ${failedCount} ticket(s) failed. First error: ${writeErrors[0] ?? "unknown"}`
      : "Import successful",
    importedCount,
    updatedCount,
    failedCount,
    errors: writeErrors.slice(0, 5),
    projectsCreated: projectsCreatedNames.size,
    projectsCreatedNames: Array.from(projectsCreatedNames),
    costsUpdated: fin.costsUpdated ?? 0,
    removedStale: fin.removedStale ?? 0,
    keptBooked: fin.keptBooked ?? 0,
  };
}
