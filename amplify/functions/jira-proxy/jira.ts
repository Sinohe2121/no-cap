/**
 * Jira operations — ported from the pre-workbench Next.js routes
 * (src/app/api/integrations/jira-config, jira-sync, jira/sync-users). The Jira
 * REST calls and shaping are unchanged; the only seam that moved is data access
 * (Prisma → the Amplify Data client passed in as `client`). Credentials live in
 * the GlobalConfig model and are read at runtime.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

// Config keys stored in GlobalConfig (mirrors the source route's JIRA_KEYS).
const SAFE_LABEL: Record<string, string> = {
  jira_host: "Jira Host URL",
  jira_user_email: "Jira Account Email",
  jira_api_token: "Jira API Token",
  jira_project_keys: "Jira Project Keys",
  jira_sync_days: "Sync Window (days)",
  jira_last_sync: "Last Sync",
  jira_custom_fields: "Import Columns",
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

/** Paginate an Amplify model .list() to completion. */
async function listAll(model: any, options: Record<string, any> = {}): Promise<any[]> {
  const out: any[] = [];
  let nextToken: string | null | undefined = undefined;
  do {
    const res: any = await model.list({ ...options, nextToken, limit: 1000 });
    if (res?.data) out.push(...res.data);
    nextToken = res?.nextToken;
  } while (nextToken);
  return out;
}

/** Read the (small) GlobalConfig table into a key→value map. */
async function loadConfig(client: any): Promise<Record<string, string>> {
  const rows = await listAll(client.models.GlobalConfig);
  const cfg: Record<string, string> = {};
  for (const row of rows) cfg[row.key] = row.value;
  return cfg;
}

/** Upsert a GlobalConfig row by its unique `key` (no native upsert). */
async function upsertConfig(client: any, key: string, value: string): Promise<void> {
  const existing = (await client.models.GlobalConfig.list({ filter: { key: { eq: key } }, limit: 1 })).data?.[0];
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

function extractStoryPoints(fields: any): number {
  return fields.customfield_10016 ?? fields.customfield_10014 ?? fields.customfield_10028 ?? 0;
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
export async function syncTickets(client: any): Promise<any> {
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

  const syncDays = parseInt(cfg.jira_sync_days || "90", 10);
  const host = cfg.jira_host.replace(/\/$/, "");
  const auth = basicAuth(cfg.jira_user_email, cfg.jira_api_token);
  const headers = { Authorization: `Basic ${auth}`, Accept: "application/json" };
  const extraFields = parseExtraFields(cfg.jira_custom_fields);

  // Lookups for matching assignees → developers and project keys → projects.
  const developers = await listAll(client.models.Developer);
  const devMap = new Map(developers.map((d: any) => [String(d.jiraUserId).toLowerCase(), d.id]));
  const projects = await listAll(client.models.Project);
  const projMap = new Map(projects.map((p: any) => [String(p.epicKey).toUpperCase(), p.id]));

  let totalSynced = 0;
  let totalSkipped = 0;
  let totalErrors = 0;
  const syncedByProject: Record<string, number> = {};
  const unmatchedAccountIds = new Set<string>();

  for (const projectKey of projectKeys) {
    const projectId = projMap.get(projectKey);
    if (!projectId) {
      console.warn(`No local project found for Jira key: ${projectKey}`);
      continue;
    }

    let nextPageToken: string | undefined = undefined;
    let hasMore = true;
    let projectCount = 0;

    while (hasMore) {
      const jqlString = `project = "${projectKey}" AND statusCategory = Done AND resolutiondate >= -${syncDays}d ORDER BY resolutiondate DESC`;
      const baseFields = [
        "summary", "issuetype", "assignee",
        "customfield_10014", "customfield_10016", "customfield_10028",
        "resolutiondate", "fixVersions", "parent",
      ];
      const fields = Array.from(new Set([...baseFields, ...extraFields.map((f) => f.id)]));

      const bodyPayload: any = { jql: jqlString, maxResults: 100, fields };
      if (nextPageToken) bodyPayload.nextPageToken = nextPageToken;

      const res = await fetch(`${host}/rest/api/3/search/jql`, {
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

      for (const issue of issues) {
        const issueKey = issue.key;
        const assigneeAccountId = issue.fields.assignee?.accountId?.toLowerCase();
        const devId = assigneeAccountId ? devMap.get(assigneeAccountId) : null;
        if (!devId) {
          if (assigneeAccountId) unmatchedAccountIds.add(assigneeAccountId);
          totalSkipped++;
          continue;
        }

        const storyPoints = extractStoryPoints(issue.fields);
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
          // Upsert by ticketId (no native upsert → list-then-write, like github-webhook).
          const existing = (
            await client.models.JiraTicket.list({ filter: { ticketId: { eq: issueKey } }, limit: 1 })
          ).data?.[0];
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
              customFields: customFieldsObj,
            });
          } else {
            await client.models.JiraTicket.create({
              ticketId: issueKey,
              epicKey: projectKey,
              issueType,
              summary: issue.fields.summary,
              storyPoints,
              resolutionDate,
              fixVersion,
              assigneeId: devId,
              projectId,
              customFields: customFieldsObj,
            });
          }
          projectCount++;
          totalSynced++;
        } catch (err) {
          console.error(`Failed to upsert ticket ${issueKey}:`, err);
          totalErrors++;
        }
      }

      nextPageToken = data.nextPageToken;
      hasMore = !!nextPageToken;
    }

    syncedByProject[projectKey] = projectCount;
  }

  await upsertConfig(client, "jira_last_sync", new Date().toISOString());

  const projectSummary = Object.entries(syncedByProject).map(([k, v]) => `${k}: ${v}`).join(", ");

  return {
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
        const res = await fetch(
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
        const res = await fetch(
          `${host}/rest/api/3/user/search?query=${encodeURIComponent(searchName)}&maxResults=5`,
          { headers },
        );
        if (res.ok) {
          const users = await res.json();
          if (users.length === 1) accountId = users[0].accountId;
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
