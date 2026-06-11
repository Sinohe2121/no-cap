/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/audit/{anomalies,pack} — ported from src/app/api/audit/*.
 * (audit/export — 730-line multi-sheet export — and the AI audit endpoints
 * commentary/asu-report are separate follow-ups.)
 */
import { client, listAll, configValue, journalEntriesForPeriod, auditTrailsForJournalEntries } from "./_shared";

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
      // The close engine writes EXPENSE_BUG/EXPENSE_TASK (never bare EXPENSE) —
      // matching only "EXPENSE" made this anomaly impossible to trigger.
      if (["EXPENSE", "EXPENSE_BUG", "EXPENSE_TASK"].includes(entry.entryType) && entry.project.status === "DEV" && entry.project.isCapitalizable) {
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

  // Write-off candidates: a RETIRED project still carrying NBV keeps amortizing
  // (booked assets never silently stop) — but the right accounting answer is
  // usually an impairment/write-off, which is an explicit human decision.
  const amortTotalByProject = new Map<string, number>();
  for (const je of journals) {
    if (!je.projectId || je.entryType !== "AMORTIZATION") continue;
    amortTotalByProject.set(je.projectId, (amortTotalByProject.get(je.projectId) ?? 0) + je.amount);
  }
  for (const project of projects.filter((p) => String(p.status).toUpperCase() === "RETIRED")) {
    const gross = (capTotalByProject.get(project.id) ?? 0) + (project.startingBalance ?? 0);
    const amortized = (amortTotalByProject.get(project.id) ?? 0) + (project.startingAmortization ?? 0);
    const nbv = gross - amortized;
    if (nbv > 1) {
      anomalies.push({ id: nextId(), severity: "HIGH", type: "WRITE_OFF_CANDIDATE", title: `Retired Project Carries ${fmt(nbv)} NBV — Write-Off Candidate`, description: `${project.name} is RETIRED but still has ${fmt(nbv)} of un-amortized capitalized cost on the books (gross ${fmt(gross)}, amortized ${fmt(amortized)}). Under ASC 350-40, abandoned or retired software should be written off in the period of retirement rather than continuing to amortize.`, affectedProject: project.name, affectedProjectId: project.id, affectedAmount: nbv, action: "Record an impairment/write-off journal entry for the remaining NBV, or restore the project status if the retirement was accidental." });
    }
  }

  const order: any = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  anomalies.sort((a, b) => order[a.severity] - order[b.severity]);
  return { count: anomalies.length, anomalies };
}

function getRationale(entryType: string, projectStatus: string, isCapitalizable: boolean, rules: any[]): string {
  if (entryType === "AMORTIZATION") return "Project is in LIVE status — accumulated capitalized costs are being amortized over the useful life per ASC 350-40.";
  // Derive the rationale from the entry type itself. The old version matched
  // rules with a hardcoded STORY issue-type, so an EXPENSE_BUG entry could be
  // captioned "Classified as CAPITALIZE" in the auditor-facing pack.
  const dominantIssueType = entryType === "EXPENSE_BUG" ? "BUG" : "STORY";
  const wantAction = entryType === "CAPITALIZATION" ? "CAPITALIZE" : "EXPENSE";
  for (const rule of rules) {
    const issueMatch = rule.issueType === "ANY" || rule.issueType === dominantIssueType;
    const statusMatch = rule.projectStatus === "ANY" || rule.projectStatus === projectStatus;
    const capMatch = rule.projectCapitalizable === null || rule.projectCapitalizable === isCapitalizable;
    if (issueMatch && statusMatch && capMatch && rule.action === wantAction) {
      return `Classified as ${rule.action} (rule priority ${rule.priority}): issue type matches "${rule.issueType}", project status is "${projectStatus}", capitalizable flag is ${isCapitalizable}.`;
    }
  }
  return entryType === "CAPITALIZATION"
    ? "Classified as CAPITALIZE per the active classification rules (capitalizable project in an eligible status)."
    : entryType === "EXPENSE_TASK"
      ? "Classified as EXPENSE — task/overhead work or below the capitalization threshold."
      : "Classified as EXPENSE per the active classification rules.";
}

