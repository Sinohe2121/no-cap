/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/rd-credit/form6765 — ported from src/app/api/rd-credit/form6765.
 * QRE wage allocation by applied SP × QRE-ticket ratio, plus contract research.
 */
import { client, listAll, isTicketActiveInPeriod, loadEngineConfig, makeAppliedSP } from "./_shared";

/**
 * GET /api/rd-credit/section174?year= — TCJA §174 capitalization schedule.
 *
 * Post-2021, ALL specified research & experimental expenditures must be
 * capitalized and amortized: domestic over 5 years with the half-year
 * convention (10% / 20% / 20% / 20% / 20% / 10% across 6 tax years per
 * vintage). The yearly R&E base here is total engineering labor from posted
 * journal entries — capitalized + expensed + meeting overhead (book
 * amortization is excluded: it's the book schedule, not an expenditure).
 */
const S174_RATES = [0.10, 0.20, 0.20, 0.20, 0.20, 0.10];

export async function section174(query: URLSearchParams): Promise<any> {
  const year = parseInt(query.get("year") || String(new Date().getFullYear()), 10);
  const [journals, periods] = await Promise.all([
    listAll(client.models.JournalEntry),
    listAll(client.models.AccountingPeriod),
  ]);
  const yearByPeriodId = new Map(periods.map((p) => [p.id, p.year]));
  const RE_TYPES = new Set(["CAPITALIZATION", "EXPENSE", "EXPENSE_BUG", "EXPENSE_TASK", "ADJUSTMENT"]);

  const baseByYear = new Map<number, number>();
  for (const je of journals) {
    if (!RE_TYPES.has(je.entryType)) continue;
    const y = yearByPeriodId.get(je.periodId);
    if (y === undefined || y > year) continue;
    baseByYear.set(y, (baseByYear.get(y) ?? 0) + (je.amount ?? 0));
  }

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const vintages = Array.from(baseByYear.entries())
    .filter(([, base]) => base > 0)
    .sort(([a], [b]) => a - b)
    .map(([vintageYear, base]) => {
      const age = year - vintageYear; // 0 = current tax year
      const deductionThisYear = age >= 0 && age < S174_RATES.length ? base * S174_RATES[age] : 0;
      const amortizedThroughYear = S174_RATES.slice(0, Math.min(Math.max(age + 1, 0), S174_RATES.length)).reduce((s, r) => s + r, 0) * base;
      return {
        vintageYear,
        base: round2(base),
        rateThisYear: age >= 0 && age < S174_RATES.length ? S174_RATES[age] : 0,
        deductionThisYear: round2(deductionThisYear),
        amortizedThroughYear: round2(Math.min(amortizedThroughYear, base)),
        remaining: round2(Math.max(0, base - amortizedThroughYear)),
        fullyAmortized: age >= S174_RATES.length - 1,
      };
    });

  const currentBase = round2(baseByYear.get(year) ?? 0);
  const totalDeduction = round2(vintages.reduce((s, v) => s + v.deductionThisYear, 0));
  const totalRemaining = round2(vintages.reduce((s, v) => s + v.remaining, 0));
  return {
    year,
    method: "5-year straight-line, half-year convention (domestic R&E, IRC §174 as amended by TCJA)",
    currentYearBase: currentBase,
    currentYearDeduction: round2(currentBase * S174_RATES[0]),
    // The book-vs-tax wedge finance teams plan around: R&E spent this year
    // minus what §174 lets them deduct this year (across all vintages).
    deferredThisYear: round2(currentBase - totalDeduction),
    totalDeduction,
    totalRemaining,
    vintages,
  };
}

