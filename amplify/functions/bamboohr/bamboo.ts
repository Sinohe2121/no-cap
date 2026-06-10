/* eslint-disable @typescript-eslint/no-explicit-any */
/** BambooHR directory sync/import — ported from src/app/api/integrations/bamboohr. */

const ROLE_MAP: Record<string, string> = {
  "Software Engineer": "ENG", "Senior Software Engineer": "ENG", "Staff Engineer": "ENG", "Principal Engineer": "ENG",
  "Product Manager": "PRODUCT", "Senior Product Manager": "PRODUCT", Designer: "DESIGN", "UX Designer": "DESIGN",
  "Product Designer": "DESIGN", "Data Engineer": "DATA", "Data Analyst": "DATA", "QA Engineer": "QA",
};
function mapRole(jobTitle?: string): string {
  if (!jobTitle) return "ENG";
  if (ROLE_MAP[jobTitle]) return ROLE_MAP[jobTitle];
  const l = jobTitle.toLowerCase();
  if (l.includes("engineer") || l.includes("developer")) return "ENG";
  if (l.includes("product") || l.includes("pm")) return "PRODUCT";
  if (l.includes("design")) return "DESIGN";
  if (l.includes("data")) return "DATA";
  if (l.includes("qa") || l.includes("quality")) return "QA";
  return "ENG";
}

async function listAll(model: any): Promise<any[]> {
  const out: any[] = [];
  let nextToken: string | null | undefined = undefined;
  do { const res: any = await model.list({ nextToken, limit: 1000 }); if (res?.data) out.push(...res.data); nextToken = res?.nextToken; } while (nextToken);
  return out;
}

export async function bambooHr(client: any, action: string, rows: any[]): Promise<any> {
  const m = client.models;
  const cfgRows = (await listAll(m.GlobalConfig)).filter((r: any) => ["bamboo_subdomain", "bamboo_api_key"].includes(r.key));
  const cfg: Record<string, string> = {};
  for (const r of cfgRows) cfg[r.key] = r.value;
  // The API key lives in the write-only IntegrationSecret model (GlobalConfig
  // copy is legacy — readable by every signed-in user — and wins only if no
  // secret row exists yet).
  for (const r of (await listAll(m.IntegrationSecret)).filter((s: any) => s.key === "bamboo_api_key")) cfg.bamboo_api_key = r.value;
  if (!cfg.bamboo_subdomain || !cfg.bamboo_api_key) return { __status: 400, error: "BambooHR is not configured. Go to Admin → Integrations and save your BambooHR subdomain and API key.", configRequired: true };

  if (action === "import") {
    if (!Array.isArray(rows) || rows.length === 0) return { __status: 400, error: "rows array required for import" };
    // Lowercase when building the set — the membership check below lowercases,
    // so a mixed-case roster email was invisible to the dedupe (duplicate devs
    // → double-counted payroll matching).
    const existingEmails = new Set((await listAll(m.Developer)).map((d: any) => String(d.email).toLowerCase()));
    let imported = 0, skipped = 0;
    const errors: string[] = [];
    for (const row of rows) {
      if (existingEmails.has(String(row.email).toLowerCase())) { skipped++; continue; }
      try {
        const jiraUserId = String(row.jiraUserId || "").trim();
        // jiraUserId is a GSI key — omit when empty (sparse index); DynamoDB
        // rejects "" for index keys.
        await m.Developer.create({ name: row.name, email: String(row.email).toLowerCase(), ...(jiraUserId ? { jiraUserId } : {}), role: row.role || "ENG", monthlySalary: Number(row.monthlySalary) || 0, fringeBenefitRate: 0.25, stockCompAllocation: 0, isActive: true });
        imported++;
      } catch { errors.push(row.email); }
    }
    return { imported, skipped, errors };
  }

  const url = `https://api.bamboohr.com/api/gateway.php/${cfg.bamboo_subdomain}/v1/employees/directory`;
  const res = await fetch(url, { headers: { Authorization: `Basic ${Buffer.from(`${cfg.bamboo_api_key}:x`).toString("base64")}`, Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    const msg = res.status === 401 ? "Invalid API key or subdomain — update credentials in Admin → Integrations" : `BambooHR returned ${res.status}`;
    return { __status: res.status, error: msg };
  }
  const data = (await res.json()) as { employees: any[] };
  const existingEmails = new Set((await listAll(m.Developer)).map((d: any) => String(d.email).toLowerCase()));
  const preview = (data.employees || [])
    .filter((e) => e.status === "Active" && e.workEmail)
    .map((e) => ({ bambooId: e.id, name: e.displayName, email: e.workEmail?.toLowerCase(), role: mapRole(e.jobTitle), jobTitle: e.jobTitle, monthlySalary: 0, jiraUserId: "", alreadyExists: existingEmails.has(e.workEmail?.toLowerCase()) }));
  return { preview, total: preview.length };
}
