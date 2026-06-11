/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Dashboard aggregation — ported verbatim from the browser adapter
 * (src/lib/api/dashboard.ts), with config/classification helpers swapped for
 * the backend equivalents in period-costs/calc.ts. Any change to the math
 * here must keep parity with the cost engine (calculatePeriodCosts): the
 * dashboard previously drifted from posted entries whenever rules were
 * customized, and that bug class is why everything reads the same config.
 */
import {
  isTicketActiveInPeriod,
  classifyTicketFull,
  parseClassificationRules,
  parseCapitalizableStatuses,
} from "../period-costs/calc";
import { listAll, loadConfigMap } from "../shared/dynamo";

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export async function dashboardAggregate(client: any, startParam: string | null, endParam: string | null): Promise<any> {
  const now = new Date();
  const periodEnd = endParam ? new Date(endParam + "T23:59:59") : now;
  const periodStart = startParam ? new Date(startParam + "T00:00:00") : new Date(now.getFullYear(), 0, 1);

  const [projects, cfg, developers, allImports, allEntries, allTickets, accountingPeriods] = await Promise.all([
    listAll(client.models.Project),
    loadConfigMap(client),
    listAll(client.models.Developer, { filter: { isActive: { eq: true } } }),
    listAll(client.models.PayrollImport),
    listAll(client.models.PayrollEntry),
    listAll(client.models.JiraTicket),
    listAll(client.models.AccountingPeriod),
  ]);

  // Engine-identical configuration (same keys calculatePeriodCosts reads).
  const rules = parseClassificationRules(cfg.get("classification_rules"));
  const capitalizableStatuses = parseCapitalizableStatuses(cfg.get("CAPITALIZABLE_STATUSES"));
  const accountingStandard = cfg.get("ACCOUNTING_STANDARD") || "ASC_350_40";
  const globalFringeRate = cfg.get("FRINGE_BENEFIT_RATE") ? parseFloat(cfg.get("FRINGE_BENEFIT_RATE")!) : 0.25;
  const globalMeetingRate = cfg.get("MEETING_TIME_RATE") ? parseFloat(cfg.get("MEETING_TIME_RATE")!) : 0;
  const bugSpFallback = parseFloat(cfg.get("BUG_SP_FALLBACK") ?? "1") || 1;
  const otherSpFallback = parseFloat(cfg.get("OTHER_SP_FALLBACK") ?? "1") || 1;
  const appliedSP = (t: any) => (t.storyPoints > 0 ? t.storyPoints : (t.issueType || "").toUpperCase() === "BUG" ? bugSpFallback : otherSpFallback);
  const classify = (t: any, project: any) => classifyTicketFull(rules, t, project, capitalizableStatuses, accountingStandard);
  const computeLoadedCost = (salary: number, fringeRate: number, sbc: number) => salary + salary * fringeRate + sbc;

  // Qualifying periods: payroll labels that ALSO have a Jira ticket import.
  const ticketLabels = new Set(allTickets.map((t: any) => t.importPeriod).filter(Boolean));
  const qualifyingPeriods = new Set<string>();
  for (const imp of allImports) if (ticketLabels.has(imp.label)) qualifyingPeriods.add(imp.label);

  // Attach entries to imports + sort by payDate asc
  const entriesByImport = new Map<string, any[]>();
  for (const e of allEntries) {
    const arr = entriesByImport.get(e.payrollImportId) ?? [];
    arr.push(e);
    entriesByImport.set(e.payrollImportId, arr);
  }
  const importsSorted = [...allImports]
    .map((imp) => ({ ...imp, entries: entriesByImport.get(imp.id) ?? [] }))
    .sort((a, b) => new Date(a.payDate).getTime() - new Date(b.payDate).getTime());
  const payrollImports = importsSorted.filter((p) => qualifyingPeriods.has(p.label));

  const asActive = (t: any) => ({
    importPeriod: t.importPeriod ?? null,
    resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null,
  });

  const selectedPeriodLabels = new Set<string>();
  for (const imp of payrollImports) {
    const pd = new Date(imp.payDate);
    const monthStart = new Date(pd.getFullYear(), pd.getMonth(), 1);
    const monthEnd = new Date(pd.getFullYear(), pd.getMonth() + 1, 0, 23, 59, 59);
    if (monthEnd >= periodStart && monthStart <= periodEnd) selectedPeriodLabels.add(imp.label);
  }

  const ticketsByDev = new Map<string, any[]>();
  const periodAssigneeIds = new Set<string>();
  for (const t of allTickets) {
    if (!t.assigneeId) continue;
    const arr = ticketsByDev.get(t.assigneeId);
    if (arr) arr.push(t);
    else ticketsByDev.set(t.assigneeId, [t]);
    for (const label of selectedPeriodLabels) {
      if (isTicketActiveInPeriod(asActive(t), label)) {
        periodAssigneeIds.add(t.assigneeId);
        break;
      }
    }
  }

  const allAmortByMonth: Record<string, number> = {};
  let ytdAmortization = 0;
  const startYear = periodStart.getFullYear();
  const startMonth = periodStart.getMonth() + 1;
  const endYear = periodEnd.getFullYear();
  const endMonth = periodEnd.getMonth() + 1;
  for (const ap of accountingPeriods) {
    const key = `${ap.year}-${String(ap.month).padStart(2, "0")}`;
    allAmortByMonth[key] = (allAmortByMonth[key] || 0) + (ap.totalAmortization ?? 0);
    const inRange =
      (ap.year > startYear || (ap.year === startYear && ap.month >= startMonth)) &&
      (ap.year < endYear || (ap.year === endYear && ap.month <= endMonth));
    if (inRange) ytdAmortization += ap.totalAmortization ?? 0;
  }

  const projectItdCost: Record<string, number> = {};
  const monthlyData: Record<string, { capex: number; opex: number }> = {};
  let totalCapexYtd = 0;
  let totalOpexYtd = 0;
  let totalBugCostYtd = 0;

  const projectMap: Record<string, any> = {};
  for (const p of projects) {
    projectMap[p.id] = p;
    projectItdCost[p.id] = 0;
  }

  for (const imp of payrollImports) {
    const pd = new Date(imp.payDate);
    const monthStart = new Date(pd.getFullYear(), pd.getMonth(), 1);
    const monthEnd = new Date(pd.getFullYear(), pd.getMonth() + 1, 0, 23, 59, 59);
    const monthKey = `${pd.getFullYear()}-${String(pd.getMonth() + 1).padStart(2, "0")}`;
    const isInPeriod = monthEnd >= periodStart && monthStart <= periodEnd;
    if (!monthlyData[monthKey]) monthlyData[monthKey] = { capex: 0, opex: 0 };

    // Sum (not overwrite) per developer, mirroring the engine; SBC prefers the
    // imported per-entry amounts and falls back to the developer allocation.
    const salaryByDev: Record<string, number> = {};
    const sbcByDev: Record<string, number> = {};
    for (const entry of imp.entries) {
      salaryByDev[entry.developerId] = (salaryByDev[entry.developerId] || 0) + entry.grossSalary;
      sbcByDev[entry.developerId] = (sbcByDev[entry.developerId] || 0) + (entry.sbcAmount || 0);
    }

    for (const dev of developers) {
      // Engine parity: payroll first, monthlySalary fallback, ?? (not ||) so an
      // explicit 0% developer fringe rate is honored.
      const salary = salaryByDev[dev.id] ?? dev.monthlySalary ?? 0;
      const fringeRate = dev.fringeBenefitRate ?? globalFringeRate;
      const sbc = (sbcByDev[dev.id] || 0) > 0 ? sbcByDev[dev.id] : (dev.stockCompAllocation ?? 0);
      const grossCost = computeLoadedCost(salary, fringeRate, sbc);
      const totalCost = grossCost * (1 - globalMeetingRate);
      if (totalCost <= 0) continue;

      const devTickets = (ticketsByDev.get(dev.id) || []).filter((t) => isTicketActiveInPeriod(asActive(t), imp.label));
      const totalPoints = devTickets.reduce((s, t) => s + appliedSP(t), 0);
      if (totalPoints <= 0) {
        // The engine expenses a zero-ticket developer's full net cost as
        // Unallocated Labor — skipping them understated totalExpensed.
        monthlyData[monthKey].opex += totalCost;
        if (isInPeriod) totalOpexYtd += totalCost;
        continue;
      }

      const projPoints: Record<string, { points: number; bugPoints: number; isCapex: boolean }> = {};
      let unallocatedPoints = 0;
      let unallocatedBugPoints = 0;
      for (const t of devTickets) {
        const isBug = (t.issueType || "").toUpperCase() === "BUG";
        if (!t.projectId || !projectMap[t.projectId]) {
          // Engine parity: project-less tickets are expensed as Unallocated
          // Labor — dropping them made that share of cost vanish entirely.
          unallocatedPoints += appliedSP(t);
          if (isBug) unallocatedBugPoints += appliedSP(t);
          continue;
        }
        const isCapex = classify(t, projectMap[t.projectId]) === "CAPITALIZE";
        const key = `${t.projectId}::${isCapex ? "cap" : "exp"}`;
        if (!projPoints[key]) projPoints[key] = { points: 0, bugPoints: 0, isCapex };
        projPoints[key].points += appliedSP(t);
        if (!isCapex && isBug) projPoints[key].bugPoints += appliedSP(t);
      }

      for (const [compositeKey, info] of Object.entries(projPoints)) {
        const projId = compositeKey.split("::")[0];
        const amount = (info.points / totalPoints) * totalCost;
        const bugAmount = (info.bugPoints / totalPoints) * totalCost;
        if (info.isCapex) {
          projectItdCost[projId] = (projectItdCost[projId] || 0) + amount;
          monthlyData[monthKey].capex += amount;
        } else {
          monthlyData[monthKey].opex += amount;
        }
        if (isInPeriod && info.isCapex) totalCapexYtd += amount;
        else if (isInPeriod && !info.isCapex) {
          totalOpexYtd += amount;
          totalBugCostYtd += bugAmount;
        }
      }
      if (unallocatedPoints > 0) {
        const amount = (unallocatedPoints / totalPoints) * totalCost;
        monthlyData[monthKey].opex += amount;
        if (isInPeriod) {
          totalOpexYtd += amount;
          totalBugCostYtd += (unallocatedBugPoints / totalPoints) * totalCost;
        }
      }
    }
  }

  const projectsWithCosts = projects.map((p: any) => {
    const derivedCost = projectItdCost[p.id] || 0;
    return { ...p, derivedCost, totalCostForProject: derivedCost + (p.startingBalance ?? 0) };
  });

  const parentBonus: Record<string, number> = {};
  for (const p of projectsWithCosts) {
    if (p.parentProjectId) parentBonus[p.parentProjectId] = (parentBonus[p.parentProjectId] || 0) + p.totalCostForProject;
  }
  for (const p of projectsWithCosts) if (parentBonus[p.id]) p.totalCostForProject += parentBonus[p.id];

  let legacyCapitalized = 0;
  let legacyAmortization = 0;
  for (const p of projects) {
    legacyCapitalized += p.startingBalance ?? 0;
    legacyAmortization += p.startingAmortization ?? 0;
  }

  const latestImport = payrollImports.length > 0 ? payrollImports[payrollImports.length - 1] : null;
  const payrollDevIds = new Set<string>((latestImport?.entries ?? []).map((e: any) => e.developerId));
  const activeDeveloperCount = payrollDevIds.size;
  const assignedDeveloperCount = Array.from(payrollDevIds).filter((id) => periodAssigneeIds.has(id)).length;

  const topProjects = projectsWithCosts
    .filter((p: any) => p.isCapitalizable && p.totalCostForProject > 0 && !p.parentProjectId)
    .sort((a: any, b: any) => b.totalCostForProject - a.totalCostForProject);

  // capitalizable ticket counts per project (allocatedAmount > 0)
  const capCountByProject = new Map<string, number>();
  for (const t of allTickets) {
    if ((t.allocatedAmount ?? 0) > 0 && t.projectId)
      capCountByProject.set(t.projectId, (capCountByProject.get(t.projectId) || 0) + 1);
  }
  const alerts: { id: string; name: string; message: string; severity: string }[] = [];
  for (const p of projects) {
    if (p.isCapitalizable && p.status === "LIVE") {
      if ((capCountByProject.get(p.id) || 0) === 0 && (p.startingBalance ?? 0) <= 0) {
        alerts.push({
          id: p.id,
          name: p.name,
          severity: "warning",
          message: `${p.name} is capitalizable and Live but has no capitalized tickets. Ensure journal entries have been generated for the relevant periods.`,
        });
      }
    }
  }

  const sortedMonths = Object.keys(monthlyData).sort();
  const chartMonths = sortedMonths.slice(-12);
  const chartData = chartMonths.map((key) => {
    const [yearStr, monthStr] = key.split("-");
    const d = monthlyData[key];
    return {
      label: `${MONTH_ABBR[parseInt(monthStr) - 1]} ${yearStr.slice(2)}`,
      capex: Math.round(d.capex * 100) / 100,
      opex: Math.round(d.opex * 100) / 100,
      amortization: 0,
    };
  });

  let runCap = 0;
  let runAmort = 0;
  for (const proj of projects) {
    runCap += proj.startingBalance ?? 0;
    runAmort += proj.startingAmortization ?? 0;
  }
  for (const key of sortedMonths.slice(0, -12)) runCap += monthlyData[key].capex;
  // Pre-window amortization must roll into the baseline too — adding only
  // pre-window capex overstated netAsset for any history beyond 12 months.
  const firstChartMonth = chartMonths[0];
  if (firstChartMonth) {
    for (const [key, amt] of Object.entries(allAmortByMonth)) {
      if (key < firstChartMonth) runAmort += amt;
    }
  }
  const assetChartData = chartMonths.map((key) => {
    const [yearStr, monthStr] = key.split("-");
    const d = monthlyData[key];
    runCap += d.capex;
    runAmort += allAmortByMonth[key] || 0;
    return {
      label: `${MONTH_ABBR[parseInt(monthStr) - 1]} ${yearStr.slice(2)}`,
      capitalized: Math.round(runCap * 100) / 100,
      amortized: -Math.round(runAmort * 100) / 100,
      netAsset: Math.round((runCap - runAmort) * 100) / 100,
    };
  });

  return {
    summary: {
      totalAssetValue: totalCapexYtd + legacyCapitalized,
      totalExpensed: totalOpexYtd,
      totalBugCost: totalBugCostYtd,
      ytdAmortization: ytdAmortization + legacyAmortization,
      activeDeveloperCount,
      assignedDeveloperCount,
      totalProjects: projects.length,
      periodPayrollNet: totalCapexYtd + totalOpexYtd,
    },
    topProjects: topProjects.map((p: any) => ({ id: p.id, name: p.name, cost: p.totalCostForProject, status: p.status })),
    chartData,
    assetChartData,
    alerts,
    periodLabel: {
      start: periodStart.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }),
      end: periodEnd.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }),
    },
  };
}
