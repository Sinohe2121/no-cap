/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/reports/* — ported from src/app/api/reports/*. Aggregations reproduced
 * over the Amplify Data client. (flux-analysis is AI → separate Lambda.)
 */
import { client, listAll, calculateAmortization, getQualifyingPeriodLabels, periodLabelsThrough, jsonField, loadEngineConfig, classifyTicketFull, parsePeriodLabel } from "./_shared";
import { ENTRY_TYPES } from "@/lib/constants";

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ── /api/reports/:slug (asset-value | ytd-amortization) ──
export async function slugReport(slug: string): Promise<any> {
  const [projects, ec] = await Promise.all([
    listAll(client.models.Project, { filter: { isCapitalizable: { eq: true } } }),
    loadEngineConfig(),
  ]);
  const now = new Date();
  const amortOf = (p: any) =>
    calculateAmortization(p.accumulatedCost ?? 0, p.startingBalance ?? 0, p.startingAmortization ?? 0, p.amortizationMonths ?? ec.defaultAmortLife, p.launchDate ? new Date(p.launchDate) : null, now);

  if (slug === "asset-value") {
    const rows = [...projects]
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .map((p) => {
        const amort = amortOf(p);
        return { id: p.id, name: p.name, status: p.status, totalCost: (p.accumulatedCost ?? 0) + (p.startingBalance ?? 0), accumulatedAmortization: amort.totalAmortization, netBookValue: amort.netBookValue, launchDate: p.launchDate };
      });
    return { title: "Total Asset Value", subtitle: "Net book value breakdown by project", rows, total: rows.reduce((s, r) => s + r.netBookValue, 0) };
  }
  if (slug === "ytd-amortization") {
    const currentYear = now.getFullYear();
    const rows = projects
      .filter((p) => p.launchDate)
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .map((p) => {
        const amort = amortOf(p);
        let ytdAmount = 0;
        const launchYear = new Date(p.launchDate).getFullYear();
        if (launchYear === currentYear) ytdAmount = amort.totalAmortization - (p.startingAmortization ?? 0);
        else if (launchYear < currentYear) ytdAmount = amort.monthlyAmortization * Math.min(now.getMonth() + 1, amort.monthsElapsed);
        return { id: p.id, name: p.name, status: p.status, totalCost: (p.accumulatedCost ?? 0) + (p.startingBalance ?? 0), monthlyAmortization: amort.monthlyAmortization, ytdAmount: Math.max(0, ytdAmount), launchDate: p.launchDate };
      });
    return { title: "YTD Amortization", subtitle: "Year-to-date amortization expense by project", rows, total: rows.reduce((s, r) => s + r.ytdAmount, 0) };
  }
  throw Object.assign(new Error("Unknown report"), { status: 404 });
}

