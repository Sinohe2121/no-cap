/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Report aggregations — ported verbatim from the browser adapter
 * (src/lib/api/costAllocation.ts + reports.ts portfolio), with config and
 * engine helpers swapped for the backend equivalents in period-costs/calc.ts.
 * The math must stay engine-identical (same config keys, SP fallbacks, fringe
 * precedence, net-of-meeting distribution) so these views tie to posted
 * journal entries.
 */
import { isTicketActiveInPeriod, calculateAmortization } from "../period-costs/calc";
import { listAll, loadConfigMap } from "../shared/dynamo";

const ENTRY_TYPES = { CAPITALIZATION: "CAPITALIZATION", AMORTIZATION: "AMORTIZATION" };

interface EngineCfg {
  fringeRate: number;
  meetingRate: number;
  defaultAmortLife: number;
  appliedSP: (t: any) => number;
}

async function loadEngineCfg(client: any): Promise<EngineCfg> {
  const cfg = await loadConfigMap(client);
  const fringeRaw = cfg.get("FRINGE_BENEFIT_RATE");
  const meetingRaw = cfg.get("MEETING_TIME_RATE");
  const bugSpFallback = parseFloat(cfg.get("BUG_SP_FALLBACK") ?? "1") || 1;
  const otherSpFallback = parseFloat(cfg.get("OTHER_SP_FALLBACK") ?? "1") || 1;
  return {
    fringeRate: fringeRaw ? parseFloat(fringeRaw) : 0.25,
    meetingRate: meetingRaw ? parseFloat(meetingRaw) : 0,
    defaultAmortLife: parseInt(cfg.get("DEFAULT_AMORTIZATION_LIFE") ?? "36", 10) || 36,
    appliedSP: (t: any) => (t.storyPoints > 0 ? t.storyPoints : (t.issueType || "").toUpperCase() === "BUG" ? bugSpFallback : otherSpFallback),
  };
}

const computeLoadedCost = (salary: number, fringeRate: number, sbc: number) => salary + salary * fringeRate + sbc;

/** Payroll labels that ALSO have a Jira ticket import (qualifying periods). */
function qualifyingLabels(imports: any[], tickets: any[]): Set<string> {
  const ticketLabels = new Set(tickets.map((t) => t.importPeriod).filter(Boolean));
  const out = new Set<string>();
  for (const imp of imports) if (ticketLabels.has(imp.label)) out.add(imp.label);
  return out;
}

const asActive = (t: any) => ({ importPeriod: t.importPeriod ?? null, resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null });

