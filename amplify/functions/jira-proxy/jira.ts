/**
 * Jira operations — ported from the pre-workbench Next.js routes
 * (src/app/api/integrations/jira-config, jira-sync, jira/sync-users). The Jira
 * REST calls and shaping are unchanged; the only seam that moved is data access
 * (Prisma → the Amplify Data client passed in as `client`). Credentials live in
 * the GlobalConfig model and are read at runtime.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { listAll, inChunks } from "../shared/dynamo";

// Config keys stored in GlobalConfig (mirrors the source route's JIRA_KEYS).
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

/** Normalize a Jira issue-type string to our internal representation
 *  (verbatim copy of src/lib/jiraUtils.normalizeIssueType — amplify can't
 *  import from src/). */
export function normalizeIssueType(jiraType: string): string {
  const t = jiraType.toUpperCase();
  if (t === "STORY" || t === "USER STORY") return "STORY";
  if (t === "BUG" || t === "DEFECT") return "BUG";
  if (t === "EPIC") return "EPIC";
  if (t === "SUBTASK" || t === "SUB-TASK") return "SUBTASK";
  return "TASK";
}

/** Read the (small) GlobalConfig table into a key→value map, overlaying the
 *  write-only IntegrationSecret rows (API tokens). Legacy installs may still
 *  have tokens in GlobalConfig until the first re-save migrates them. */
async function loadConfig(client: any): Promise<Record<string, string>> {
  const rows = await listAll(client.models.GlobalConfig);
  const cfg: Record<string, string> = {};
  for (const row of rows) cfg[row.key] = row.value;
  const secrets = await listAll(client.models.IntegrationSecret);
  for (const row of secrets) cfg[row.key] = row.value;
  return cfg;
}

// Secrets the client may save (write-only model — the browser can't read them
// back, so the upsert-by-key has to happen here, server-side).
const SECRET_KEYS = new Set(["jira_api_token"]);

export async function saveSecret(client: any, payload: { key?: string; value?: string }): Promise<any> {
  const key = String(payload?.key || "");
  const value = String(payload?.value || "");
  if (!SECRET_KEYS.has(key)) return { ok: false, message: `Unknown secret key: ${key}` };
  if (!value || value === "••••••••") return { ok: false, message: "Secret value required" };
  const existing = await listAll(client.models.IntegrationSecret, { filter: { key: { eq: key } } });
  if (existing.length > 0) {
    await client.models.IntegrationSecret.update({ id: existing[0].id, value });
    for (const dupe of existing.slice(1)) await client.models.IntegrationSecret.delete({ id: dupe.id });
  } else {
    await client.models.IntegrationSecret.create({ key, value });
  }
  // Migrate away the legacy world-readable GlobalConfig copy, and leave a
  // non-secret marker so the UI can show "configured" without reading the token.
  const legacy = await listAll(client.models.GlobalConfig, { filter: { key: { eq: key } } });
  for (const row of legacy) await client.models.GlobalConfig.delete({ id: row.id });
  await upsertConfig(client, `${key}_set`, "true");
  return { ok: true, saved: key };
}

/** Upsert a GlobalConfig row by its unique `key` (no native upsert).
 *  Paginated filtered read — `limit: 1` + filter is broken on DynamoDB (limit
 *  caps rows SCANNED before the filter), which created duplicate config rows. */
async function upsertConfig(client: any, key: string, value: string): Promise<void> {
  const existing = (await listAll(client.models.GlobalConfig, { filter: { key: { eq: key } } }))[0];
  if (existing) await client.models.GlobalConfig.update({ id: existing.id, value });
  else await client.models.GlobalConfig.create({ key, value, label: SAFE_LABEL[key] || key });
}

function basicAuth(email: string, token: string): string {
  return Buffer.from(`${email}:${token}`).toString("base64");
}

/** Parse the saved jira_custom_fields config (supports legacy string[] form). */
function parseExtraFields(raw: string | undefined): { id: string; name: string }[] {
  try {
    const parsed = JSON.parse(raw || "[]");
    if (parsed.length > 0 && typeof parsed[0] === "string") {
      return parsed.map((id: string) => ({ id, name: id }));
    }
    return parsed;
  } catch {
    return [];
  }
}

// Default story-points custom fields (Jira Cloud's common ids). Instances with
// a different SP field configure it via the jira_story_points_field key —
// without this, every ticket silently imported with SP=0 and allocation
// flattened to the 1-point fallbacks.
const DEFAULT_SP_FIELDS = ["customfield_10016", "customfield_10014", "customfield_10028"];
function spFieldIds(cfg: Record<string, string>): string[] {
  const custom = (cfg.jira_story_points_field || "").trim();
  return custom ? [custom, ...DEFAULT_SP_FIELDS] : DEFAULT_SP_FIELDS;
}
function extractStoryPoints(fields: any, cfg: Record<string, string> = {}): number {
  for (const id of spFieldIds(cfg)) {
    const v = fields[id];
    if (v !== null && v !== undefined) return v;
  }
  return 0;
}

/** fetch with a per-request timeout and Retry-After-aware 429 retries —
 *  Jira rate-limits hard and a generic failure mid-sync looks like data loss. */