// ── /api/reports/portfolio ──
export async function portfolio(query: URLSearchParams): Promise<any> {
  const startParam = query.get("start");
  const endParam = query.get("end");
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
    loadEngineConfig(),
  ]);
  const periodById = new Map(periods.map((p) => [p.id, p]));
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

  const assets = projects.map((p) => {
    let postedCapThroughEnd = 0, postedCapInWindow = 0, postedAmortThroughEnd = 0, postedAmortInWindow = 0;
    for (const je of jeByProject.get(p.id) ?? []) {
      const period = periodById.get(je.periodId);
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
  assets.sort((a, b) => b.costBasis - a.costBasis);
  const totalCostBasis = assets.reduce((s, a) => s + a.costBasis, 0);
  return {
    summary: {
      totalAssets: assets.length, totalCostBasis, totalNBV: assets.reduce((s, a) => s + a.netBookValue, 0),
      totalAccumAmort: assets.reduce((s, a) => s + a.accumulatedAmortization, 0), monthlyAmortBurn: assets.reduce((s, a) => s + a.monthlyAmortizationRate, 0),
      averageUsefulLife: assets.length > 0 ? Math.round(assets.reduce((s, a) => s + (a.usefulLifeMonths ?? 0), 0) / assets.length) : 0,
    },
    assets: assets.map((a) => ({ ...a, portfolioShare: totalCostBasis > 0 ? a.costBasis / totalCostBasis : 0 })),
  };
}

// ── /api/reports/forecast ──
export async function forecast(): Promise<any> {
  const today = new Date();
  const [periods, journals, projects] = await Promise.all([
    listAll(client.models.AccountingPeriod),
    listAll(client.models.JournalEntry),
    listAll(client.models.Project),
  ]);
  const projById = new Map(projects.map((p) => [p.id, p]));
  const recent = [...periods].sort((a, b) => b.year - a.year || b.month - a.month).slice(0, 6);
  const recentIds = new Set(recent.map((p) => p.id));
  const jeByPeriod = new Map<string, any[]>();
  for (const je of journals) {
    if (!recentIds.has(je.periodId)) continue;
    const arr = jeByPeriod.get(je.periodId) ?? [];
    arr.push(je);
    jeByPeriod.set(je.periodId, arr);
  }

  const projectTotals: Record<string, { name: string; capTotal: number; expTotal: number; periodCount: number }> = {};
  for (const period of recent) {
    const entries = jeByPeriod.get(period.id) ?? [];
    for (const e of entries) {
      if (!e.projectId || !projById.get(e.projectId)) continue;
      projectTotals[e.projectId] ??= { name: projById.get(e.projectId)!.name, capTotal: 0, expTotal: 0, periodCount: 0 };
      if (e.entryType === "CAPITALIZATION") projectTotals[e.projectId].capTotal += e.amount;
      else if (["EXPENSE", "EXPENSE_BUG", "EXPENSE_TASK"].includes(e.entryType)) projectTotals[e.projectId].expTotal += e.amount;
    }
    const seen = new Set(entries.filter((e) => e.projectId).map((e) => e.projectId));
    for (const pid of seen) if (projectTotals[pid as string]) projectTotals[pid as string].periodCount += 1;
  }

  const forecastMonths: any[] = [];
  for (let i = 1; i <= 6; i++) {
    const d = new Date(today.getFullYear(), today.getMonth() + i, 1);
    const projectsBreakdown = Object.entries(projectTotals).map(([projectId, data]) => {
      const n = Math.max(data.periodCount, 1);
      return { projectId, name: data.name, cap: data.capTotal / n, expense: data.expTotal / n };
    });
    const totalCap = projectsBreakdown.reduce((s, p) => s + p.cap, 0);
    const totalExpense = projectsBreakdown.reduce((s, p) => s + p.expense, 0);
    forecastMonths.push({ month: d.getMonth() + 1, year: d.getFullYear(), label: `${MONTH_ABBR[d.getMonth()]} ${d.getFullYear()}`, projects: projectsBreakdown, totalCap, totalExpense, totalRD: totalCap + totalExpense });
  }
  const actuals = [...recent].reverse().map((period) => {
    const entries = jeByPeriod.get(period.id) ?? [];
    const cap = entries.filter((e) => e.entryType === "CAPITALIZATION").reduce((s, e) => s + e.amount, 0);
    const expense = entries.filter((e) => ["EXPENSE", "EXPENSE_BUG", "EXPENSE_TASK"].includes(e.entryType)).reduce((s, e) => s + e.amount, 0);
    return { month: period.month, year: period.year, label: `${MONTH_ABBR[period.month - 1]} ${period.year}`, totalCap: cap, totalExpense: expense, totalRD: cap + expense, isActual: true };
  });
  const totalForecastCap = forecastMonths.reduce((s, m) => s + m.totalCap, 0);
  const totalForecastRD = forecastMonths.reduce((s, m) => s + m.totalRD, 0);
  return {
    summary: { forecastPeriods: 6, totalForecastCap, totalForecastRD, avgCapRate: totalForecastRD > 0 ? totalForecastCap / totalForecastRD : 0, basedOnPeriods: recent.length },
    actuals, forecast: forecastMonths,
  };
}

// ── /api/reports/amort-forecast ──
// 12-month forward amortization runoff from BOOKED assets: resolved tickets'
// remaining straight-line schedules + legacy startingBalance layers, plus open
// WIP (booked-but-unresolved allocations, assumed to start amortizing next
// month) as its own series. Also returns the monthly cap-rate trend from
// posted period rollups.
export async function amortForecast(): Promise<any> {
  const [tickets, projects, periods, ec] = await Promise.all([
    listAll(client.models.JiraTicket),
    listAll(client.models.Project),
    listAll(client.models.AccountingPeriod),
    loadEngineConfig(),
  ]);
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const months: { y: number; m: number }[] = [];
  for (let i = 0; i < 12; i++) {
    const d = new Date(start.getFullYear(), start.getMonth() + i, 1);
    months.push({ y: d.getFullYear(), m: d.getMonth() + 1 });
  }
  const mkey = (y: number, m: number) => y * 12 + (m - 1);
  const monthKeys = months.map((mm) => mkey(mm.y, mm.m));
  const buckets = months.map(() => ({ booked: 0, legacy: 0, wip: 0 }));
  let startNbv = 0;

  for (const t of tickets) {
    const alloc = t.allocatedAmount || 0;
    if (alloc <= 0) continue;
    const life = t.amortizationMonths ?? ec.defaultAmortLife;
    if (life <= 0) continue;
    const monthly = alloc / life;
    if (t.resolutionDate) {
      const rd = new Date(t.resolutionDate);
      const startK = mkey(rd.getFullYear(), rd.getMonth() + 1) + 1; // month after resolution
      const elapsedBefore = Math.min(Math.max(0, monthKeys[0] - startK), life);
      startNbv += alloc - monthly * elapsedBefore;
      for (let i = 0; i < months.length; i++) {
        const idx = monthKeys[i] - startK;
        if (idx >= 0 && idx < life) buckets[i].booked += monthly;
      }
    } else {
      // Open WIP: booked but unresolved — model resolution this month, so
      // amortization begins next month.
      startNbv += alloc;
      const startK = monthKeys[0] + 1;
      for (let i = 0; i < months.length; i++) {
        const idx = monthKeys[i] - startK;
        if (idx >= 0 && idx < life) buckets[i].wip += monthly;
      }
    }
  }

  for (const p of projects) {
    const remaining0 = Math.max(0, (p.startingBalance ?? 0) - (p.startingAmortization ?? 0));
    if (remaining0 <= 0 || !p.launchDate) continue;
    const life = p.amortizationMonths ?? ec.defaultAmortLife;
    if (life <= 0) continue;
    const monthly = remaining0 / life;
    const ld = new Date(p.launchDate);
    const startK = mkey(ld.getFullYear(), ld.getMonth() + 1) + 1;
    const elapsedBefore = Math.min(Math.max(0, monthKeys[0] - startK), life);
    startNbv += remaining0 - monthly * elapsedBefore;
    for (let i = 0; i < months.length; i++) {
      const idx = monthKeys[i] - startK;
      if (idx >= 0 && idx < life) buckets[i].legacy += monthly;
    }
  }

  let runningNbv = startNbv;
  const runoff = months.map((mm, i) => {
    const total = buckets[i].booked + buckets[i].legacy + buckets[i].wip;
    runningNbv = Math.max(0, runningNbv - total);
    return {
      label: `${MONTH_ABBR[mm.m - 1]} ${String(mm.y).slice(2)}`,
      booked: round2(buckets[i].booked),
      legacy: round2(buckets[i].legacy),
      wip: round2(buckets[i].wip),
      total: round2(total),
      nbv: round2(runningNbv),
    };
  });

  const trend = [...periods]
    .filter((p) => (p.totalCapitalized ?? 0) + (p.totalExpensed ?? 0) > 0)
    .sort((a, b) => a.year - b.year || a.month - b.month)
    .map((p) => ({
      label: `${MONTH_ABBR[p.month - 1]} ${String(p.year).slice(2)}`,
      capitalized: round2(p.totalCapitalized ?? 0),
      expensed: round2(p.totalExpensed ?? 0),
      capRate: (p.totalCapitalized ?? 0) / ((p.totalCapitalized ?? 0) + (p.totalExpensed ?? 0)),
    }));

  return { startNbv: round2(startNbv), runoff, trend };
}

// ── /api/reports/amortization-schedule ──
export async function amortizationSchedule(query: URLSearchParams): Promise<any> {
  const projectId = query.get("projectId");
  const [allProjects, allOverrides, allTickets, ec] = await Promise.all([
    listAll(client.models.Project, { filter: { isCapitalizable: { eq: true } } }),
    listAll(client.models.AmortizationOverride),
    listAll(client.models.JiraTicket),
    loadEngineConfig(),
  ]);
  const projects = allProjects
    .filter((p) => ["DEV", "LIVE"].includes(p.status) && (!projectId || p.id === projectId))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const overridesByProject = new Map<string, any[]>();
  for (const o of allOverrides) { const arr = overridesByProject.get(o.projectId) ?? []; arr.push(o); overridesByProject.set(o.projectId, arr); }
  const ticketsByProject = new Map<string, any[]>();
  for (const t of allTickets) if (t.projectId && t.allocatedAmount > 0 && t.resolutionDate) { const arr = ticketsByProject.get(t.projectId) ?? []; arr.push(t); ticketsByProject.set(t.projectId, arr); }

  const now = new Date();
  const schedules = projects.flatMap((project) => {
    const amortMonthsProj = project.amortizationMonths ?? ec.defaultAmortLife;
    const tickets = (ticketsByProject.get(project.id) ?? []).filter((t) => t.amortizationMonths > 0 && t.resolutionDate);
    const monthCharges = new Map<string, number>();
    let costBasis = 0, monthlySteadyRate = 0, maxAmortMonths = 0;
    let earliestStart: Date | null = null, latestEnd: Date | null = null;
    for (const t of tickets) {
      const res = new Date(t.resolutionDate);
      const start = new Date(res.getFullYear(), res.getMonth() + 1, 1);
      const monthly = t.allocatedAmount / t.amortizationMonths;
      costBasis += t.allocatedAmount;
      monthlySteadyRate += monthly;
      if (t.amortizationMonths > maxAmortMonths) maxAmortMonths = t.amortizationMonths;
      if (!earliestStart || start < earliestStart) earliestStart = start;
      for (let i = 0; i < t.amortizationMonths; i++) {
        const d = new Date(start.getFullYear(), start.getMonth() + i, 1);
        monthCharges.set(`${d.getFullYear()}-${d.getMonth() + 1}`, (monthCharges.get(`${d.getFullYear()}-${d.getMonth() + 1}`) || 0) + monthly);
        if (!latestEnd || d > latestEnd) latestEnd = d;
      }
    }
    const legacyRemaining = Math.max(0, (project.startingBalance ?? 0) - (project.startingAmortization ?? 0));
    if (tickets.length === 0 && legacyRemaining > 0 && project.launchDate && amortMonthsProj > 0) {
      const launch = new Date(project.launchDate);
      const start = new Date(launch.getFullYear(), launch.getMonth() + 1, 1);
      const monthly = legacyRemaining / amortMonthsProj;
      costBasis = project.startingBalance ?? 0;
      monthlySteadyRate = monthly;
      maxAmortMonths = amortMonthsProj;
      if (!earliestStart || start < earliestStart) earliestStart = start;
      for (let i = 0; i < amortMonthsProj; i++) {
        const d = new Date(start.getFullYear(), start.getMonth() + i, 1);
        monthCharges.set(`${d.getFullYear()}-${d.getMonth() + 1}`, (monthCharges.get(`${d.getFullYear()}-${d.getMonth() + 1}`) || 0) + monthly);
        if (!latestEnd || d > latestEnd) latestEnd = d;
      }
    }
    const overrides = overridesByProject.get(project.id) ?? [];
    for (const ov of overrides) monthCharges.set(`${ov.year}-${ov.month}`, ov.charge);
    if (!earliestStart || !latestEnd) return [];
    const rows: any[] = [];
    let accumulated = project.startingAmortization || 0;
    const cursor = new Date(earliestStart);
    while (cursor <= latestEnd) {
      const m = cursor.getMonth() + 1, y = cursor.getFullYear();
      const charge = monthCharges.get(`${y}-${m}`) || 0;
      accumulated += charge;
      rows.push({ month: m, year: y, label: `${MONTH_ABBR[cursor.getMonth()]} ${y}`, amortizationExpense: charge, accumulatedAmortization: accumulated, netBookValue: Math.max(0, costBasis - accumulated), isProjected: cursor > now });
      cursor.setMonth(cursor.getMonth() + 1);
    }
    return [{ projectId: project.id, projectName: project.name, epicKey: project.epicKey, status: project.status, ticketCount: tickets.length, costBasis, usefulLifeMonths: maxAmortMonths, launchDate: project.launchDate, monthlyRate: monthlySteadyRate, hasOverrides: overrides.length > 0, rows }];
  });
  return { schedules };
}

// ── /api/reports/budget-vs-actuals (GET + PATCH) ──
export async function budgetVsActuals(): Promise<any> {
  const today = new Date();
  const year = today.getFullYear();
  const monthsElapsed = today.getMonth() + 1;
  const [projects, journals, periods] = await Promise.all([
    listAll(client.models.Project),
    listAll(client.models.JournalEntry, { filter: { entryType: { eq: "CAPITALIZATION" } } }),
    listAll(client.models.AccountingPeriod),
  ]);
  const periodById = new Map(periods.map((p) => [p.id, p]));
  const capByProject = new Map<string, any[]>();
  for (const je of journals) {
    const period = periodById.get(je.periodId);
    if (!je.projectId || !period || period.year !== year) continue;
    const arr = capByProject.get(je.projectId) ?? [];
    arr.push({ amount: je.amount, period });
    capByProject.set(je.projectId, arr);
  }
  const rows = [...projects]
    .sort((a, b) => (b.accumulatedCost ?? 0) - (a.accumulatedCost ?? 0))
    .map((project) => {
      const entries = capByProject.get(project.id) ?? [];
      const ytdActual = entries.reduce((s, e) => s + e.amount, 0);
      const budgetPerMonth = project.budgetTarget ?? null;
      const ytdBudget = budgetPerMonth !== null ? budgetPerMonth * monthsElapsed : null;
      let variance: number | null = null, variancePct: number | null = null;
      let status: string = "NO_BUDGET";
      if (ytdBudget !== null) {
        variance = ytdActual - ytdBudget;
        variancePct = ytdBudget > 0 ? variance / ytdBudget : 0;
        status = variancePct < -0.1 ? "UNDER" : variancePct <= 0.1 ? "ON_TRACK" : "OVER";
      }
      return {
        projectId: project.id, projectName: project.name, epicKey: project.epicKey, projectStatus: project.status,
        budgetPerMonth, ytdBudget, ytdActual, variance, variancePct, budgetStatus: status, monthsElapsed,
        monthlyBreakdown: entries.map((e) => ({ month: e.period.month, year: e.period.year, actual: e.amount, budget: budgetPerMonth })),
      };
    });
  const totalYtdActual = rows.reduce((s, r) => s + r.ytdActual, 0);
  const rowsWithBudget = rows.filter((r) => r.ytdBudget !== null);
  const totalYtdBudget = rowsWithBudget.reduce((s, r) => s + (r.ytdBudget ?? 0), 0);
  return {
    summary: {
      year, monthsElapsed, totalYtdActual,
      totalYtdBudget: rowsWithBudget.length > 0 ? totalYtdBudget : null,
      totalVariance: rowsWithBudget.length > 0 ? totalYtdActual - totalYtdBudget : null,
      projectsOverBudget: rows.filter((r) => r.budgetStatus === "OVER").length,
      projectsUnderBudget: rows.filter((r) => r.budgetStatus === "UNDER").length,
      projectsWithNoBudget: rows.filter((r) => r.budgetStatus === "NO_BUDGET").length,
    },
    rows,
  };
}

export async function patchBudgetTarget(body: any): Promise<any> {
  const updated = (await client.models.Project.update({ id: body.projectId, budgetTarget: body.budgetTarget })).data;
  return { id: updated?.id, budgetTarget: updated?.budgetTarget };
}

// ── /api/reports/period-comparison (Flux Analysis data) ──
export async function periodComparison(query: URLSearchParams): Promise<any> {
  const aStart = query.get("periodAStart"), aEnd = query.get("periodAEnd");
  const bStart = query.get("periodBStart"), bEnd = query.get("periodBEnd");
  if (!aStart || !aEnd || !bStart || !bEnd) throw new Error("All 4 period params required");

  const [allTickets, projects, developers, audits, periods, journals, imports, entries, overrides, ec] = await Promise.all([
    listAll(client.models.JiraTicket),
    listAll(client.models.Project),
    listAll(client.models.Developer),
    listAll(client.models.AuditTrail),
    listAll(client.models.AccountingPeriod),
    listAll(client.models.JournalEntry),
    listAll(client.models.PayrollImport),
    listAll(client.models.PayrollEntry),
    listAll(client.models.AmortizationOverride),
    loadEngineConfig(),
  ]);
  const qualifying = await getQualifyingPeriodLabels(imports, allTickets);
  const projById = new Map(projects.map((p) => [p.id, p]));
  const devById = new Map(developers.map((d) => [d.id, d]));
  // Labor cost only (cap + expense allocations) — amortization audit rows are
  // history charges, not allocated cost, and inflated every per-ticket figure.
  const laborJEIds = new Set(journals.filter((j) => j.entryType !== "AMORTIZATION").map((j) => j.id));
  const auditSumByTicket = new Map<string, number>();
  for (const a of audits) {
    if (!laborJEIds.has(a.journalEntryId)) continue;
    auditSumByTicket.set(a.jiraTicketId, (auditSumByTicket.get(a.jiraTicketId) ?? 0) + (a.allocatedAmount ?? 0));
  }
  const entriesByImport = new Map<string, any[]>();
  for (const e of entries) { const arr = entriesByImport.get(e.payrollImportId) ?? []; arr.push(e); entriesByImport.set(e.payrollImportId, arr); }
  const jeByPeriod = new Map<string, any[]>();
  for (const je of journals) { const arr = jeByPeriod.get(je.periodId) ?? []; arr.push(je); jeByPeriod.set(je.periodId, arr); }

  const computePeriod = (startStr: string, endStr: string) => {
    const start = new Date(startStr + "T00:00:00");
    const end = new Date(endStr + "T23:59:59");
    const year = start.getFullYear(), month = start.getMonth() + 1;
    const importPeriodLabels: string[] = [];
    const cursor = new Date(year, month - 1, 1);
    const endMonth = new Date(endStr + "T00:00:00");
    while (cursor <= endMonth) {
      const label = cursor.toLocaleDateString("en-US", { month: "long", year: "numeric" });
      if (qualifying.has(label)) importPeriodLabels.push(label);
      cursor.setMonth(cursor.getMonth() + 1);
    }
    const labelsThroughEnd = new Set(periodLabelsThrough(endMonth.getFullYear(), endMonth.getMonth() + 1));
    const tickets = allTickets.filter((t) => t.importPeriod && labelsThroughEnd.has(t.importPeriod) && (!t.resolutionDate || new Date(t.resolutionDate) >= start))
      .map((t) => ({ ...t, project: t.projectId ? projById.get(t.projectId) ?? null : null, assignee: t.assigneeId ? devById.get(t.assigneeId) ?? null : null, _cost: auditSumByTicket.get(t.id) ?? 0 }));

    const totalTickets = tickets.length;
    const totalSP = tickets.reduce((s, t) => s + (t.storyPoints || 0), 0);
    const bugT = tickets.filter((t) => ["Bug", "BUG"].includes(t.issueType));
    const taskT = tickets.filter((t) => ["Task", "TASK"].includes(t.issueType));
    const storyT = tickets.filter((t) => ["Story", "STORY"].includes(t.issueType));
    const bugSP = bugT.reduce((s, t) => s + (t.storyPoints || 0), 0);
    const featureSP = storyT.reduce((s, t) => s + (t.storyPoints || 0), 0);
    const bugCost = bugT.reduce((s, t) => s + t._cost, 0);
    const taskCost = taskT.reduce((s, t) => s + t._cost, 0);
    // Engine classification (rules + status + ASU gates) — not a bare
    // isCapitalizable flag, which counted bugs on capitalizable projects.
    const capSP = tickets.filter((t) => classifyTicketFull(ec, t, t.project ?? null) === "CAPITALIZE").reduce((s, t) => s + (t.storyPoints || 0), 0);
    const capRatio = totalSP > 0 ? Math.round((capSP / totalSP) * 100) : 0;
    const bugRatio = totalSP > 0 ? Math.round((bugSP / totalSP) * 100) : 0;
    const cycleTimes = tickets.filter((t) => t.resolutionDate).map((t) => (new Date(t.resolutionDate!).getTime() - new Date((jsonField(t.customFields) as any)?.Created ?? t.createdAt).getTime()) / 86400000).filter((d) => d >= 0);
    const avgCycleTime = cycleTimes.length ? Math.round((cycleTimes.reduce((a, b) => a + b, 0) / cycleTimes.length) * 10) / 10 : 0;

    const projectMap: Record<string, any> = {};
    for (const t of tickets) {
      if (!t.project?.isCapitalizable) continue;
      const pid = t.project.id;
      projectMap[pid] ??= { name: t.project.name, status: t.project.status, capSP: 0, totalCost: 0 };
      projectMap[pid].capSP += t.storyPoints || 0;
      projectMap[pid].totalCost += t._cost;
    }
    const projectBreakdown = Object.values(projectMap).sort((a: any, b: any) => b.totalCost - a.totalCost);

    // parsePeriodLabel, not new Date("January 2026 1") — that string is
    // engine-dependent and returns Invalid Date on Safari/Firefox, silently
    // zeroing the JE totals in the comparison.
    const myPairs = importPeriodLabels
      .map((label) => parsePeriodLabel(label))
      .filter((p): p is { year: number; month: number } => !!p)
      .map((p) => `${p.month}-${p.year}`);
    const myPeriodIds = periods.filter((ap) => myPairs.includes(`${ap.month}-${ap.year}`)).map((ap) => ap.id);
    let totalCapitalized = 0, totalExpensed = 0, totalAmortized = 0;
    for (const pid of myPeriodIds) for (const je of jeByPeriod.get(pid) ?? []) {
      if (je.entryType === "CAPITALIZATION") totalCapitalized += je.amount;
      else if (["EXPENSE", "EXPENSE_BUG", "EXPENSE_TASK"].includes(je.entryType)) totalExpensed += je.amount;
      else if (je.entryType === "AMORTIZATION") totalAmortized += je.amount;
    }

    let totalPayroll = 0, headcount = 0, payrollLabel: string | null = null;
    const periodImports = imports.filter((pi) => { const d = new Date(pi.payDate); return d >= start && d <= end; });
    for (const pi of periodImports) {
      const piEntries = entriesByImport.get(pi.id) ?? [];
      const gross = piEntries.reduce((s, e) => s + e.grossSalary, 0);
      totalPayroll += gross * (1 + (pi.fringeBenefitRate ?? ec.fringeRate));
      headcount = Math.max(headcount, piEntries.length);
    }
    payrollLabel = periodImports[0]?.label ?? null;

    const devTicketCounts: Record<string, { name: string; count: number }> = {};
    for (const t of tickets) { if (!t.assigneeId) continue; devTicketCounts[t.assigneeId] ??= { name: t.assignee?.name ?? "Unknown", count: 0 }; devTicketCounts[t.assigneeId].count++; }
    const topDevs = Object.values(devTicketCounts).sort((a, b) => b.count - a.count).slice(0, 10);

    const amortByProject = overrides.filter((a) => a.year === year && a.month === month).map((a) => ({ projectName: projById.get(a.projectId)?.name ?? "Unknown", charge: a.charge }));
    const totalAllocated = tickets.reduce((s, t) => s + t._cost, 0);

    return {
      totalTickets, totalSP, featureSP, bugSP, bugCost, taskCost, capRatio, bugRatio, avgCycleTime,
      activeDevs: new Set(tickets.filter((t) => t.assigneeId).map((t) => t.assigneeId)).size,
      headcount, totalPayroll: Math.round(totalPayroll), payrollLabel,
      totalCapitalized: Math.round(totalCapitalized), totalExpensed: Math.round(totalExpensed), totalAmortized: Math.round(totalAmortized),
      costPerTicket: totalTickets > 0 ? Math.round(totalAllocated / totalTickets) : 0,
      costPerSP: totalSP > 0 ? Math.round(totalAllocated / totalSP) : 0,
      totalAllocated: Math.round(totalAllocated), projectBreakdown, topDevs, amortByProject,
    };
  };

  return { periodA: computePeriod(aStart, aEnd), periodB: computePeriod(bStart, bEnd) };
}