export async function auditPack(query: URLSearchParams): Promise<any> {
  const month = parseInt(query.get("month") || "0", 10);
  const year = parseInt(query.get("year") || "0", 10);
  if (!month || !year) throw new Error("month and year query params required");
  const [periods, projects, tickets, rulesRaw] = await Promise.all([
    listAll(client.models.AccountingPeriod),
    listAll(client.models.Project),
    listAll(client.models.JiraTicket),
    configValue("classification_rules"),
  ]);
  const period = periods.find((p) => p.month === month && p.year === year);
  if (!period) throw Object.assign(new Error("Period not found"), { status: 404 });
  // Only this period's entries + their trails — not the whole ledger.
  const journals = await journalEntriesForPeriod(period.id);
  const audits = await auditTrailsForJournalEntries(journals.map((j) => j.id));
  const rules = rulesRaw ? (() => { try { return JSON.parse(rulesRaw); } catch { return []; } })() : [];
  const projById = new Map(projects.map((p) => [p.id, p]));
  const ticketById = new Map(tickets.map((t) => [t.id, t]));
  const auditsByJE = new Map<string, any[]>();
  for (const a of audits) { const arr = auditsByJE.get(a.journalEntryId) ?? []; arr.push(a); auditsByJE.set(a.journalEntryId, arr); }

  const periodJEs = [...journals].sort((a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime());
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

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function generateCommentary(entryType: string, project: any, amount: number, developerCount: number, totalPoints: number, ticketCount: number, month: number, year: number, priorAmount: number | null): string {
  const period = `${MONTH_ABBR[month - 1]} ${year}`;
  const changeDesc = priorAmount !== null
    ? priorAmount === 0 ? " (new this period)" : amount > priorAmount ? ` (↑${fmt(amount - priorAmount)} vs. prior period)` : amount < priorAmount ? ` (↓${fmt(priorAmount - amount)} vs. prior period)` : " (unchanged from prior period)"
    : "";
  if (entryType === "CAPITALIZATION") {
    const devStr = developerCount === 1 ? "1 developer" : `${developerCount} developers`;
    const ptStr = totalPoints === 1 ? "1 story point" : `${totalPoints} story points`;
    const asuNote = project.mgmtAuthorized && project.probableToComplete ? " Both ASU 2025-06 criteria (management authorization and probable-to-complete) are satisfied." : " Note: This project does not yet satisfy all ASU 2025-06 capitalization criteria — review authorization status.";
    return `In ${period}, ${project.name} capitalized ${fmt(amount)}${changeDesc} representing engineering labor costs from ${devStr} across ${ticketCount} tickets (${ptStr} of story work). The project is in ${project.status} phase and is flagged as capitalizable per company policy.${asuNote} Debit: WIP Software Assets | Credit: R&D Salaries / Payroll Expense.`;
  }
  if (entryType === "EXPENSE" || entryType === "EXPENSE_BUG" || entryType === "EXPENSE_TASK") {
    const devStr = developerCount === 1 ? "1 developer" : `${developerCount} developers`;
    const reason = entryType === "EXPENSE_BUG"
      ? "bug/defect remediation is maintenance activity and is expensed as incurred"
      : !project.isCapitalizable ? "the project is designated non-capitalizable" : project.status === "PLANNING" ? "the project is in the PLANNING phase (pre-technological feasibility)" : "tickets are classified as bugs, tasks, or maintenance activity";
    return `In ${period}, ${project.name} expensed ${fmt(amount)}${changeDesc} in R&D costs from ${devStr} across ${ticketCount} tickets. These costs are expensed because ${reason}. Debit: R&D Expense — Software | Credit: Accrued Payroll / Cash.`;
  }
  if (entryType === "AMORTIZATION") return `In ${period}, ${project.name} recognized ${fmt(amount)}${changeDesc} in straight-line amortization expense. The project reached production in a prior period and is being amortized over its estimated useful life per ASC 350-40. Debit: Amortization Expense | Credit: Accumulated Amortization — Software.`;
  return `${entryType} entry of ${fmt(amount)} recorded for ${project.name} in ${period}.`;
}

export async function auditCommentary(query: URLSearchParams): Promise<any> {
  const month = parseInt(query.get("month") || "0", 10);
  const year = parseInt(query.get("year") || "0", 10);
  if (!month || !year) throw new Error("month and year query params required");
  const [periods, projects, tickets] = await Promise.all([
    listAll(client.models.AccountingPeriod), listAll(client.models.Project), listAll(client.models.JiraTicket),
  ]);
  const period = periods.find((p) => p.month === month && p.year === year);
  if (!period) throw Object.assign(new Error("Period not found"), { status: 404 });
  const priorMonth = month === 1 ? 12 : month - 1;
  const priorYear = month === 1 ? year - 1 : year;
  const priorPeriod = periods.find((p) => p.month === priorMonth && p.year === priorYear);
  // Only this period's entries (plus the prior period's, for the deltas).
  const [currentJEs, priorJEs] = await Promise.all([
    journalEntriesForPeriod(period.id),
    priorPeriod ? journalEntriesForPeriod(priorPeriod.id) : Promise.resolve([]),
  ]);
  const audits = await auditTrailsForJournalEntries(currentJEs.map((j) => j.id));
  const projById = new Map(projects.map((p) => [p.id, p]));
  const ticketById = new Map(tickets.map((t) => [t.id, t]));
  const auditsByJE = new Map<string, any[]>();
  for (const a of audits) { const arr = auditsByJE.get(a.journalEntryId) ?? []; arr.push(a); auditsByJE.set(a.journalEntryId, arr); }

  const priorByProject: Record<string, Record<string, number>> = {};
  for (const e of priorJEs) {
    if (!e.projectId) continue;
    priorByProject[e.projectId] ??= {};
    priorByProject[e.projectId][e.entryType] = (priorByProject[e.projectId][e.entryType] || 0) + e.amount;
  }

  const commentary = currentJEs.filter((e) => e.projectId && projById.get(e.projectId)).map((entry) => {
    const project = projById.get(entry.projectId);
    const trails = auditsByJE.get(entry.id) ?? [];
    const devNames = new Set(trails.map((t) => t.developerName));
    const totalPoints = trails.reduce((s, t) => s + (ticketById.get(t.jiraTicketId)?.storyPoints ?? 0), 0);
    const priorAmount = priorByProject[entry.projectId!]?.[entry.entryType] ?? null;
    return { entryId: entry.id, entryType: entry.entryType, projectName: project.name, amount: entry.amount, commentary: generateCommentary(entry.entryType, project, entry.amount, devNames.size, totalPoints, trails.length, month, year, priorAmount) };
  });
  return { month, year, commentary };
}

export async function asuReport(): Promise<any> {
  const [projects, journals, tickets] = await Promise.all([listAll(client.models.Project), listAll(client.models.JournalEntry), listAll(client.models.JiraTicket)]);
  const jeByProject = new Map<string, any[]>();
  for (const j of journals) if (j.projectId) { const arr = jeByProject.get(j.projectId) ?? []; arr.push(j); jeByProject.set(j.projectId, arr); }
  void tickets;
  const capitalizedProjects = projects.filter((p) => p.isCapitalizable && (p.status === "DEV" || p.status === "LIVE") && (jeByProject.get(p.id)?.length ?? 0) > 0);
  let totalAtRisk = 0, fullyCompliant = 0, partiallyCompliant = 0, nonCompliant = 0;
  const assessments = capitalizedProjects
    .sort((a, b) => (b.accumulatedCost ?? 0) - (a.accumulatedCost ?? 0))
    .map((project) => {
      const totalCapitalized = (jeByProject.get(project.id) ?? []).filter((e) => e.entryType === "CAPITALIZATION").reduce((s, e) => s + e.amount, 0);
      const criteriamet = (project.mgmtAuthorized ? 1 : 0) + (project.probableToComplete ? 1 : 0);
      const compliant = project.mgmtAuthorized && project.probableToComplete;
      const atRisk = compliant ? 0 : totalCapitalized;
      totalAtRisk += atRisk;
      if (compliant) fullyCompliant++; else if (criteriamet === 1) partiallyCompliant++; else nonCompliant++;
      let status: string, recommendation: string;
      if (compliant) { status = "COMPLIANT"; recommendation = "No action required. Project satisfies both ASU 2025-06 capitalization criteria."; }
      else if (!project.mgmtAuthorized && !project.probableToComplete) { status = "AT_RISK"; recommendation = `Enable both "Management Authorized" and "Probable to Complete" on the project detail page. Without these, ${fmt(totalCapitalized)} in capitalized costs may need to be restated as R&D expense under ASU 2025-06.`; }
      else if (!project.mgmtAuthorized) { status = "PARTIAL"; recommendation = `Enable "Management Authorized" to complete ASU 2025-06 compliance. ${fmt(totalCapitalized)} at risk without this flag.`; }
      else { status = "PARTIAL"; recommendation = `Enable "Probable to Complete" to complete ASU 2025-06 compliance. ${fmt(totalCapitalized)} at risk without this flag.`; }
      return { projectId: project.id, projectName: project.name, projectStatus: project.status, epicKey: project.epicKey, mgmtAuthorized: project.mgmtAuthorized, probableToComplete: project.probableToComplete, criteriamet, totalCriteria: 2, totalCapitalized, atRisk, complianceStatus: status, recommendation };
    });
  const total = capitalizedProjects.length;
  const complianceScore = total === 0 ? 100 : Math.round((fullyCompliant * 100 + partiallyCompliant * 50) / total);
  const summary = {
    totalCapitalizedProjects: total, fullyCompliant, partiallyCompliant, nonCompliant, totalAtRisk, complianceScore, standardEffectiveDate: "December 15, 2025",
    guidance: total === 0 ? "No capitalized DEV or LIVE projects found." : complianceScore === 100 ? "All active capitalized projects satisfy ASU 2025-06 criteria." : `${nonCompliant + partiallyCompliant} project(s) require remediation before the standard takes effect. ${fmt(totalAtRisk)} in capitalized costs is at risk of restatement.`,
  };
  return { summary, assessments };
}