// ── action: "ticket-matrix" (GET /api/cost-allocation/ticket-matrix) ──
export async function ticketMatrix(client: any): Promise<any> {
  const [ec, imports, entries, developers, tickets, projects] = await Promise.all([
    loadEngineCfg(client),
    listAll(client.models.PayrollImport), listAll(client.models.PayrollEntry), listAll(client.models.Developer),
    listAll(client.models.JiraTicket), listAll(client.models.Project),
  ]);
  const qualifying = qualifyingLabels(imports, tickets);
  const globalFringeRate = ec.fringeRate;
  const appliedSP = ec.appliedSP;
  const devById = new Map(developers.map((d: any) => [d.id, d]));
  const projById = new Map(projects.map((p: any) => [p.id, p]));
  const entriesByImport = new Map<string, any[]>();
  for (const e of entries) { if (e.grossSalary <= 1) continue; const arr = entriesByImport.get(e.payrollImportId) ?? []; arr.push(e); entriesByImport.set(e.payrollImportId, arr); }
  const payrollImports = [...imports]
    .filter((p) => qualifying.has(p.label))
    .sort((a, b) => new Date(b.payDate).getTime() - new Date(a.payDate).getTime());
  const ticketsJoined = tickets.filter((t: any) => t.assigneeId).map((t: any) => ({ ...t, assignee: t.assigneeId ? devById.get(t.assigneeId) ?? null : null, project: t.projectId ? projById.get(t.projectId) ?? null : null }));

  const periods = payrollImports.map((imp) => {
    const meetingRate = imp.meetingTimeRate ?? ec.meetingRate;
    const fringeRate = imp.fringeBenefitRate ?? globalFringeRate;
    const developersRow = (entriesByImport.get(imp.id) ?? []).map((entry) => {
      const dev = devById.get(entry.developerId);
      const salary = entry.grossSalary;
      // Engine parity: developer-level fringe wins over import/global; entry
      // SBC wins over the developer-level allocation.
      const fringe = salary * (dev?.fringeBenefitRate ?? fringeRate);
      const sbc = (entry.sbcAmount || 0) > 0 ? entry.sbcAmount : (dev?.stockCompAllocation ?? 0);
      const loadedCost = salary + fringe + sbc;
      return { id: dev?.id ?? entry.developerId, name: dev?.name ?? "Unknown", salary, fringe, sbc, loadedCost, netCost: loadedCost * (1 - meetingRate) };
    }).sort((a, b) => a.name.localeCompare(b.name));
    const devMap = new Map(developersRow.map((d) => [d.id, d]));
    const periodTickets = ticketsJoined.filter((t: any) => isTicketActiveInPeriod(asActive(t), imp.label));
    const devTotalAppliedSP: Record<string, number> = {};
    for (const t of periodTickets) if (t.assigneeId && devMap.has(t.assigneeId)) devTotalAppliedSP[t.assigneeId] = (devTotalAppliedSP[t.assigneeId] || 0) + appliedSP(t);
    const tks = periodTickets.map((t: any) => {
      const allocations: Record<string, { pct: number; amount: number }> = {};
      if (t.assigneeId && devMap.has(t.assigneeId)) {
        const totalASP = devTotalAppliedSP[t.assigneeId] || 0;
        const dev = devMap.get(t.assigneeId)!;
        const pct = totalASP > 0 ? Math.min(appliedSP(t) / totalASP, 1) : 0;
        allocations[t.assigneeId] = { pct, amount: dev.netCost * pct };
      }
      return {
        id: t.id, ticketId: t.ticketId, summary: t.summary, projectName: t.project?.name || "Unlinked",
        isCapitalizable: t.project?.isCapitalizable ?? false, assigneeName: t.assignee?.name || "Unassigned",
        assigneeId: t.assigneeId, storyPoints: t.storyPoints, appliedSP: appliedSP(t), resolutionDate: t.resolutionDate,
        importPeriod: t.importPeriod, isCarryForward: !!t.importPeriod && t.importPeriod !== imp.label, allocations,
      };
    });
    tks.sort((a: any, b: any) => a.projectName.localeCompare(b.projectName) || a.ticketId.localeCompare(b.ticketId));
    const devTotals: Record<string, number> = {};
    for (const t of tks) for (const [devId, alloc] of Object.entries(t.allocations) as [string, any][]) devTotals[devId] = (devTotals[devId] || 0) + alloc.amount;
    const totalAllocated = Object.values(devTotals).reduce((s, v) => s + v, 0);
    const totalLoadedCost = developersRow.reduce((s, d) => s + d.loadedCost, 0);
    return { label: imp.label, payDate: imp.payDate, developers: developersRow, tickets: tks, devTotals, totalAllocated, totalLoadedCost, unallocated: totalLoadedCost - totalAllocated };
  });
  return { periods, globalFringeRate };
}

