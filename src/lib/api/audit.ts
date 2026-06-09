/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/audit/{anomalies,pack} — ported from src/app/api/audit/*.
 * (audit/export — 730-line multi-sheet export — and the AI audit endpoints
 * commentary/asu-report are separate follow-ups.)
 */
import { client, listAll, configValue } from "./_shared";

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const fmt = (n: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);

export async function auditAnomalies(): Promise<any> {
  const [periods, journals, projects, audits] = await Promise.all([
    listAll(client.models.AccountingPeriod),
    listAll(client.models.JournalEntry),
    listAll(client.models.Project),
    listAll(client.models.AuditTrail),
  ]);
  const projById = new Map(projects.map((p) => [p.id, p]));
  const auditCountByJE = new Map<string, number>();
  for (const a of audits) auditCountByJE.set(a.journalEntryId, (auditCountByJE.get(a.journalEntryId) ?? 0) + 1);
  const jeByPeriod = new Map<string, any[]>();
  for (const je of journals) { const arr = jeByPeriod.get(je.periodId) ?? []; arr.push({ ...je, project: je.projectId ? projById.get(je.projectId) ?? null : null, _auditCount: auditCountByJE.get(je.id) ?? 0 }); jeByPeriod.set(je.periodId, arr); }
  const sortedPeriods = [...periods].sort((a, b) => a.year - b.year || a.month - b.month);

  const anomalies: any[] = [];
  let n = 0;
  const nextId = () => `anom-${++n}`;
  const capAmounts = sortedPeriods.map((p) => p.totalCapitalized ?? 0);

  for (let i = 0; i < sortedPeriods.length; i++) {
    const period = sortedPeriods[i];
    const periodLabel = `${MONTH_NAMES[period.month - 1]} ${period.year}`;
    const entries = jeByPeriod.get(period.id) ?? [];
    if (i >= 3) {
      const avg = (capAmounts[i - 1] + capAmounts[i - 2] + capAmounts[i - 3]) / 3;
      if (avg > 0 && (period.totalCapitalized ?? 0) > avg * 2)
        anomalies.push({ id: nextId(), severity: "HIGH", type: "CAP_SPIKE", title: "Capitalization Spike Detected", description: `${periodLabel} capitalized ${fmt(period.totalCapitalized ?? 0)}, which is ${((period.totalCapitalized ?? 0) / avg).toFixed(1)}× the trailing 3-period average of ${fmt(avg)}. This may indicate a misclassification or a legitimate large project milestone requiring documentation.`, affectedPeriod: periodLabel, affectedAmount: period.totalCapitalized ?? 0, action: "Review journal entries for this period and verify each project's classification rationale." });
    }
    for (const entry of entries) {
      if (!entry.project) continue;
      const periodTotal = (period.totalCapitalized ?? 0) + (period.totalExpensed ?? 0) + (period.totalAmortization ?? 0);
      if (periodTotal > 0 && entry.amount / periodTotal > 0.4 && entry.entryType !== "AMORTIZATION")
        anomalies.push({ id: nextId(), severity: "MEDIUM", type: "LARGE_ENTRY", title: "Single Entry Dominates Period", description: `${entry.project.name}'s ${entry.entryType.toLowerCase()} entry of ${fmt(entry.amount)} represents ${Math.round((entry.amount / periodTotal) * 100)}% of the total ${periodLabel} activity (${fmt(periodTotal)}). Concentrated allocations may warrant additional review.`, affectedPeriod: periodLabel, affectedProject: entry.project.name, affectedProjectId: entry.project.id, affectedAmount: entry.amount, action: "Verify that the developer cost allocation and story point split are accurate for this project." });
      if (entry.entryType === "CAPITALIZATION" && entry._auditCount === 0)
        anomalies.push({ id: nextId(), severity: "HIGH", type: "ZERO_TICKET_CAP", title: "Capitalized Entry Has No Supporting Tickets", description: `${entry.project.name} has a capitalization entry of ${fmt(entry.amount)} in ${periodLabel} with zero linked Jira tickets in the audit trail. This will fail an auditor's substantiation test.`, affectedPeriod: periodLabel, affectedProject: entry.project.name, affectedProjectId: entry.project.id, affectedAmount: entry.amount, action: "Run Jira sync to ensure tickets are linked, or void this entry and regenerate the period." });
      if (entry.entryType === "EXPENSE" && entry.project.status === "DEV" && entry.project.isCapitalizable) {
        const hasCap = entries.some((e: any) => e.projectId === entry.projectId && e.entryType === "CAPITALIZATION");
        if (!hasCap) anomalies.push({ id: nextId(), severity: "MEDIUM", type: "DEV_EXPENSE_ONLY", title: "Capitalizable DEV Project Has No Cap Entry", description: `${entry.project.name} is in DEV status and marked capitalizable, but ${periodLabel} only contains expense entries (${fmt(entry.amount)}). Check whether story tickets were assigned to this project — or if the capitalization rule engine needs adjustment.`, affectedPeriod: periodLabel, affectedProject: entry.project.name, affectedProjectId: entry.project.id, affectedAmount: entry.amount, action: "Check classification rules and verify that STORY tickets exist for this project in this period." });
      }
    }
  }

  // ASU 2025-06 gaps on capitalizable projects with posted entries
  const jeCountByProject = new Map<string, number>();
  const capTotalByProject = new Map<string, number>();
  for (const je of journals) {
    if (!je.projectId) continue;
    jeCountByProject.set(je.projectId, (jeCountByProject.get(je.projectId) ?? 0) + 1);
    if (je.entryType === "CAPITALIZATION") capTotalByProject.set(je.projectId, (capTotalByProject.get(je.projectId) ?? 0) + je.amount);
  }
  for (const project of projects.filter((p) => p.isCapitalizable)) {
    if ((jeCountByProject.get(project.id) ?? 0) === 0) continue;
    const missing: string[] = [];
    if (!project.mgmtAuthorized) missing.push("Management Authorization");
    if (!project.probableToComplete) missing.push("Probable to Complete");
    if (missing.length > 0) {
      const totalCap = capTotalByProject.get(project.id) ?? 0;
      anomalies.push({ id: nextId(), severity: missing.length === 2 ? "HIGH" : "MEDIUM", type: "ASU_GAP", title: `ASU 2025-06 Compliance Gap — ${project.name}`, description: `${project.name} has capitalized ${fmt(totalCap)} in development costs but is missing required ASU 2025-06 criteria: ${missing.join(" and ")}. Under the new standard (effective Dec 15, 2025), these costs may need to be expensed.`, affectedProject: project.name, affectedProjectId: project.id, affectedAmount: totalCap, action: `Navigate to the project detail page and enable ${missing.join(" and ")} to satisfy ASU 2025-06 requirements.`, fix: { type: "ASU_GAP", projectId: project.id, missingMgmtAuth: !project.mgmtAuthorized, missingProbable: !project.probableToComplete } });
    }
  }

  const order: any = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  anomalies.sort((a, b) => order[a.severity] - order[b.severity]);
  return { count: anomalies.length, anomalies };
}

