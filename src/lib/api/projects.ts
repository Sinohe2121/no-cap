/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/projects[...] — ported from src/app/api/projects/*. Prisma groupBy
 * aggregations reproduced as in-memory grouping over the Amplify Data client.
 */
import { client, listAll, configValue, isTicketActiveInPeriod, getQualifyingPeriodLabels, computeLoadedCost } from "./_shared";
import { ENTRY_TYPES } from "@/lib/constants";

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export async function listProjects(): Promise<any> {
  const fyRaw = await configValue("FISCAL_YEAR_START_MONTH");
  const fyStartMonth = (() => {
    const raw = fyRaw ? parseInt(fyRaw, 10) : 1;
    return Number.isFinite(raw) ? Math.min(12, Math.max(1, raw)) : 1;
  })();
  const today = new Date();
  const todayMonth = today.getMonth() + 1;
  const todayYear = today.getFullYear();
  const fyStartYear = todayMonth >= fyStartMonth ? todayYear : todayYear - 1;
  const fyEndMonth = fyStartMonth === 1 ? 12 : fyStartMonth - 1;
  const fyEndYear = fyStartMonth === 1 ? fyStartYear : fyStartYear + 1;
  const fyStartIdx = fyStartYear * 12 + (fyStartMonth - 1);
  const fyEndIdx = fyEndYear * 12 + (fyEndMonth - 1);
  const inFiscalYear = (m: number, y: number) => {
    const idx = y * 12 + (m - 1);
    return idx >= fyStartIdx && idx <= fyEndIdx;
  };

  const tracked = [ENTRY_TYPES.CAPITALIZATION, ENTRY_TYPES.EXPENSE_BUG, ENTRY_TYPES.EXPENSE_TASK, ENTRY_TYPES.AMORTIZATION];
  const [projects, tickets, journal, periods] = await Promise.all([
    listAll(client.models.Project),
    listAll(client.models.JiraTicket),
    listAll(client.models.JournalEntry),
    listAll(client.models.AccountingPeriod),
  ]);

  const ticketStatsByProject = new Map<string, { ticketCount: number; storyPoints: number; bugCount: number }>();
  for (const t of tickets) {
    if (!t.projectId) continue;
    const cur = ticketStatsByProject.get(t.projectId) ?? { ticketCount: 0, storyPoints: 0, bugCount: 0 };
    cur.ticketCount += 1;
    cur.storyPoints += t.storyPoints ?? 0;
    if ((t.issueType || "").toUpperCase() === "BUG") cur.bugCount += 1;
    ticketStatsByProject.set(t.projectId, cur);
  }

  const periodById = new Map(periods.map((p) => [p.id, p]));
  const journalStatsByProject = new Map<string, { ytdCapPosted: number; itdExpPosted: number; ytdExpPosted: number; itdAmortPosted: number }>();
  for (const row of journal) {
    if (!row.projectId || !tracked.includes(row.entryType)) continue;
    const cur = journalStatsByProject.get(row.projectId) ?? { ytdCapPosted: 0, itdExpPosted: 0, ytdExpPosted: 0, itdAmortPosted: 0 };
    const amount = row.amount ?? 0;
    const period = periodById.get(row.periodId);
    const inFY = period ? inFiscalYear(period.month, period.year) : false;
    if (row.entryType === ENTRY_TYPES.CAPITALIZATION) {
      if (inFY) cur.ytdCapPosted += amount;
    } else if (row.entryType === ENTRY_TYPES.EXPENSE_BUG || row.entryType === ENTRY_TYPES.EXPENSE_TASK) {
      cur.itdExpPosted += amount;
      if (inFY) cur.ytdExpPosted += amount;
    } else if (row.entryType === ENTRY_TYPES.AMORTIZATION) {
      cur.itdAmortPosted += amount;
    }
    journalStatsByProject.set(row.projectId, cur);
  }

  const childrenByParent = new Map<string, any[]>();
  for (const p of projects) {
    if (p.parentProjectId) {
      const arr = childrenByParent.get(p.parentProjectId) ?? [];
      arr.push({
        id: p.id, name: p.name, startingBalance: p.startingBalance, startingAmortization: p.startingAmortization,
        amortizationMonths: p.amortizationMonths, launchDate: p.launchDate, status: p.status,
      });
      childrenByParent.set(p.parentProjectId, arr);
    }
  }

  const sorted = [...projects].sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
  return sorted.map((p) => {
    const js = journalStatsByProject.get(p.id) ?? { ytdCapPosted: 0, itdExpPosted: 0, ytdExpPosted: 0, itdAmortPosted: 0 };
    const ts = ticketStatsByProject.get(p.id) ?? { ticketCount: 0, storyPoints: 0, bugCount: 0 };
    const allocatedAmount = (p.accumulatedCost ?? 0) + (p.startingBalance ?? 0);
    const itdCost = (p.accumulatedCost ?? 0) + js.itdExpPosted + (p.startingBalance ?? 0);
    const ytdCost = js.ytdCapPosted + js.ytdExpPosted;
    const depreciation = js.itdAmortPosted + (p.startingAmortization ?? 0);
    const netAssetValue = Math.max(0, allocatedAmount - depreciation);
    return {
      id: p.id, name: p.name, description: p.description, epicKey: p.epicKey, status: p.status,
      isCapitalizable: p.isCapitalizable, isQRE: p.isQRE ?? false, amortizationMonths: p.amortizationMonths,
      totalCost: itdCost, accumulatedCost: ytdCost, ytdCost, itdCost, allocatedAmount, depreciation, netAssetValue,
      startingBalance: p.startingBalance, startingAmortization: p.startingAmortization, startDate: p.startDate,
      launchDate: p.launchDate, overrideReason: p.overrideReason, mgmtAuthorized: p.mgmtAuthorized ?? false,
      probableToComplete: p.probableToComplete ?? false, ticketCount: ts.ticketCount, storyPoints: ts.storyPoints,
      bugCount: ts.bugCount, parentProjectId: p.parentProjectId || null, legacyChildren: childrenByParent.get(p.id) || [],
    };
  });
}