async function jiraFetch(url: string, init: any, attempts = 3): Promise<Response> {
  for (let i = 0; ; i++) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    if (res.status !== 429 || i >= attempts - 1) return res;
    const retryAfter = parseInt(res.headers.get("retry-after") || "2", 10);
    const waitMs = Math.min((Number.isFinite(retryAfter) ? retryAfter : 2) * 1000, 10_000);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

// ─── test: verify credentials by listing accessible projects ────────────────
export async function testConnection(client: any): Promise<any> {
  const cfg = await loadConfig(client);
  if (!cfg.jira_host || !cfg.jira_user_email || !cfg.jira_api_token) {
    return { ok: false, message: "Missing credentials — please save Host, Email, and API Token first." };
  }

  const host = cfg.jira_host.replace(/\/$/, "");
  const auth = basicAuth(cfg.jira_user_email, cfg.jira_api_token);

  try {
    const res = await fetch(`${host}/rest/api/3/project/search?maxResults=50`, {
      headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      return { ok: false, message: `Jira returned ${res.status}: ${(err as any).message || res.statusText}` };
    }
    const data = (await res.json()) as { values: { key: string; name: string }[]; total: number };
    const projectKeys = cfg.jira_project_keys
      ? cfg.jira_project_keys.split(",").map((k) => k.trim().toUpperCase()).filter(Boolean)
      : [];
    const foundProjects = (data.values || []).filter((p) => projectKeys.length === 0 || projectKeys.includes(p.key));
    const projectList = foundProjects.slice(0, 5).map((p) => `${p.key} — ${p.name}`).join(", ");
    return {
      ok: true,
      message:
        projectKeys.length > 0
          ? `Connected! Found ${foundProjects.length}/${projectKeys.length} configured project(s): ${projectList}`
          : `Connected! ${data.total} projects accessible.`,
      projectsFound: foundProjects.length,
    };
  } catch (err) {
    console.error("jira connection test error:", err);
    return { ok: false, message: "Connection failed. Check server logs for details." };
  }
}

// ─── fields: list all Jira fields so the user can pick import columns ────────
export async function fetchFields(client: any): Promise<any> {
  const cfg = await loadConfig(client);
  if (!cfg.jira_host || !cfg.jira_user_email || !cfg.jira_api_token) {
    return { ok: false, message: "Missing credentials — please save Host, Email, and API Token first." };
  }

  const host = cfg.jira_host.replace(/\/$/, "");
  const auth = basicAuth(cfg.jira_user_email, cfg.jira_api_token);

  try {
    const res = await fetch(`${host}/rest/api/3/field`, {
      headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      return { ok: false, message: `Jira returned ${res.status}: ${(err as any).message || res.statusText}` };
    }
    const data = (await res.json()) as { id: string; name: string }[];
    return { ok: true, fields: data.map((f) => ({ id: f.id, name: f.name })) };
  } catch (err) {
    console.error("jira fields fetch error:", err);
    return { ok: false, message: "Failed to fetch fields. Check server logs for details." };
  }
}

// ─── sync: pull resolved tickets per project and upsert JiraTicket rows ──────
// CHUNKED like preview/import: AppSync hard-caps resolvers at 30s, so one call
// fetches at most PAGE_BUDGET Jira pages and returns a cursor; the browser
// adapter (src/lib/api/jira.ts jiraSyncFull) loops until done.
export async function syncTickets(client: any, params?: { cursor?: { keyIdx?: number; pageToken?: string } }): Promise<any> {
  const cfg = await loadConfig(client);

  if (!cfg.jira_host || !cfg.jira_user_email || !cfg.jira_api_token) {
    return {
      error: "Jira is not configured. Please set your Host, Email, and API Token in the Integrations page.",
      configRequired: true,
    };
  }

  // Validate project-key format to prevent JQL injection (source Fix #5):
  // Jira keys are 1–10 uppercase alphanumerics starting with a letter.
  const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]{0,9}$/;
  const rawKeys = (cfg.jira_project_keys || "").split(",").map((k) => k.trim().toUpperCase()).filter(Boolean);
  const projectKeys = rawKeys.filter((k) => {
    if (!JIRA_KEY_RE.test(k)) {
      console.warn(`Skipping invalid Jira project key (potential injection): "${k}"`);
      return false;
    }
    return true;
  });
  if (projectKeys.length === 0) {
    return { error: "No valid Jira project keys configured.", configRequired: true };
  }

  const syncDaysRaw = parseInt(cfg.jira_sync_days || "90", 10);
  // A non-numeric config value produced JQL "resolutiondate >= -NaNd" and a
  // cryptic Jira 400 on every sync.
  const syncDays = Number.isFinite(syncDaysRaw) && syncDaysRaw > 0 ? syncDaysRaw : 90;
  const host = cfg.jira_host.replace(/\/$/, "");
  const auth = basicAuth(cfg.jira_user_email, cfg.jira_api_token);
  const headers = { Authorization: `Basic ${auth}`, Accept: "application/json" };
  const extraFields = parseExtraFields(cfg.jira_custom_fields);

  // Lookups for matching assignees → developers and project keys → projects.
  // The full ticket table is preloaded ONCE — the old per-issue filtered
  // lookup was a full table scan per issue.
  const developers = await listAll(client.models.Developer);
  const devMap = new Map(developers.filter((d: any) => d.jiraUserId).map((d: any) => [String(d.jiraUserId).toLowerCase(), d.id]));
  const projects = await listAll(client.models.Project);
  const projMap = new Map(projects.map((p: any) => [String(p.epicKey).toUpperCase(), p.id]));
  const existingByTicketId = new Map<string, any>((await listAll(client.models.JiraTicket)).map((t: any) => [t.ticketId, t]));

  let totalSynced = 0;
  let totalSkipped = 0;
  let totalErrors = 0;
  const syncedByProject: Record<string, number> = {};
  const unmatchedAccountIds = new Set<string>();

  const PAGE_BUDGET = 4;
  let pagesFetched = 0;
  let keyIdx = Math.min(Math.max(params?.cursor?.keyIdx ?? 0, 0), projectKeys.length);
  let resumeToken: string | undefined = params?.cursor?.pageToken || undefined;

  while (keyIdx < projectKeys.length && pagesFetched < PAGE_BUDGET) {
    const projectKey = projectKeys[keyIdx];
    const projectId = projMap.get(projectKey);
    if (!projectId) {
      console.warn(`No local project found for Jira key: ${projectKey}`);
      keyIdx++;
      resumeToken = undefined;
      continue;
    }

    let nextPageToken: string | undefined = resumeToken;
    resumeToken = undefined;
    let hasMore = true;
    let projectCount = syncedByProject[projectKey] ?? 0;

    while (hasMore && pagesFetched < PAGE_BUDGET) {
      pagesFetched++;
      const jqlString = `project = "${projectKey}" AND statusCategory = Done AND resolutiondate >= -${syncDays}d ORDER BY resolutiondate DESC`;
      const baseFields = [
        "summary", "issuetype", "assignee",
        ...spFieldIds(cfg),
        "resolutiondate", "fixVersions", "parent",
      ];
      const fields = Array.from(new Set([...baseFields, ...extraFields.map((f) => f.id)]));

      const bodyPayload: any = { jql: jqlString, maxResults: 100, fields };
      if (nextPageToken) bodyPayload.nextPageToken = nextPageToken;

      const res = await jiraFetch(`${host}/rest/api/3/search/jql`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(bodyPayload),
      });

      if (!res.ok) {
        const errBody = await res.text();
        console.error(`Jira search failed for ${projectKey}:`, res.status, errBody);
        totalErrors++;
        break;
      }

      const data = (await res.json()) as any;
      const issues = data.issues || [];

      await inChunks(issues, 25, async (issue: any) => {
        const issueKey = issue.key;
        const assigneeAccountId = issue.fields.assignee?.accountId?.toLowerCase();
        const devId = assigneeAccountId ? devMap.get(assigneeAccountId) : null;
        if (!devId) {
          if (assigneeAccountId) unmatchedAccountIds.add(assigneeAccountId);
          totalSkipped++;
          return;
        }

        const storyPoints = extractStoryPoints(issue.fields, cfg);
        const issueType = normalizeIssueType(issue.fields.issuetype.name);
        const resolutionDate = issue.fields.resolutiondate
          ? new Date(issue.fields.resolutiondate).toISOString()
          : null;
        const fixVersion = issue.fields.fixVersions?.[0]?.name ?? null;

        const customFieldsObj: Record<string, string> = {};
        for (const f of extraFields) {
          const val = (issue.fields as any)[f.id];
          if (val != null) {
            if (typeof val === "object") {
              if (Array.isArray(val)) {
                customFieldsObj[f.name] = val
                  .map((v: any) => (typeof v === "object" ? v.name || v.value || JSON.stringify(v) : String(v)))
                  .join(", ");
              } else {
                customFieldsObj[f.name] = val.name || val.value || JSON.stringify(val);
              }
            } else {
              customFieldsObj[f.name] = String(val);
            }
          }
        }

        try {
          // Upsert by ticketId against the preloaded map (no native upsert).
          const existing = existingByTicketId.get(issueKey);
          if (existing) {
            await client.models.JiraTicket.update({
              id: existing.id,
              summary: issue.fields.summary,
              issueType,
              storyPoints,
              resolutionDate,
              fixVersion,
              assigneeId: devId,
              projectId,
              epicKey: projectKey,
              customFields: toAWSJSON(customFieldsObj),
            });
          } else {
            const created: any = await client.models.JiraTicket.create({
              ticketId: issueKey,
              epicKey: projectKey,
              issueType,
              summary: issue.fields.summary,
              storyPoints,
              resolutionDate,
              fixVersion,
              assigneeId: devId,
              projectId,
              customFields: toAWSJSON(customFieldsObj),
            });
            if (created?.data) existingByTicketId.set(issueKey, created.data);
          }
          projectCount++;
          totalSynced++;
        } catch (err) {
          console.error(`Failed to upsert ticket ${issueKey}:`, err);
          totalErrors++;
        }
      });

      nextPageToken = data.nextPageToken;
      hasMore = !!nextPageToken;
    }

    syncedByProject[projectKey] = projectCount;
    if (hasMore && nextPageToken) {
      // Page budget exhausted mid-project — hand the cursor back to the
      // browser orchestrator.
      return {
        done: false,
        cursor: { keyIdx, pageToken: nextPageToken },
        synced: totalSynced, skipped: totalSkipped, errors: totalErrors,
        byProject: syncedByProject,
        unmatchedAccountIds: unmatchedAccountIds.size > 0 ? Array.from(unmatchedAccountIds) : undefined,
      };
    }
    keyIdx++;
  }

  if (keyIdx < projectKeys.length) {
    return {
      done: false,
      cursor: { keyIdx },
      synced: totalSynced, skipped: totalSkipped, errors: totalErrors,
      byProject: syncedByProject,
      unmatchedAccountIds: unmatchedAccountIds.size > 0 ? Array.from(unmatchedAccountIds) : undefined,
    };
  }

  await upsertConfig(client, "jira_last_sync", new Date().toISOString());

  const projectSummary = Object.entries(syncedByProject).map(([k, v]) => `${k}: ${v}`).join(", ");

  return {
    done: true,
    message: `Synced ${totalSynced} ticket${totalSynced !== 1 ? "s" : ""} across ${projectKeys.length} project(s)${
      totalSkipped > 0 ? ` (${totalSkipped} skipped — no matching developer)` : ""
    }${totalErrors > 0 ? ` (${totalErrors} errors)` : ""}`,
    synced: totalSynced,
    skipped: totalSkipped,
    errors: totalErrors,
    byProject: syncedByProject,
    projectSummary,
    unmatchedAccountIds: unmatchedAccountIds.size > 0 ? Array.from(unmatchedAccountIds) : undefined,
  };
}

// ─── sync-users: resolve each developer's Jira accountId by email/name ───────
export async function syncUsers(client: any): Promise<any> {
  const cfg = await loadConfig(client);
  if (!cfg.jira_host || !cfg.jira_user_email || !cfg.jira_api_token) {
    return { error: "Jira is not configured." };
  }

  const host = cfg.jira_host.replace(/\/$/, "");
  const auth = basicAuth(cfg.jira_user_email, cfg.jira_api_token);
  const headers = { Authorization: `Basic ${auth}`, Accept: "application/json" };

  const developers = await listAll(client.models.Developer);
  const results: { name: string; email: string; status: string; accountId?: string }[] = [];

  for (const dev of developers) {
    let accountId: string | null = null;

    // Method 1: search by email (exact-match when multiple hits).
    if (dev.email) {
      try {
        const res = await jiraFetch(
          `${host}/rest/api/3/user/search?query=${encodeURIComponent(dev.email)}&maxResults=5`,
          { headers },
        );
        if (res.ok) {
          const users = await res.json();
          if (users.length === 1) accountId = users[0].accountId;
          else if (users.length > 1) {
            const exact = users.find((u: any) => u.emailAddress?.toLowerCase() === dev.email.toLowerCase());
            if (exact) accountId = exact.accountId;
          }
        }
      } catch {}
    }

    // Method 2: fall back to display-name search ("Last, First" → "First Last").
    if (!accountId && dev.name) {
      try {
        const nameParts = dev.name.split(",").map((s: string) => s.trim());
        const searchName = nameParts.length >= 2 ? `${nameParts[1]} ${nameParts[0]}` : dev.name;
        const res = await jiraFetch(
          `${host}/rest/api/3/user/search?query=${encodeURIComponent(searchName)}&maxResults=5`,
          { headers },
        );
        if (res.ok) {
          const users = await res.json();
          // Only bind on an exact display-name match — a lone fuzzy hit for a
          // common name silently linked the WRONG Jira account.
          if (users.length === 1 && String(users[0].displayName || "").toLowerCase() === searchName.toLowerCase()) {
            accountId = users[0].accountId;
          }
        }
      } catch {}
    }

    if (accountId) {
      await client.models.Developer.update({ id: dev.id, jiraUserId: accountId });
      results.push({ name: dev.name, email: dev.email, status: "matched", accountId });
    } else {
      results.push({ name: dev.name, email: dev.email, status: "not_found" });
    }
  }

  const matched = results.filter((r) => r.status === "matched").length;
  const unmatched = results.filter((r) => r.status === "not_found").length;
  return { matched, unmatched, total: results.length, results };
}

// ═══════════════════════════════════════════════════════════════════════════
// Period-import: preview + import + per-ticket cost snapshot.
// Faithful port of the source Next.js routes (src/app/api/integrations/jira/
// {preview,import}/route.ts) and src/lib/ticketCostPersist.ts — Prisma reads/
// writes translated to the Amplify Data client. These must run server-side in
// this Lambda because they call the Atlassian REST API (preview) and do heavy
// DB writes (import). See src/lib/periodTickets + periodLabel for the period
// math reproduced below.
// ═══════════════════════════════════════════════════════════════════════════

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

function formatPeriodLabel(month: number, year: number): string {
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

function parsePeriodLabel(label: string): { year: number; month: number } | null {
  const m = label.match(/^(\w+)\s+(\d{4})$/);
  if (!m) return null;
  const idx = MONTH_NAMES.findIndex((x) => x === m[1]);
  if (idx < 0) return null;
  const year = parseInt(m[2], 10);
  if (!Number.isFinite(year)) return null;
  return { year, month: idx + 1 };
}

/** Chronological sort key for a period label ("March 2026" → 2026*12+2). */
function labelKey(label: string | null): number | null {
  if (!label) return null;
  const p = parsePeriodLabel(label);
  return p ? p.year * 12 + (p.month - 1) : null;
}

/** Every label from (targetYear − lookback) Jan through target month/year. */
function periodLabelsThrough(targetYear: number, targetMonth: number, lookbackYears = 10): string[] {
  const labels: string[] = [];
  for (let y = targetYear - lookbackYears; y <= targetYear; y++) {
    const monthCap = y === targetYear ? targetMonth : 12;
    for (let m = 1; m <= monthCap; m++) labels.push(formatPeriodLabel(m, y));
  }
  return labels;
}

const computeLoadedCost = (salary: number, fringeRate: number, sbc: number): number =>
  salary + salary * fringeRate + sbc;

/** Run fn over items in parallel chunks of `size` (bounded concurrency). */
/**
 * Serialize a value for writing into an a.json() model field. AWSJSON over
 * GraphQL variables must be a JSON *string* — passing a raw object fails with
 * "Variable 'customFields' has an invalid value" (the exact error that made
 * every ticket import write silently fail).
 */
const toAWSJSON = (v: any): any =>
  v === undefined || v === null ? v : typeof v === "string" ? v : JSON.stringify(v);

/** Build the base+custom Jira field list to request. */
function buildPreviewFields(extraFields: { id: string; name: string }[], cfg: Record<string, string> = {}): string[] {
  const baseFields = [
    "summary", "issuetype", "assignee", "project",
    ...spFieldIds(cfg),
    "resolutiondate", "created", "fixVersions", "parent",
  ];
  return Array.from(new Set([...baseFields, ...extraFields.map((f) => f.id)]));
}

/** Flatten a Jira custom-field value to a display string (matches source). */
function customFieldValue(val: any): string | undefined {
  if (val == null) return undefined;
  if (typeof val === "object") {
    if (Array.isArray(val)) {
      return val
        .map((v: any) => (typeof v === "object" ? v.displayName || v.name || v.value || JSON.stringify(v) : String(v)))
        .join(", ");
    }
    return val.displayName || val.name || val.value || JSON.stringify(val);
  }
  return String(val);
}

/** Recursively extract plain text from an Atlassian Document Format node. */
function extractPlainText(node: any): string | null {
  if (!node) return null;
  if (typeof node === "string") return node;
  const parts: string[] = [];
  if (node.type === "text" && node.text) parts.push(node.text);
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      const childText = extractPlainText(child);
      if (childText) parts.push(childText);
    }
  }
  const result = parts.join(" ").replace(/\s+/g, " ").trim();
  return result || null;
}