// ── action: "cost-allocation" (GET /api/cost-allocation) ──
export async function costAllocation(client: any): Promise<any> {
  const [ec, developers, imports, entries, tickets, projects] = await Promise.all([
    loadEngineCfg(client),
    listAll(client.models.Developer, { filter: { isActive: { eq: true } } }),
    listAll(client.models.PayrollImport),
    listAll(client.models.PayrollEntry),
    listAll(client.models.JiraTicket),
    listAll(client.models.Project),
  ]);
  const qualifying = qualifyingLabels(imports, tickets);
  const globalFringeRate = ec.fringeRate;
  const appliedSP = ec.appliedSP;
  const projById = new Map(projects.map((p: any) => [p.id, p]));
  const devIds = new Set(developers.map((d: any) => d.id));
  const entriesByImport = new Map<string, any[]>();
  for (const e of entries) { const arr = entriesByImport.get(e.payrollImportId) ?? []; arr.push(e); entriesByImport.set(e.payrollImportId, arr); }
  const payrollImports = [...imports]
    .map((i) => ({ ...i, entries: entriesByImport.get(i.id) ?? [] }))
    .filter((p) => qualifying.has(p.label))
    .sort((a, b) => new Date(a.payDate).getTime() - new Date(b.payDate).getTime());
  const ticketsByDev = new Map<string, any[]>();
  for (const t of tickets) {
    if (!t.assigneeId || !devIds.has(t.assigneeId) || !t.importPeriod) continue;
    const arr = ticketsByDev.get(t.assigneeId) ?? [];
    arr.push({ ...t, project: t.projectId ? projById.get(t.projectId) ?? null : null });
    ticketsByDev.set(t.assigneeId, arr);
  }

  const allocationMap: Record<string, Record<string, any>> = {};
  const columnTotals: Record<string, number> = {};
  const devTotals: Record<string, number> = {};
  for (const dev of developers) { allocationMap[dev.id] = {}; devTotals[dev.id] = 0; }

  for (const imp of payrollImports) {
    columnTotals[imp.id] = 0;
    const salaryByDev: Record<string, number> = {};
    const sbcByDev: Record<string, number> = {};
    for (const e of imp.entries) {
      salaryByDev[e.developerId] = (salaryByDev[e.developerId] || 0) + e.grossSalary;
      sbcByDev[e.developerId] = (sbcByDev[e.developerId] || 0) + (e.sbcAmount || 0);
    }
    const meetingRate = imp.meetingTimeRate ?? ec.meetingRate;
    for (const dev of developers) {
      const salary = salaryByDev[dev.id] || 0;
      // ?? not || — an explicit 0% developer fringe rate must be honored.
      const fringeRate = dev.fringeBenefitRate ?? globalFringeRate;
      const fringe = salary * fringeRate;
      const sbc = (sbcByDev[dev.id] || 0) > 0 ? sbcByDev[dev.id] : (dev.stockCompAllocation ?? 0);
      const loadedCost = computeLoadedCost(salary, fringeRate, sbc);
      // Distribute NET cost (after the meeting-time deduction) like the engine —
      // allocating the gross made this view's totals untieable to the JEs.
      const totalCost = loadedCost * (1 - meetingRate);
      const devTickets = (ticketsByDev.get(dev.id) ?? []).filter((t) => isTicketActiveInPeriod(asActive(t), imp.label));
      // appliedSP (with fallbacks), not raw storyPoints — zero-point tickets
      // got $0 here and >$0 everywhere else.
      const totalPoints = devTickets.reduce((s, t) => s + appliedSP(t), 0);
      const projMap: Record<string, any> = {};
      for (const t of devTickets) {
        if (!t.projectId || !t.project) continue;
        projMap[t.projectId] ??= { projectId: t.project.id, projectName: t.project.name, points: 0 };
        projMap[t.projectId].points += appliedSP(t);
      }
      const distributions = Object.values(projMap).map((p: any) => ({ ...p, ratio: totalPoints > 0 ? p.points / totalPoints : 0, amount: totalPoints > 0 ? (p.points / totalPoints) * totalCost : 0 }));
      allocationMap[dev.id][imp.id] = { salary, fringe, sbc, totalCost, distributions };
      columnTotals[imp.id] += totalCost;
      devTotals[dev.id] += totalCost;
    }
  }
  const grandTotal = Object.values(devTotals).reduce((s, v) => s + v, 0);
  const years = Array.from(new Set(payrollImports.map((p) => p.year)));
  return {
    developers: developers.map((d: any) => ({ id: d.id, name: d.name, email: d.email, role: d.role })),
    payrollImports: payrollImports.map((p) => ({ id: p.id, label: p.label, payDate: p.payDate, year: p.year })),
    allocationMap, columnTotals, devTotals, grandTotal,
    yearLabel: years.length === 1 ? `Total ${years[0]}` : "Grand Total", globalFringeRate,
  };
}