function normalizeIssueType(type: string): string {
  const u = (type || "Task").toUpperCase();
  if (u === "STORY") return "Story";
  if (u === "BUG") return "Bug";
  if (u === "EPIC") return "Epic";
  if (u === "SUBTASK" || u === "SUB-TASK") return "Subtask";
  return "Task";
}

export async function costByType(query: URLSearchParams): Promise<any> {
  const startParam = query.get("start") || query.get("startDate");
  const endParam = query.get("end") || query.get("endDate");

  const [fringeRaw, meetingRaw, bugRaw, otherRaw, developers, allImports, allEntries, allTickets, projects, qualifying] = await Promise.all([
    configValue("FRINGE_BENEFIT_RATE"),
    configValue("MEETING_TIME_RATE"),
    configValue("BUG_SP_FALLBACK"),
    configValue("OTHER_SP_FALLBACK"),
    listAll(client.models.Developer, { filter: { isActive: { eq: true } } }),
    listAll(client.models.PayrollImport),
    listAll(client.models.PayrollEntry),
    listAll(client.models.JiraTicket),
    listAll(client.models.Project),
    getQualifyingPeriodLabels(),
  ]);

  const entriesByImport = new Map<string, any[]>();
  for (const e of allEntries) {
    const arr = entriesByImport.get(e.payrollImportId) ?? [];
    arr.push(e);
    entriesByImport.set(e.payrollImportId, arr);
  }
  const payrollImports = [...allImports]
    .map((i) => ({ ...i, entries: entriesByImport.get(i.id) ?? [] }))
    .filter((p) => qualifying.has(p.label))
    .sort((a, b) => new Date(b.payDate).getTime() - new Date(a.payDate).getTime());

  const globalFringeRate = fringeRaw ? parseFloat(fringeRaw) : 0.25;
  const globalMeetingRate = meetingRaw ? parseFloat(meetingRaw) : 0;
  const bugSpFallback = parseFloat(bugRaw ?? "1") || 1;
  const otherSpFallback = parseFloat(otherRaw ?? "1") || 1;
  const appliedSP = (t: any) => (t.storyPoints > 0 ? t.storyPoints : t.issueType?.toUpperCase() === "BUG" ? bugSpFallback : otherSpFallback);
  const asActive = (t: any) => ({ importPeriod: t.importPeriod ?? null, resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null });

  const devMap = new Map(developers.map((d) => [d.id, d]));
  const capitalizable = new Set(projects.filter((p) => p.isCapitalizable).map((p) => p.id));

  const latestSalaryByDev: Record<string, number> = {};
  if (payrollImports.length > 0) for (const e of payrollImports[0].entries) latestSalaryByDev[e.developerId] = e.grossSalary;

  const monthlySalary: Record<string, Record<string, number>> = {};
  const labelsByMonth: Record<string, string[]> = {};
  for (const imp of payrollImports) {
    const pd = new Date(imp.payDate);
    const key = `${pd.getFullYear()}-${String(pd.getMonth() + 1).padStart(2, "0")}`;
    monthlySalary[key] ??= {};
    labelsByMonth[key] ??= [];
    labelsByMonth[key].push(imp.label);
    for (const e of imp.entries) monthlySalary[key][e.developerId] = e.grossSalary;
  }

  let filteredMonths = Object.keys(monthlySalary).sort();
  if (startParam && endParam) {
    const rangeStart = new Date(startParam + "T00:00:00");
    const rangeEnd = new Date(endParam + "T23:59:59");
    filteredMonths = filteredMonths.filter((key) => {
      const [y, m] = key.split("-").map(Number);
      const monthDate = new Date(y, m - 1, 1);
      return monthDate >= new Date(rangeStart.getFullYear(), rangeStart.getMonth(), 1) && monthDate <= rangeEnd;
    });
  }

  const monthlyByType: Record<string, Record<string, number>> = {};
  for (const monthKey of filteredMonths) {
    monthlyByType[monthKey] = { Story: 0, Bug: 0, Task: 0, Epic: 0, Subtask: 0, Capex: 0 };
    const salaryLookup = monthlySalary[monthKey] || latestSalaryByDev;
    const periodLabels = labelsByMonth[monthKey] || [];

    const ticketsByDevInMonth: Record<string, any[]> = {};
    for (const t of allTickets) {
      if (!t.assigneeId || !t.importPeriod) continue;
      if (!periodLabels.some((label) => isTicketActiveInPeriod(asActive(t), label))) continue;
      (ticketsByDevInMonth[t.assigneeId] ??= []).push(t);
    }

    for (const [devId, devTickets] of Object.entries(ticketsByDevInMonth)) {
      const dev = devMap.get(devId);
      if (!dev) continue;
      const salary = salaryLookup[devId] || latestSalaryByDev[devId] || 0;
      if (salary <= 0) continue;
      const netCost = computeLoadedCost(salary, dev.fringeBenefitRate || globalFringeRate, dev.stockCompAllocation ?? 0) * (1 - globalMeetingRate);
      if (netCost <= 0) continue;
      const totalPoints = devTickets.reduce((s, t) => s + appliedSP(t), 0);
      if (totalPoints <= 0) continue;

      const typePoints: Record<string, number> = {};
      let capexPoints = 0;
      for (const t of devTickets) {
        const sp = appliedSP(t);
        typePoints[normalizeIssueType(t.issueType)] = (typePoints[normalizeIssueType(t.issueType)] || 0) + sp;
        if (t.issueType?.toUpperCase() === "STORY" && t.projectId && capitalizable.has(t.projectId)) capexPoints += sp;
      }
      for (const [type, points] of Object.entries(typePoints)) monthlyByType[monthKey][type] = (monthlyByType[monthKey][type] || 0) + (points / totalPoints) * netCost;
      monthlyByType[monthKey].Capex += (capexPoints / totalPoints) * netCost;
    }
  }

  return Object.keys(monthlyByType).sort().map((key) => {
    const [yearStr, monthStr] = key.split("-");
    const d = monthlyByType[key];
    const monthHeadcount = monthlySalary[key] ? Object.keys(monthlySalary[key]).length : 0;
    return {
      label: `${MONTH_ABBR[parseInt(monthStr) - 1]} ${yearStr}`,
      Story: Math.round((d.Story || 0) * 100) / 100,
      Bug: Math.round((d.Bug || 0) * 100) / 100,
      Task: Math.round((d.Task || 0) * 100) / 100,
      Epic: Math.round((d.Epic || 0) * 100) / 100,
      Subtask: Math.round((d.Subtask || 0) * 100) / 100,
      Capex: Math.round((d.Capex || 0) * 100) / 100,
      headcount: monthHeadcount,
    };
  });
}