// ─── ticket: fetch one issue's live details (JiraTicketSlideOver audit view) ──
export async function fetchTicket(client: any, params: { key?: string }): Promise<any> {
  const issueKey = String(params?.key || "").toUpperCase();
  if (!issueKey || !/^[A-Z]+-\d+$/.test(issueKey)) {
    return { __error: "Invalid ticket key format", __status: 400 };
  }

  const cfg = await loadConfig(client);
  if (!cfg.jira_host || !cfg.jira_user_email || !cfg.jira_api_token) {
    return { __error: "Jira is not configured. Please add credentials in the Integrations page.", __status: 400 };
  }

  const host = cfg.jira_host.replace(/\/$/, "");
  const fields = [
    "summary", "status", "assignee", "issuetype", "priority", "description",
    "customfield_10016", "customfield_10028",
    "resolutiondate", "fixVersions", "parent", "labels", "created", "updated",
  ].join(",");

  const res = await jiraFetch(`${host}/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=${fields}`, {
    headers: { Authorization: `Basic ${basicAuth(cfg.jira_user_email, cfg.jira_api_token)}`, Accept: "application/json" },
  });

  if (res.status === 404) return { __error: `Ticket ${issueKey} not found in Jira.`, __status: 404 };
  if (!res.ok) {
    const errText = await res.text();
    console.error(`[Jira ticket fetch] ${res.status}:`, errText);
    return { __error: "Failed to fetch ticket from Jira.", __status: 502 };
  }

  const issue = (await res.json()) as any;
  const f = issue.fields;
  return {
    ticketId: issue.key,
    summary: f.summary,
    status: f.status?.name ?? null,
    statusCategory: f.status?.statusCategory?.colorName ?? null,
    assigneeName: f.assignee?.displayName ?? null,
    assigneeEmail: f.assignee?.emailAddress ?? null,
    issueType: f.issuetype?.name ?? null,
    priority: f.priority?.name ?? null,
    storyPoints: f.customfield_10016 ?? f.customfield_10028 ?? null,
    resolutionDate: f.resolutiondate ?? null,
    fixVersions: (f.fixVersions ?? []).map((v: { name: string }) => v.name),
    labels: f.labels ?? [],
    description: extractPlainText(f.description),
    parentKey: f.parent?.key ?? null,
    parentSummary: f.parent?.fields?.summary ?? null,
    created: f.created ?? null,
    updated: f.updated ?? null,
    jiraUrl: `${host}/browse/${issue.key}`,
  };
}

