/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/accounting/* view endpoints — ported from src/app/api/accounting/*.
 * (The 723-line period-close POST that generates journal entries is a separate
 * follow-up; this covers the read paths the Accounting pages use.)
 */
import { client, listAll, calculateAmortization } from "./_shared";
import { ENTRY_TYPES } from "@/lib/constants";

// GET /api/accounting — accounting-period list with per-period JE summary.
export async function accountingSummary(): Promise<any> {
  const [periods, journals] = await Promise.all([
    listAll(client.models.AccountingPeriod),
    listAll(client.models.JournalEntry),
  ]);
  const totalsByPeriod = new Map<string, any>();
  for (const je of journals) {
    const t = totalsByPeriod.get(je.periodId) ?? { totalCapitalized: 0, totalExpensed: 0, totalAmortization: 0, journalEntryCount: 0 };
    t.journalEntryCount += 1;
    if (je.entryType === "CAPITALIZATION") t.totalCapitalized += je.amount;
    else if (["EXPENSE", "EXPENSE_BUG", "EXPENSE_TASK"].includes(je.entryType)) t.totalExpensed += je.amount;
    else if (je.entryType === "AMORTIZATION") t.totalAmortization += je.amount;
    totalsByPeriod.set(je.periodId, t);
  }
  return [...periods]
    .sort((a, b) => b.year - a.year || b.month - a.month)
    .map((p) => {
      const c = totalsByPeriod.get(p.id) ?? { totalCapitalized: 0, totalExpensed: 0, totalAmortization: 0, journalEntryCount: 0 };
      return {
        id: p.id, month: p.month, year: p.year, status: p.status, ...c,
        // Control totals persisted by the close engine — the payroll tie-out
        // banner reads these (it previously vanished on the first refetch
        // because they only existed in the close mutation's response).
        totalFullyLoadedPayroll: p.totalFullyLoadedPayroll ?? undefined,
        controlDelta: p.controlDelta ?? undefined,
        totalExpensedBugs: p.totalExpensedBugs ?? undefined,
        totalExpensedTasks: p.totalExpensedTasks ?? undefined,
        totalAdjustment: p.totalAdjustment ?? undefined,
        generatedBy: p.generatedBy ?? null,
        generatedAt: p.generatedAt ?? null,
        journalEntries: [], entriesLoaded: false,
      };
    });
}

// PATCH /api/accounting — update an accounting period's status.
export async function updatePeriodStatus(body: any): Promise<any> {
  return (await client.models.AccountingPeriod.update({ id: body.periodId, status: body.status })).data;
}

// GET /api/accounting/export?month&year — journal-entries CSV for one period.
// (The old UI navigated to this path, which had no handler at all — the
// "Download CSV" button 404'd.)
const csvCell = (v: unknown): string => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export async function accountingExport(query: URLSearchParams): Promise<any> {
  const month = parseInt(query.get("month") || "0", 10);
  const year = parseInt(query.get("year") || "0", 10);
  if (!month || month < 1 || month > 12 || !year) return { __status: 400, error: "Valid month and year required" };
  const [periods, projects] = await Promise.all([
    listAll(client.models.AccountingPeriod),
    listAll(client.models.Project),
  ]);
  const period = periods.find((p) => p.month === month && p.year === year);
  if (!period) return { __status: 404, error: "Period not found — generate journal entries first" };
  const entries = await listAll(client.models.JournalEntry, { filter: { periodId: { eq: period.id } } });
  const projName = new Map(projects.map((p) => [p.id, p.name]));
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const lines = [
    ["Entry Type", "Project", "Debit Account", "Credit Account", "Amount", "Description"].join(","),
    ...[...entries]
      .sort((a, b) => String(a.entryType).localeCompare(String(b.entryType)) || (b.amount ?? 0) - (a.amount ?? 0))
      .map((e) => [
        csvCell(e.entryType),
        csvCell(e.projectId ? projName.get(e.projectId) ?? e.projectId : "Period Adjustment"),
        csvCell(e.debitAccount),
        csvCell(e.creditAccount),
        (e.amount ?? 0).toFixed(2),
        csvCell(e.description),
      ].join(",")),
  ];
  return { __csv: lines.join("\n"), __filename: `journal-entries-${MONTHS[month - 1]}-${year}.csv` };
}

export async function listPeriods(): Promise<any> {
  const [periods, journals] = await Promise.all([
    listAll(client.models.AccountingPeriod),
    listAll(client.models.JournalEntry),
  ]);
  const withEntries = new Set(journals.map((j) => j.periodId));
  return periods
    .filter((p) => withEntries.has(p.id))
    .sort((a, b) => a.year - b.year || a.month - b.month)
    .map((p) => ({ id: p.id, month: p.month, year: p.year, status: p.status, hasEntries: true }));
}