export async function form6765(query: URLSearchParams): Promise<any> {
  const year = parseInt(query.get("year") || String(new Date().getFullYear()), 10);
  const [ec, imports, entries, developers, tickets, projects, contractors] = await Promise.all([
    loadEngineConfig(),
    listAll(client.models.PayrollImport),
    listAll(client.models.PayrollEntry),
    listAll(client.models.Developer),
    listAll(client.models.JiraTicket),
    listAll(client.models.Project),
    listAll(client.models.ContractResearch),
  ]);
  const globalFringeRate = ec.fringeRate;
  // Applied SP (engine fallbacks), not raw storyPoints — the file's own
  // docstring promises "applied SP" and zero-point tickets dropped out of QRE.
  const appliedSP = makeAppliedSP(ec);
  const devById = new Map(developers.map((d) => [d.id, d]));
  const projById = new Map(projects.map((p) => [p.id, p]));
  const entriesByImport = new Map<string, any[]>();
  for (const e of entries) { if (e.grossSalary <= 1) continue; const arr = entriesByImport.get(e.payrollImportId) ?? []; arr.push(e); entriesByImport.set(e.payrollImportId, arr); }
  const yearImports = imports.filter((i) => i.year === year).sort((a, b) => new Date(a.payDate).getTime() - new Date(b.payDate).getTime());
  const allTickets = tickets.map((t) => ({ ...t, project: t.projectId ? projById.get(t.projectId) ?? null : null }));
  const yearContractors = contractors.filter((c) => c.year === year).sort((a, b) => String(a.period).localeCompare(String(b.period)));
  const asActive = (t: any) => ({ importPeriod: t.importPeriod ?? null, resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null });

  const ticketQREMap = new Map<string, boolean>();
  for (const t of allTickets) ticketQREMap.set(t.id, t.isQRE === true ? true : t.isQRE === false ? false : (t.project?.isQRE ?? false));

  const devQRERows: any[] = [];
  const projectQREMap: Record<string, any> = {};
  for (const imp of yearImports) {
    const fringeRate = imp.fringeBenefitRate ?? globalFringeRate;
    const meetingRate = imp.meetingTimeRate ?? ec.meetingRate;
    const periodTickets = allTickets.filter((t) => isTicketActiveInPeriod(asActive(t), imp.label));
    const devTotalSP: Record<string, number> = {};
    const devQRESP: Record<string, number> = {};
    for (const t of periodTickets) {
      if (!t.assigneeId) continue;
      devTotalSP[t.assigneeId] = (devTotalSP[t.assigneeId] || 0) + appliedSP(t);
      if (ticketQREMap.get(t.id)) devQRESP[t.assigneeId] = (devQRESP[t.assigneeId] || 0) + appliedSP(t);
    }
    for (const entry of entriesByImport.get(imp.id) ?? []) {
      const dev = devById.get(entry.developerId);
      if (!dev) continue;
      const netCost = (entry.grossSalary + entry.grossSalary * fringeRate + (entry.sbcAmount ?? 0)) * (1 - meetingRate);
      const totalSP = devTotalSP[dev.id] || 0;
      const qreSP = devQRESP[dev.id] || 0;
      const qrePct = totalSP > 0 ? qreSP / totalSP : 0;
      const qreWages = netCost * qrePct;
      if (qreWages > 0 || totalSP > 0) devQRERows.push({ devId: dev.id, devName: dev.name, role: dev.role, period: imp.label, totalNetCost: netCost, qreWages, qrePct, totalSP, qreSP });

      // project rollup
      if (totalSP === 0) continue;
      const devTickets = periodTickets.filter((t) => t.assigneeId === dev.id && ticketQREMap.get(t.id));
      const byProject: Record<string, number> = {};
      for (const t of devTickets) { const pid = t.projectId || "__unlinked__"; byProject[pid] = (byProject[pid] || 0) + appliedSP(t); }
      for (const [pid, sp] of Object.entries(byProject)) {
        const proj = projById.get(pid);
        projectQREMap[pid] ??= { projectId: pid, projectName: proj?.name || "Unlinked", isQRE: proj?.isQRE ?? false, qreWages: 0 };
        projectQREMap[pid].qreWages += netCost * (sp / totalSP);
      }
    }
  }

  const totalQREWages = devQRERows.reduce((s, r) => s + r.qreWages, 0);
  const totalContractQRE = yearContractors.reduce((s, c) => s + c.amount * c.qrePct, 0);
  const totalQRE = totalQREWages + totalContractQRE;
  const devRollup: Record<string, any> = {};
  for (const r of devQRERows) {
    devRollup[r.devId] ??= { devId: r.devId, devName: r.devName, role: r.role, totalNetCost: 0, qreWages: 0, qrePct: 0 };
    devRollup[r.devId].totalNetCost += r.totalNetCost;
    devRollup[r.devId].qreWages += r.qreWages;
  }
  for (const row of Object.values(devRollup) as any[]) row.qrePct = row.totalNetCost > 0 ? row.qreWages / row.totalNetCost : 0;

  return {
    year, totalQREWages, totalContractQRE, totalQRE, estimatedCredit: totalQRE * 0.14,
    developers: Object.values(devRollup).sort((a: any, b: any) => b.qreWages - a.qreWages),
    byPeriod: devQRERows,
    projects: Object.values(projectQREMap).sort((a: any, b: any) => b.qreWages - a.qreWages),
    contractors: yearContractors,
  };
}