interface PreviewParams {
  startDate: string;
  endDate: string;
  rosterOnly?: boolean;
  year?: number;
  month?: number;
  /** Jira pagination cursor — resume fetching from here (chunked preview). */
  pageToken?: string;
}

// ─── preview: query Jira for a period and bucket tickets (no writes) ─────────
// CHUNKED: AppSync hard-caps resolvers at 30s, so one call fetches at most
// CHUNK_PAGES Jira pages and returns `nextPageToken`; the browser-side adapter
// (src/lib/api/jira.ts) loops until exhausted and merges — restoring the
// full-universe behavior the source app had on Vercel (no result caps).
// Cross-chunk computations (missing carry-forwards, prior-period filters) live
// in the adapter, which has its own Data-client access.
export async function previewImport(client: any, params: PreviewParams): Promise<any> {
  const { startDate, endDate, rosterOnly, year, month, pageToken } = params || ({} as PreviewParams);
  if (!startDate || !endDate) return { __error: "Start Date and End Date are required", __status: 400 };

  const start = new Date(startDate);
  const end = new Date(endDate);
  if (end < start) return { __error: "End Date must be after Start Date", __status: 400 };

  const cfg = await loadConfig(client);
  if (!cfg.jira_host || !cfg.jira_user_email || !cfg.jira_api_token) {
    return { __error: "Jira is not configured. Please set credentials in the Integrations page.", __status: 400 };
  }

  const host = cfg.jira_host.replace(/\/$/, "");
  const headers = { Authorization: `Basic ${basicAuth(cfg.jira_user_email, cfg.jira_api_token)}`, Accept: "application/json" };

  // Developer lookup: email first, Jira accountId as fallback — Jira Cloud
  // hides emailAddress under privacy settings, which made previews mark every
  // ticket "Assignee not mapped" even after a successful Sync User IDs run.
  const developers = await listAll(client.models.Developer);
  const devByEmail = new Map(developers.map((d: any) => [String(d.email).toLowerCase(), d]));
  const devByJiraUserId = new Map(developers.filter((d: any) => d.jiraUserId).map((d: any) => [String(d.jiraUserId).toLowerCase(), d]));
  const projects = await listAll(client.models.Project);
  const projMap = new Map(projects.map((p: any) => [String(p.epicKey).toUpperCase(), p]));

  // Roster filter: developers with a loaded cost > $1 for the selected period.
  let rosterEmails: Set<string> | null = null;
  if (rosterOnly && year && month) {
    const lastDay = new Date(year, month, 0).getDate();
    const periodStart = new Date(`${year}-${String(month).padStart(2, "0")}-01T00:00:00`);
    const periodEnd = new Date(`${year}-${String(month).padStart(2, "0")}-${lastDay}T23:59:59`);
    const imports = (await listAll(client.models.PayrollImport)).filter((pi: any) => {
      const d = new Date(pi.payDate);
      return d >= periodStart && d <= periodEnd;
    });
    rosterEmails = new Set<string>();
    for (const pi of imports) {
      const entries = await listAll(client.models.PayrollEntry, { filter: { payrollImportId: { eq: pi.id } } });
      for (const entry of entries) {
        const dev = developers.find((d: any) => d.id === entry.developerId);
        const loadedCost = computeLoadedCost(entry.grossSalary || 0, pi.fringeBenefitRate ?? 0, entry.sbcAmount || 0);
        if (loadedCost > 1 && dev?.email) rosterEmails.add(String(dev.email).toLowerCase());
      }
    }
  }

  // Roster on but nobody qualifies → every ticket would be filtered out anyway;
  // skip the (expensive) Jira fetch entirely.
  if (rosterOnly && rosterEmails && rosterEmails.size === 0) {
    return {
      tickets: [],
      customFieldsConfig: parseExtraFields(cfg.jira_custom_fields),
      buckets: { newInPeriod: [], carryForwardMatched: [], carryForwardUnexpected: [] },
      periodLabel: year && month ? formatPeriodLabel(month, year) : null,
      previousPeriodLabel: null,
      nextPageToken: null,
      fetchedKeys: [],
    };
  }

  // JQL: the universe of tickets a developer worked on during the period —
  // created before period end AND (still open OR resolved on/after period start).
  //
  // SCOPING (required to fit AppSync's hard 30s resolver cap on a large Jira
  // instance — the source app ran this server-side with no such cap):
  //  • roster filter is pushed INTO the JQL (`assignee in (emails)`) — returns
  //    the identical result set the in-Lambda roster filter would keep, while
  //    fetching a tiny fraction of the instance. The in-Lambda filter still
  //    runs afterward as a no-op double-check.
  //  • if project keys are configured in Integrations, scope `project in (...)`
  //    exactly like the sync action does.
  const formatForJql = (d: Date) => d.toISOString().split("T")[0].replace(/-/g, "/");
  const startJql = formatForJql(start);
  const endAux = new Date(end);
  endAux.setDate(endAux.getDate() + 1);
  const endJql = formatForJql(endAux);

  const jqlClauses: string[] = [];
  const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]{0,9}$/;
  const projectKeys = (cfg.jira_project_keys || "")
    .split(",").map((k) => k.trim().toUpperCase()).filter((k) => JIRA_KEY_RE.test(k));
  if (projectKeys.length > 0) jqlClauses.push(`project in (${projectKeys.join(",")})`);
  if (rosterOnly && rosterEmails && rosterEmails.size > 0) {
    // Emails embedded in JQL strings — strip quote/backslash chars defensively.
    const safeEmails = Array.from(rosterEmails)
      .map((e) => e.replace(/["\\]/g, ""))
      .map((e) => `"${e}"`);
    jqlClauses.push(`assignee in (${safeEmails.join(",")})`);
  }
  jqlClauses.push(`created < "${endJql}"`, `(resolution is EMPTY OR resolved >= "${startJql}")`);
  const jqlString = `${jqlClauses.join(" AND ")} ORDER BY created ASC`;  // ASC: rows created mid-pagination append past the cursor instead of slipping behind it

  const extraFields = parseExtraFields(cfg.jira_custom_fields);
  const fields = buildPreviewFields(extraFields, cfg);

  // Fetch ONE CHUNK of matching issues (up to CHUNK_PAGES pages), resuming
  // from the caller-supplied pageToken. Keeps each AppSync call comfortably
  // under the 30s resolver cap AND under the ~1MB response limit; the adapter
  // loops with nextPageToken until the full universe is fetched.
  const CHUNK_PAGES = 5;
  let pagesFetched = 0;
  const allIssues: any[] = [];
  const seenKeys = new Set<string>();
  let nextPageToken: string | undefined = pageToken || undefined;
  let hasMore = true;
  while (hasMore && pagesFetched < CHUNK_PAGES) {
    pagesFetched++;
    const bodyPayload: any = { jql: jqlString, maxResults: 100, fields };
    if (nextPageToken) bodyPayload.nextPageToken = nextPageToken;
    const res = await jiraFetch(`${host}/rest/api/3/search/jql`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(bodyPayload),
    });
    if (!res.ok) {
      const errBody = await res.text();
      console.error("Jira preview search failed:", res.status, errBody);
      return { __error: "Jira search request failed. Check server logs for details.", __status: 500 };
    }
    const data = (await res.json()) as any;
    for (const issue of data.issues || []) {
      if (!seenKeys.has(issue.key)) { seenKeys.add(issue.key); allIssues.push(issue); }
    }
    nextPageToken = data.nextPageToken;
    hasMore = !!nextPageToken;
  }

  // Existing-ticket lookup (DB is authoritative for first-seen importPeriod).
  const allTickets = await listAll(client.models.JiraTicket);
  const existingByKey = new Map<string, any>(allTickets.map((t: any) => [t.ticketId, t]));

  const periodLabel = year && month ? formatPeriodLabel(month, year) : null;
  const previousLabel = year && month
    ? (month === 1 ? formatPeriodLabel(12, year - 1) : formatPeriodLabel(month - 1, year))
    : null;
  const currentKey = year && month ? year * 12 + (month - 1) : null;

  // Does any chronologically earlier period exist in the system?
  let priorPeriodExists = false;
  if (currentKey !== null) {
    for (const t of allTickets) {
      const k = labelKey(t.importPeriod ?? null);
      if (k !== null && k < currentKey) { priorPeriodExists = true; break; }
    }
  }

  // (Audit-A "missing carry-forwards" needs the key set across ALL chunks, so
  // it's computed by the adapter after the last chunk — see src/lib/api/jira.ts.)

  // Classify each Jira issue into new / carry-forward-matched / unexpected.
  const newInPeriod: any[] = [];
  const carryForwardMatched: any[] = [];
  const carryForwardUnexpected: any[] = [];
  const periodStartDate = year && month ? new Date(year, month - 1, 1) : null;

  for (const issue of allIssues) {
    const issueKey = issue.key;
    const assignee = issue.fields.assignee;
    const assigneeEmail = assignee?.emailAddress?.toLowerCase();
    const assigneeAccountId = assignee?.accountId?.toLowerCase();
    const dev = (assigneeEmail ? devByEmail.get(assigneeEmail) : null)
      ?? (assigneeAccountId ? devByJiraUserId.get(assigneeAccountId) : null);

    if (rosterOnly && rosterEmails) {
      // Match by the assignee's visible email OR the roster email of the
      // accountId-matched developer (Jira may hide emailAddress).
      const effectiveEmail = assigneeEmail ?? (dev ? String(dev.email).toLowerCase() : null);
      if (!effectiveEmail || !rosterEmails.has(effectiveEmail)) continue;
    }

    const issueProjectKey = issueKey.split("-")[0];
    const proj = projMap.get(issueProjectKey);
    const jiraProjectName = issue.fields.project?.name || issueProjectKey;

    let importable = true;
    const reasons: string[] = [];
    if (!dev) { importable = false; reasons.push("Assignee is not mapped to an active Developer"); }
    if (!proj) reasons.push("No local project mapping (using Jira project name)");

    const customFieldsObj: Record<string, string> = {};
    for (const f of extraFields) {
      const v = f.id === "issuekey" ? issue.key : customFieldValue(issue.fields[f.id]);
      if (v !== undefined) customFieldsObj[f.name] = v;
    }
    for (const f of extraFields) {
      if (f.name.toLowerCase() === "project" && !customFieldsObj[f.name]) {
        const stdProject = issue.fields.project;
        if (stdProject) customFieldsObj[f.name] = stdProject.name || stdProject.key || "";
      }
    }

    const existingDbRow = existingByKey.get(issueKey);
    const issueCreatedRaw = issue.fields.created;
    const issueCreatedDate = issueCreatedRaw ? new Date(issueCreatedRaw) : null;
    const existingKey = labelKey(existingDbRow?.importPeriod ?? null);

    let bucket: "new" | "carryForwardMatched" | "carryForwardUnexpected";
    let originPeriod: string | null = null;
    if (existingDbRow && currentKey !== null && existingKey !== null && existingKey < currentKey) {
      bucket = "carryForwardMatched";
      originPeriod = existingDbRow.importPeriod;
    } else if (!existingDbRow && priorPeriodExists && periodStartDate && issueCreatedDate && issueCreatedDate < periodStartDate) {
      bucket = "carryForwardUnexpected";
      originPeriod = formatPeriodLabel(issueCreatedDate.getMonth() + 1, issueCreatedDate.getFullYear());
    } else {
      bucket = "new";
      if (existingDbRow && currentKey !== null && existingKey !== null && existingKey >= currentKey) {
        originPeriod = existingDbRow.importPeriod;
      }
    }

    const previewRow = {
      ticketId: issueKey,
      epicKey: issueProjectKey,
      projectId: proj?.id || null,
      projectName: proj?.name || jiraProjectName,
      issueType: normalizeIssueType(issue.fields.issuetype.name),
      summary: issue.fields.summary,
      storyPoints: extractStoryPoints(issue.fields, cfg),
      createdDate: issueCreatedRaw ?? null,
      resolutionDate: issue.fields.resolutiondate,
      assigneeId: dev?.id || null,
      assigneeName: dev?.name || assignee?.displayName || "Unassigned",
      customFields: customFieldsObj,
      importable,
      unimportableReasons: reasons,
      bucket,
      originPeriod,
    };

    if (bucket === "new") newInPeriod.push(previewRow);
    else if (bucket === "carryForwardMatched") carryForwardMatched.push(previewRow);
    else carryForwardUnexpected.push(previewRow);
  }

  const previewTickets = [...newInPeriod, ...carryForwardMatched, ...carryForwardUnexpected];

  return {
    tickets: previewTickets,
    customFieldsConfig: extraFields,
    buckets: { newInPeriod, carryForwardMatched, carryForwardUnexpected },
    periodLabel,
    previousPeriodLabel: previousLabel,
    // Cursor for the adapter's chunk loop; null = universe exhausted.
    nextPageToken: nextPageToken ?? null,
    // ALL issue keys Jira returned this chunk (pre-roster-filter) — the adapter
    // accumulates these for the missing-carry-forward audit.
    fetchedKeys: allIssues.map((i: any) => i.key),
  };
}

interface ImportParams {
  tickets: any[];
  importPeriod?: string | null;
  columnFilters?: Record<string, string[]> | null;
}

// ─── import: persist selected tickets, auto-create projects, snapshot costs ──
export async function importTickets(client: any, params: ImportParams): Promise<any> {
  const { tickets, importPeriod } = params || ({} as ImportParams);
  if (!Array.isArray(tickets)) return { __error: "tickets[] is required", __status: 400 };

  // Step 1: auto-create missing projects from epicKey/projectName.
  const missingProjectKeys = new Map<string, string>();
  for (const t of tickets) {
    if (!t.projectId && t.epicKey) {
      const key = String(t.epicKey).toUpperCase();
      if (!missingProjectKeys.has(key)) missingProjectKeys.set(key, t.projectName || key);
    }
  }
  const allProjectsNow = await listAll(client.models.Project);
  const existingEpicKeys = new Set(allProjectsNow.map((p: any) => String(p.epicKey).toUpperCase()));
  const createdProjects: { id: string; epicKey: string }[] = [];
  // Logic Matrix: auto-created projects take the configured default
  // amortization life rather than a hard-coded 36.
  const importCfg = await loadConfig(client);
  const defaultAmortLife = parseInt(importCfg.DEFAULT_AMORTIZATION_LIFE ?? "36", 10) || 36;
  for (const [epicKey, projectName] of Array.from(missingProjectKeys.entries())) {
    if (!existingEpicKeys.has(epicKey)) {
      const res: any = await client.models.Project.create({
        name: projectName, epicKey, status: "PLANNING", isCapitalizable: true, amortizationMonths: defaultAmortLife,
      });
      if (res?.data) createdProjects.push({ id: res.data.id, epicKey: res.data.epicKey });
      else console.error(`auto-create project ${epicKey} failed:`, res?.errors?.map((e: any) => e?.message).join("; "));
    }
  }

  // Step 2: epicKey → projectId map (existing + newly created).
  const epicToProjectId = new Map<string, string>();
  for (const p of allProjectsNow) epicToProjectId.set(String(p.epicKey).toUpperCase(), p.id);
  for (const p of createdProjects) epicToProjectId.set(String(p.epicKey).toUpperCase(), p.id);

  // Step 3: prepare ticket records with resolved projectIds.
  const dataToInsert = tickets
    .filter((t: any) => t.importable !== false)
    .map((t: any) => {
      let sp = t.storyPoints || 0;
      if (sp === 0 && t.customFields) {
        const cfSp = t.customFields["Story Points"] || t.customFields["story_points"] || t.customFields["Story points"];
        if (cfSp) sp = parseFloat(cfSp) || 0;
      }
      const resolvedProjectId = t.projectId || (t.epicKey ? epicToProjectId.get(String(t.epicKey).toUpperCase()) : null) || null;
      return {
        ticketId: t.ticketId,
        epicKey: t.epicKey,
        issueType: normalizeIssueType(t.issueType || "TASK"),
        summary: t.summary,
        storyPoints: sp,
        resolutionDate: t.resolutionDate ? new Date(t.resolutionDate).toISOString() : null,
        assigneeId: t.assigneeId || null,
        projectId: resolvedProjectId,
        customFields: t.customFields,
        importPeriod: importPeriod || null,
      };
    });

  if (dataToInsert.length === 0) return { message: "No tickets to import", importedCount: 0, updatedCount: 0 };

  // Step 4: insert new tickets; refresh existing ones in place. importPeriod is
  // FIRST-SEEN — stamped when the row has none (rows created by the sync
  // action), moves backward (earlier backfill) but never forward. Without the
  // null-stamp, sync-created rows imported into a period stayed in
  // "Uncategorized" forever.
  //
  // Writes run in PARALLEL CHUNKS: a 1000+-ticket import written sequentially
  // blows AppSync's hard 30s resolver cap ("Execution timed out"); ~25
  // concurrent writes keep total wall-clock to a few seconds with the same
  // results (each write is an independent row).
  const allTickets = await listAll(client.models.JiraTicket);
  const existingByTicketId = new Map<string, any>(allTickets.map((t: any) => [t.ticketId, t]));
  const currentKey = labelKey(importPeriod ?? null);

  let importedCount = 0;
  let updatedCount = 0;
  const writeErrors: string[] = [];
  const errMsg = (res: any): string =>
    res?.errors?.map((e: any) => e?.message).filter(Boolean).join("; ") || "write returned no data";
  await inChunks(dataToInsert, 40, async (t: any) => {
    const existing = existingByTicketId.get(t.ticketId);
    if (!existing) {
      const res: any = await client.models.JiraTicket.create({
        ticketId: t.ticketId, epicKey: t.epicKey, issueType: t.issueType, summary: t.summary,
        storyPoints: t.storyPoints, resolutionDate: t.resolutionDate, assigneeId: t.assigneeId,
        projectId: t.projectId, customFields: toAWSJSON(t.customFields), importPeriod: t.importPeriod,
      });
      if (res?.data) importedCount++;
      else writeErrors.push(`${t.ticketId}: ${errMsg(res)}`);
    } else {
      const existingKey = labelKey(existing.importPeriod ?? null);
      const shouldStampPeriod = currentKey !== null && (existingKey === null || currentKey < existingKey);
      const res: any = await client.models.JiraTicket.update({
        id: existing.id,
        epicKey: t.epicKey, issueType: t.issueType, summary: t.summary, storyPoints: t.storyPoints,
        resolutionDate: t.resolutionDate, assigneeId: t.assigneeId, projectId: t.projectId,
        customFields: toAWSJSON(t.customFields),
        ...(shouldStampPeriod ? { importPeriod: t.importPeriod } : {}),
      });
      if (res?.data) updatedCount++;
      else writeErrors.push(`${t.ticketId}: ${errMsg(res)}`);
    }
  });
  if (writeErrors.length > 0) {
    console.error(`import chunk: ${writeErrors.length} write failures. First: ${writeErrors[0]}`);
  }

  // Orphan re-link, the cost snapshot, and filter persistence run ONCE in
  // importFinalize (a separate action) after the adapter has sent all chunks.
  return {
    message: "Chunk imported",
    importedCount,
    updatedCount,
    failedCount: writeErrors.length,
    errors: writeErrors.slice(0, 5),
    projectsCreated: createdProjects.length,
    projectsCreatedNames: createdProjects.map((p) => p.epicKey),
  };
}

// ─── import-finalize: post-chunk pass — orphan re-link, costs, filters ────────
// Called once by the adapter after every import chunk has been written.
export async function importFinalize(
  client: any,
  params: {
    importPeriod?: string | null;
    columnFilters?: Record<string, string[]> | null;
    /** ticketIds sent in this import — defines the period's ticket set. */
    keepTicketIds?: string[] | null;
  },
): Promise<any> {
  const { importPeriod, columnFilters, keepTicketIds } = params || {};

  // Retroactively link orphaned tickets (projectId=null) by epicKey.
  const [allTickets, allProjects] = await Promise.all([
    listAll(client.models.JiraTicket),
    listAll(client.models.Project),
  ]);
  const epicToProjectId = new Map<string, string>(
    allProjects.map((p: any) => [String(p.epicKey).toUpperCase(), p.id]),
  );
  const orphanUpdates: { id: string; projectId: string }[] = [];
  for (const t of allTickets) {
    if (t.projectId) continue;
    const linkedId = epicToProjectId.get(String(t.epicKey).toUpperCase());
    if (linkedId) orphanUpdates.push({ id: t.id, projectId: linkedId });
  }
  await inChunks(orphanUpdates, 40, async (u) => {
    await client.models.JiraTicket.update({ id: u.id, projectId: u.projectId });
  });

  // REPLACE semantics for the period: an import defines the period's ticket
  // set. Rows already stamped with this importPeriod that are NOT in the
  // current selection (e.g. from an earlier, broader import of the same
  // period before column filters were applied) are deleted — without this
  // the period only ever grows, so the details view showed ~2x the tickets
  // the user actually selected. Booked rows (allocatedAmount > 0, written by
  // the period-close engine) are never deleted — dropping them would orphan
  // amortization; they're counted and surfaced instead.
  let removedStale = 0;
  let keptBooked = 0;
  if (importPeriod && Array.isArray(keepTicketIds)) {
    const keep = new Set(keepTicketIds);
    const stale = allTickets.filter((t: any) => t.importPeriod === importPeriod && !keep.has(t.ticketId));
    const deletable = stale.filter((t: any) => !((t.allocatedAmount ?? 0) > 0));
    keptBooked = stale.length - deletable.length;
    await inChunks(deletable, 40, async (t: any) => {
      await client.models.JiraTicket.delete({ id: t.id });
    });
    removedStale = deletable.length;
    if (removedStale > 0 || keptBooked > 0) {
      console.log(`import-finalize ${importPeriod}: removed ${removedStale} stale ticket(s) not in the current selection; kept ${keptBooked} booked ticket(s).`);
    }
  }

  // Per-ticket cost snapshot for the period (re-lists tickets, so it runs
  // against the post-cleanup set).
  let costsUpdated = 0;
  if (importPeriod) {
    costsUpdated = (await persistTicketCosts(client, importPeriod)).updated;
  }

  // Persist the active column filters keyed to this period for next month's pre-fill.
  if (importPeriod && columnFilters) {
    const existingFilter = (await listAll(client.models.JiraImportFilter, { filter: { importPeriod: { eq: importPeriod } } }))[0];
    if (existingFilter) await client.models.JiraImportFilter.update({ id: existingFilter.id, columnFilters: toAWSJSON(columnFilters) });
    else await client.models.JiraImportFilter.create({ importPeriod, columnFilters: toAWSJSON(columnFilters) });
  }

  return { message: "Import finalized", orphansLinked: orphanUpdates.length, costsUpdated, removedStale, keptBooked };
}

// ─── persistTicketCosts: snapshot allocatedAmount per ticket for a period ────
// Port of src/lib/ticketCostPersist.ts. netCost = loaded cost × (1 − meeting
// rate); each ticket gets netCost × appliedSP(ticket) / devTotalAppliedSP.
async function persistTicketCosts(client: any, importPeriodLabel: string): Promise<{ updated: number }> {
  const cfg = await loadConfig(client);
  const globalFringeRate = cfg.FRINGE_BENEFIT_RATE ? parseFloat(cfg.FRINGE_BENEFIT_RATE) : 0.25;
  const globalMeetingRate = cfg.MEETING_TIME_RATE ? parseFloat(cfg.MEETING_TIME_RATE) : 0;
  const bugSpFallback = parseFloat(cfg.BUG_SP_FALLBACK ?? "1") || 1;
  const otherSpFallback = parseFloat(cfg.OTHER_SP_FALLBACK ?? "1") || 1;

  const appliedSP = (t: { storyPoints: number; issueType: string }): number =>
    t.storyPoints > 0 ? t.storyPoints : t.issueType === "BUG" ? bugSpFallback : otherSpFallback;

  const payrollImport = (await listAll(client.models.PayrollImport)).find((p: any) => p.label === importPeriodLabel);
  if (!payrollImport) return { updated: 0 };

  const periodFringeRate = payrollImport.fringeBenefitRate ?? globalFringeRate;
  const meetingRate = payrollImport.meetingTimeRate ?? globalMeetingRate;

  const developers = await listAll(client.models.Developer);
  const devById = new Map(developers.map((d: any) => [d.id, d]));
  const entries = (await listAll(client.models.PayrollEntry, { filter: { payrollImportId: { eq: payrollImport.id } } }))
    .filter((e: any) => (e.grossSalary || 0) > 1);
  if (entries.length === 0) return { updated: 0 };

  // Tickets active in this period: imported on/before the period AND not
  // resolved before it started.
  const parsed = parsePeriodLabel(importPeriodLabel);
  const activeLabels = parsed ? new Set(periodLabelsThrough(parsed.year, parsed.month)) : new Set([importPeriodLabel]);
  const periodStart = parsed ? new Date(parsed.year, parsed.month - 1, 1) : null;
  const devIds = new Set(entries.map((e: any) => e.developerId));
  const tickets = (await listAll(client.models.JiraTicket)).filter((t: any) => {
    if (!t.assigneeId || !devIds.has(t.assigneeId)) return false;
    if (parsed) {
      if (!activeLabels.has(t.importPeriod)) return false;
      const resolved = t.resolutionDate ? new Date(t.resolutionDate) : null;
      if (resolved && periodStart && resolved < periodStart) return false;
    } else if (t.importPeriod !== importPeriodLabel) {
      return false;
    }
    return true;
  });
  if (tickets.length === 0) return { updated: 0 };

  const ticketsByDev = new Map<string, any[]>();
  for (const t of tickets) {
    const arr = ticketsByDev.get(t.assigneeId) ?? [];
    arr.push(t);
    ticketsByDev.set(t.assigneeId, arr);
  }

  const updateMap = new Map<string, number>();
  for (const entry of entries) {
    const devTickets = ticketsByDev.get(entry.developerId) ?? [];
    if (devTickets.length === 0) continue;
    const dev = devById.get(entry.developerId);
    const salary = entry.grossSalary;
    const devFringeRate = dev?.fringeBenefitRate ?? periodFringeRate;
    const fringe = salary * devFringeRate;
    const sbc = entry.sbcAmount ?? dev?.stockCompAllocation ?? 0;
    const netCost = (salary + fringe + sbc) * (1 - meetingRate);
    const devTotalAppliedSP = devTickets.reduce((s: number, t: any) => s + appliedSP(t), 0);
    if (devTotalAppliedSP === 0) continue;
    for (const t of devTickets) {
      updateMap.set(t.id, Math.round(netCost * (appliedSP(t) / devTotalAppliedSP) * 100) / 100);
    }
  }

  // Parallel chunks — sequential writes for 1000+ tickets blow the 30s cap.
  // Writes go to costSnapshot (preview/analytics estimate). allocatedAmount is
  // the BOOKED capitalization rollup owned by the period-close engine — this
  // snapshot used to overwrite it, corrupting the amortization base whenever a
  // Jira import ran after a close.
  await inChunks(Array.from(updateMap.entries()), 40, async ([id, cost]) => {
    await client.models.JiraTicket.update({ id, costSnapshot: cost });
  });
  return { updated: updateMap.size };
}