export async function getJournalEntry(id: string): Promise<any> {
  const entry = (await client.models.JournalEntry.get({ id })).data;
  if (!entry) throw Object.assign(new Error("Entry not found"), { status: 404 });
  const [project, period, audits] = await Promise.all([
    entry.projectId ? client.models.Project.get({ id: entry.projectId }).then((r: any) => r.data) : Promise.resolve(null),
    client.models.AccountingPeriod.get({ id: entry.periodId }).then((r: any) => r.data),
    listAll(client.models.AuditTrail, { filter: { journalEntryId: { eq: id } } }),
  ]);
  // Fetch only the tickets this entry's trails reference — opening one audit
  // modal used to download the ENTIRE JiraTicket table.
  const ticketIds = Array.from(new Set(audits.map((a) => a.jiraTicketId)));
  const ticketRows = await Promise.all(ticketIds.map((tid) => client.models.JiraTicket.get({ id: tid }).then((r: any) => r.data)));
  const ticketById = new Map(ticketRows.filter(Boolean).map((t: any) => [t.id, t]));
  const sortedAudits = [...audits]
    .sort((a, b) => (b.allocatedAmount ?? 0) - (a.allocatedAmount ?? 0))
    .map((at) => ({ ...at, jiraTicket: ticketById.get(at.jiraTicketId) ?? null }));

  const enriched: Record<string, unknown> = {
    id: entry.id, entryType: entry.entryType, debitAccount: entry.debitAccount, creditAccount: entry.creditAccount,
    amount: entry.amount, description: entry.description,
    project: project ? { id: project.id, name: project.name, status: project.status } : null,
    period: period ? { month: period.month, year: period.year } : null,
    auditTrails: sortedAudits,
  };

  if (entry.entryType === ENTRY_TYPES.AMORTIZATION && project) {
    if (sortedAudits.length > 0) {
      // Ticket-level entry: explain it with its OWN audit rows. Recomputing
      // project-level amortization here produced numbers that didn't reconcile
      // to the entry amount being annotated.
      const ticketBasis = sortedAudits.reduce((s: number, at: any) => s + (at.jiraTicket?.allocatedAmount ?? 0), 0);
      enriched.amortizationDetails = {
        totalCostBasis: ticketBasis,
        accumulatedCost: project.accumulatedCost, startingBalance: project.startingBalance,
        startingAmortization: project.startingAmortization, usefulLifeMonths: project.amortizationMonths,
        monthlyRate: entry.amount, monthsElapsed: null,
        totalAmortization: null, netBookValue: null, launchDate: project.launchDate,
        ticketLevel: true, ticketCount: sortedAudits.length,
      };
    } else if (project.launchDate && period) {
      // Legacy project-level entry: the startingBalance layer only (matching
      // the close engine) — including accumulatedCost double-counted the
      // ticket layer and re-levelized the schedule.
      const amort = calculateAmortization(
        0, project.startingBalance ?? 0, project.startingAmortization ?? 0,
        project.amortizationMonths ?? 36, new Date(project.launchDate), new Date(period.year, period.month - 1, 15),
      );
      enriched.amortizationDetails = {
        totalCostBasis: project.startingBalance ?? 0,
        accumulatedCost: project.accumulatedCost, startingBalance: project.startingBalance,
        startingAmortization: project.startingAmortization, usefulLifeMonths: project.amortizationMonths,
        monthlyRate: amort.monthlyAmortization, monthsElapsed: amort.monthsElapsed,
        totalAmortization: amort.totalAmortization, netBookValue: amort.netBookValue, launchDate: project.launchDate,
        ticketLevel: false,
      };
    }
  }

  if (["CAPITALIZATION", "EXPENSE", "EXPENSE_BUG", "EXPENSE_TASK"].includes(entry.entryType)) {
    const devSummary: Record<string, any> = {};
    for (const trail of sortedAudits) {
      devSummary[trail.developerName] ??= { name: trail.developerName, ticketCount: 0, totalPoints: 0, totalAmount: 0 };
      devSummary[trail.developerName].ticketCount += 1;
      devSummary[trail.developerName].totalPoints += trail.jiraTicket?.storyPoints ?? 0;
      devSummary[trail.developerName].totalAmount += trail.allocatedAmount ?? 0;
    }
    enriched.developerSummary = Object.values(devSummary);
  }
  return enriched;
}

export async function getPeriodEntries(periodId: string): Promise<any> {
  const [entries, projects] = await Promise.all([
    listAll(client.models.JournalEntry, { filter: { periodId: { eq: periodId } } }),
    listAll(client.models.Project),
  ]);
  const projById = new Map(projects.map((p) => [p.id, p]));
  return [...entries]
    .sort((a, b) => String(a.entryType).localeCompare(String(b.entryType)) || new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime())
    .map((e) => {
      const p = e.projectId ? projById.get(e.projectId) : null;
      return { id: e.id, entryType: e.entryType, debitAccount: e.debitAccount, creditAccount: e.creditAccount, amount: e.amount, description: e.description, project: p ? { id: p.id, name: p.name } : null };
    });
}
