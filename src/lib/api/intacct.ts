/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Sage Intacct GL export.
 *
 * Finance teams import journals into Intacct via its GL-journal CSV template;
 * this module produces that file for one closed/open period, with an
 * admin-managed mapping from our internal account names to Intacct account
 * numbers (plus journal symbol / location / department). Export is blocked
 * with an explicit error while any account that appears in the period's
 * entries is unmapped — a half-mapped journal must never reach the GL.
 */
import { client, listAll, findGlobalConfig } from "./_shared";

const CONFIG_KEY = "INTACCT_GL_CONFIG";

/** The internal accounts the close engine writes (see period-close/close.ts
 *  ACCOUNTS). Mapping UI seeds from this list; the export additionally maps
 *  any other account string it encounters in the data. */
export const KNOWN_ACCOUNTS = [
  "WIP — Software Assets",
  "Accumulated Amortization — Software",
  "R&D Salaries / Payroll Expense",
  "R&D Expense — Software",
  "Amortization Expense",
  "Accrued Payroll / Cash",
  "Payroll Expense — Overhead / Meetings",
];

interface IntacctConfig {
  journalSymbol: string;
  locationId: string;
  deptId: string;
  accountMap: Record<string, string>;
}

const DEFAULT_CONFIG: IntacctConfig = { journalSymbol: "GJ", locationId: "", deptId: "", accountMap: {} };

async function loadIntacctConfig(): Promise<IntacctConfig> {
  const row = await findGlobalConfig(CONFIG_KEY);
  if (!row?.value) return { ...DEFAULT_CONFIG };
  try {
    const parsed = JSON.parse(row.value);
    return {
      journalSymbol: String(parsed.journalSymbol || "GJ"),
      locationId: String(parsed.locationId || ""),
      deptId: String(parsed.deptId || ""),
      accountMap: parsed.accountMap && typeof parsed.accountMap === "object" ? parsed.accountMap : {},
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

// GET /api/integrations/intacct-config
export async function getIntacctConfig(): Promise<any> {
  const cfg = await loadIntacctConfig();
  // Union of the engine's accounts and anything already mapped, so renamed
  // accounts keep their rows visible in the mapping UI.
  const accounts = Array.from(new Set([...KNOWN_ACCOUNTS, ...Object.keys(cfg.accountMap)]));
  const mappedCount = accounts.filter((a) => (cfg.accountMap[a] || "").trim()).length;
  return { ...cfg, accounts, isConfigured: mappedCount === accounts.length && accounts.length > 0 };
}

// POST /api/integrations/intacct-config
export async function saveIntacctConfig(body: any): Promise<any> {
  const cfg: IntacctConfig = {
    journalSymbol: String(body?.journalSymbol || "GJ").trim().toUpperCase(),
    locationId: String(body?.locationId || "").trim(),
    deptId: String(body?.deptId || "").trim(),
    accountMap: {},
  };
  if (body?.accountMap && typeof body.accountMap === "object") {
    for (const [name, no] of Object.entries(body.accountMap)) {
      const v = String(no ?? "").trim();
      if (v) cfg.accountMap[String(name)] = v;
    }
  }
  const existing = await findGlobalConfig(CONFIG_KEY);
  const value = JSON.stringify(cfg);
  if (existing) await client.models.GlobalConfig.update({ id: existing.id, value });
  else await client.models.GlobalConfig.create({ key: CONFIG_KEY, value, label: "Sage Intacct GL Export Config" });
  return { ok: true };
}

const csvCell = (v: unknown): string => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const money2 = (n: number): string => (Math.round(n * 100) / 100).toFixed(2);

// GET /api/accounting/intacct-export?month&year — Intacct GL journal CSV.
export async function intacctExport(query: URLSearchParams): Promise<any> {
  const month = parseInt(query.get("month") || "0", 10);
  const year = parseInt(query.get("year") || "0", 10);
  if (!month || month < 1 || month > 12 || !year) return { __status: 400, error: "Valid month and year required" };

  const [cfg, periods, projects] = await Promise.all([
    loadIntacctConfig(),
    listAll(client.models.AccountingPeriod),
    listAll(client.models.Project),
  ]);
  const period = periods.find((p) => p.month === month && p.year === year);
  if (!period) return { __status: 404, error: "Period not found — generate journal entries first" };
  const entries = await listAll(client.models.JournalEntry, { filter: { periodId: { eq: period.id } } });
  if (entries.length === 0) return { __status: 404, error: "No journal entries in this period" };

  // Every account that actually appears must be mapped — block otherwise.
  const usedAccounts = Array.from(new Set(entries.flatMap((e) => [e.debitAccount, e.creditAccount]))).filter(Boolean);
  const unmapped = usedAccounts.filter((a) => !(cfg.accountMap[a] || "").trim());
  if (unmapped.length > 0) {
    return {
      __status: 400,
      error: `Cannot export — ${unmapped.length} account(s) have no Sage Intacct account number: ${unmapped.join("; ")}. Map them in Admin → Accounting Standard → Sage Intacct GL Export.`,
      unmapped,
    };
  }

  const projName = new Map(projects.map((p) => [p.id, p.name]));
  const lastDay = new Date(year, month, 0).getDate();
  const glDate = `${String(month).padStart(2, "0")}/${String(lastDay).padStart(2, "0")}/${year}`;
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const periodLabel = `${MONTHS[month - 1]} ${year}`;

  const sorted = [...entries].sort((a, b) => String(a.entryType).localeCompare(String(b.entryType)) || (b.amount ?? 0) - (a.amount ?? 0));
  const lines: string[] = ["JOURNAL,DATE,REFERENCE_NO,DESCRIPTION,LINE_NO,ACCT_NO,LOCATION_ID,DEPT_ID,MEMO,DEBIT,CREDIT"];
  let totalDebits = 0, totalCredits = 0;
  sorted.forEach((e, i) => {
    const ref = `NOCAP-${year}${String(month).padStart(2, "0")}-${String(i + 1).padStart(3, "0")}`;
    const desc = `no-cap ${periodLabel} ${e.entryType} — ${e.projectId ? projName.get(e.projectId) ?? "Unknown project" : "Period level"}`;
    const memo = e.description ?? "";
    const amount = e.amount ?? 0;
    totalDebits += amount;
    totalCredits += amount;
    const base = [csvCell(cfg.journalSymbol), glDate, ref, csvCell(desc)];
    const tail = [csvCell(cfg.locationId), csvCell(cfg.deptId), csvCell(memo)];
    lines.push([...base, "1", csvCell(cfg.accountMap[e.debitAccount]), ...tail, money2(amount), ""].join(","));
    lines.push([...base, "2", csvCell(cfg.accountMap[e.creditAccount]), ...tail, "", money2(amount)].join(","));
  });

  // Balanced-by-construction (each entry posts one debit and one credit of the
  // same amount) — assert anyway so a future change can't ship a broken file.
  if (Math.round(totalDebits * 100) !== Math.round(totalCredits * 100)) {
    return { __status: 500, error: `Export aborted — debits (${money2(totalDebits)}) do not equal credits (${money2(totalCredits)}).` };
  }

  return { __csv: lines.join("\n"), __filename: `intacct-gl-${MONTHS[month - 1]}-${year}.csv` };
}