function getRationale(entryType: string, projectStatus: string, isCapitalizable: boolean, rules: any[]): string {
  if (entryType === "AMORTIZATION") return "Project is in LIVE status — accumulated capitalized costs are being amortized over the useful life per ASC 350-40.";
  for (const rule of rules) {
    const issueMatch = rule.issueType === "ANY" || rule.issueType === "STORY";
    const statusMatch = rule.projectStatus === "ANY" || rule.projectStatus === projectStatus;
    const capMatch = rule.projectCapitalizable === null || rule.projectCapitalizable === isCapitalizable;
    if (issueMatch && statusMatch && capMatch) return `Classified as ${rule.action} (rule priority ${rule.priority}): issue type matches "${rule.issueType}", project status is "${projectStatus}", capitalizable flag is ${isCapitalizable}.`;
  }
  return "Defaulted to EXPENSE — no matching classification rule found.";
}

export async function auditPack(query: URLSearchParams): Promise<any> {
  const month = parseInt(query.get("month") || "0", 10);
  const year = parseInt(query.get("year") || "0", 10);
  if (!month || !year) throw new Error("month and year query params required");
  const [periods, journals, projects, audits, tickets, rulesRaw] = await Promise.all([
    listAll(client.models.AccountingPeriod),
    listAll(client.models.JournalEntry),
    listAll(client.models.Project),
    listAll(client.models.AuditTrail),
    listAll(client.models.JiraTicket),
    configValue("classification_rules"),
  ]);
  const period = periods.find((p) => p.month === month && p.year === year);
  if (!period) throw Object.assign(new Error("Period not found"), { status: 404 });
  const rules = rulesRaw ? (() => { try { return JSON.parse(rulesRaw); } catch { return []; } })() : [];
  const projById = new Map(projects.map((p) => [p.id, p]));
  const ticketById = new Map(tickets.map((t) => [t.id, t]));
  const auditsByJE = new Map<string, any[]>();
  for (const a of audits) { const arr = auditsByJE.get(a.journalEntryId) ?? []; arr.push(a); auditsByJE.set(a.journalEntryId, arr); }

  const periodJEs = journals.filter((j) => j.periodId === period.id).sort((a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime());
  const entries = periodJEs.map((entry) => {
    const project = entry.projectId ? projById.get(entry.projectId) : null;
    const trails = (auditsByJE.get(entry.id) ?? []).sort((a, b) => (b.allocatedAmount ?? 0) - (a.allocatedAmount ?? 0));
    const devSummary: Record<string, any> = {};
    for (const trail of trails) {
      devSummary[trail.developerName] ??= { name: trail.developerName, tickets: 0, points: 0, amount: 0 };
      devSummary[trail.developerName].tickets += 1;
      devSummary[trail.developerName].points += ticketById.get(trail.jiraTicketId)?.storyPoints ?? 0;
      devSummary[trail.developerName].amount += trail.allocatedAmount ?? 0;
    }
    return {
      id: entry.id, entryType: entry.entryType, debitAccount: entry.debitAccount, creditAccount: entry.creditAccount, amount: entry.amount, description: entry.description,
      project: project ? { id: project.id, name: project.name, status: project.status, isCapitalizable: project.isCapitalizable, mgmtAuthorized: project.mgmtAuthorized, probableToComplete: project.probableToComplete } : null,
      rationale: project ? getRationale(entry.entryType, project.status, !!project.isCapitalizable, rules) : "Period-level overhead adjustment — no project association.",
      developerSummary: Object.values(devSummary), auditTrailCount: trails.length, ticketIds: trails.map((t) => t.ticketId),
    };
  });
  const totalTickets = entries.reduce((s, e) => s + e.auditTrailCount, 0);
  const totalDevelopers = new Set(entries.flatMap((e) => e.developerSummary.map((d: any) => d.name))).size;
  return {
    period: { id: period.id, month: period.month, year: period.year, status: period.status, totalCapitalized: period.totalCapitalized, totalExpensed: period.totalExpensed, totalAmortization: period.totalAmortization, grandTotal: (period.totalCapitalized ?? 0) + (period.totalExpensed ?? 0) + (period.totalAmortization ?? 0) },
    summary: { entryCount: entries.length, totalTickets, totalDevelopers, capitalizationRate: (period.totalCapitalized ?? 0) + (period.totalExpensed ?? 0) > 0 ? (period.totalCapitalized ?? 0) / ((period.totalCapitalized ?? 0) + (period.totalExpensed ?? 0)) : 0 },
    entries,
  };
}