// ── action: "portfolio" (GET /api/reports/portfolio) ──
export async function portfolio(client: any, startParam: string | null, endParam: string | null): Promise<any> {
  const now = new Date();
  const periodEnd = endParam ? new Date(endParam + "T23:59:59") : now;
  const periodStart = startParam ? new Date(startParam + "T00:00:00") : new Date(now.getFullYear(), 0, 1);
  const toIdx = (y: number, m: number) => y * 12 + (m - 1);
  const endIdx = toIdx(periodEnd.getFullYear(), periodEnd.getMonth() + 1);
  const startIdx = toIdx(periodStart.getFullYear(), periodStart.getMonth() + 1);
  const windowMonths = Math.max(1, endIdx - startIdx + 1);

  const [projects, journals, periods, tickets, ec] = await Promise.all([
    listAll(client.models.Project, { filter: { isCapitalizable: { eq: true } } }),
    listAll(client.models.JournalEntry),
    listAll(client.models.AccountingPeriod),
    listAll(client.models.JiraTicket),
    loadEngineCfg(client),
  ]);
  const periodById = new Map(periods.map((p: any) => [p.id, p]));
  const ticketCountByProject = new Map<string, number>();
  for (const t of tickets) if (t.projectId) ticketCountByProject.set(t.projectId, (ticketCountByProject.get(t.projectId) ?? 0) + 1);
  const jeByProject = new Map<string, any[]>();
  for (const je of journals) {
    if (!je.projectId) continue;
    if (je.entryType !== ENTRY_TYPES.CAPITALIZATION && je.entryType !== ENTRY_TYPES.AMORTIZATION) continue;
    const arr = jeByProject.get(je.projectId) ?? [];
    arr.push(je);
    jeByProject.set(je.projectId, arr);
  }

  const assets = projects.map((p: any) => {
    let postedCapThroughEnd = 0, postedCapInWindow = 0, postedAmortThroughEnd = 0, postedAmortInWindow = 0;
    for (const je of jeByProject.get(p.id) ?? []) {
      const period: any = periodById.get(je.periodId);
      if (!period) continue;
      const idx = toIdx(period.year, period.month);
      if (idx > endIdx) continue;
      if (je.entryType === ENTRY_TYPES.CAPITALIZATION) { postedCapThroughEnd += je.amount; if (idx >= startIdx) postedCapInWindow += je.amount; }
      else if (je.entryType === ENTRY_TYPES.AMORTIZATION) { postedAmortThroughEnd += je.amount; if (idx >= startIdx) postedAmortInWindow += je.amount; }
    }
    const costBasis = (p.startingBalance ?? 0) + postedCapThroughEnd;
    const accumulatedAmortization = (p.startingAmortization ?? 0) + postedAmortThroughEnd;
    const amort = calculateAmortization(p.accumulatedCost ?? 0, p.startingBalance ?? 0, p.startingAmortization ?? 0, p.amortizationMonths ?? ec.defaultAmortLife, p.launchDate ? new Date(p.launchDate) : null, periodEnd);
    return {
      id: p.id, name: p.name, epicKey: p.epicKey, status: p.status, costBasis, accumulatedAmortization,
      netBookValue: Math.max(0, costBasis - accumulatedAmortization), monthlyAmortizationRate: postedAmortInWindow / windowMonths,
      usefulLifeMonths: p.amortizationMonths, monthsElapsed: amort.monthsElapsed,
      monthsRemaining: p.launchDate ? Math.max(0, (p.amortizationMonths ?? ec.defaultAmortLife) - amort.monthsElapsed) : null,
      launchDate: p.launchDate, startDate: p.startDate, mgmtAuthorized: p.mgmtAuthorized, probableToComplete: p.probableToComplete,
      fullyAmortized: costBasis > 0 && accumulatedAmortization >= costBasis, ticketCount: ticketCountByProject.get(p.id) ?? 0, capThisPeriod: postedCapInWindow,
    };
  });
  assets.sort((a: any, b: any) => b.costBasis - a.costBasis);
  const totalCostBasis = assets.reduce((s: number, a: any) => s + a.costBasis, 0);
  return {
    summary: {
      totalAssets: assets.length, totalCostBasis, totalNBV: assets.reduce((s: number, a: any) => s + a.netBookValue, 0),
      totalAccumAmort: assets.reduce((s: number, a: any) => s + a.accumulatedAmortization, 0), monthlyAmortBurn: assets.reduce((s: number, a: any) => s + a.monthlyAmortizationRate, 0),
      averageUsefulLife: assets.length > 0 ? Math.round(assets.reduce((s: number, a: any) => s + (a.usefulLifeMonths ?? 0), 0) / assets.length) : 0,
    },
    assets: assets.map((a: any) => ({ ...a, portfolioShare: totalCostBasis > 0 ? a.costBasis / totalCostBasis : 0 })),
  };
}
