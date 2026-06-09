/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/cost-allocation[...] — ported from src/app/api/cost-allocation/*.
 */
import { client, listAll, configValue, isTicketActiveInPeriod, getQualifyingPeriodLabels, computeLoadedCost } from "./_shared";

export async function ticketMatrix(): Promise<any> {
  const [fringeRaw, bugRaw, otherRaw, imports, entries, developers, tickets, projects, qualifying] = await Promise.all([
    configValue("FRINGE_BENEFIT_RATE"), configValue("BUG_SP_FALLBACK"), configValue("OTHER_SP_FALLBACK"),
    listAll(client.models.PayrollImport), listAll(client.models.PayrollEntry), listAll(client.models.Developer),
    listAll(client.models.JiraTicket), listAll(client.models.Project), getQualifyingPeriodLabels(),
  ]);
  const globalFringeRate = fringeRaw ? parseFloat(fringeRaw) : 0.25;
  const bugSpFallback = parseFloat(bugRaw ?? "1") || 1;
  const otherSpFallback = parseFloat(otherRaw ?? "1") || 1;
  const appliedSP = (t: any) => (t.storyPoints > 0 ? t.storyPoints : t.issueType === "BUG" ? bugSpFallback : otherSpFallback);
  const devById = new Map(developers.map((d) => [d.id, d]));
  const projById = new Map(projects.map((p) => [p.id, p]));
  const entriesByImport = new Map<string, any[]>();
  for (const e of entries) { if (e.grossSalary <= 1) continue; const arr = entriesByImport.get(e.payrollImportId) ?? []; arr.push(e); entriesByImport.set(e.payrollImportId, arr); }
  const payrollImports = [...imports]
    .filter((p) => qualifying.has(p.label))
    .sort((a, b) => new Date(b.payDate).getTime() - new Date(a.payDate).getTime());
  const ticketsJoined = tickets.filter((t) => t.assigneeId).map((t) => ({ ...t, assignee: t.assigneeId ? devById.get(t.assigneeId) ?? null : null, project: t.projectId ? projById.get(t.projectId) ?? null : null }));
  const asActiveLocal = (t: any) => ({ importPeriod: t.importPeriod ?? null, resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null });

  const periods = payrollImports.map((imp) => {
    const meetingRate = imp.meetingTimeRate ?? 0;
    const fringeRate = imp.fringeBenefitRate ?? globalFringeRate;
    const developersRow = (entriesByImport.get(imp.id) ?? []).map((entry) => {
      const dev = devById.get(entry.developerId);
      const salary = entry.grossSalary;
      const fringe = salary * fringeRate;
      const sbc = entry.sbcAmount ?? 0;
      const loadedCost = salary + fringe + sbc;
      return { id: dev?.id ?? entry.developerId, name: dev?.name ?? "Unknown", salary, fringe, sbc, loadedCost, netCost: loadedCost * (1 - meetingRate) };
    }).sort((a, b) => a.name.localeCompare(b.name));
    const devMap = new Map(developersRow.map((d) => [d.id, d]));
    const periodTickets = ticketsJoined.filter((t) => isTicketActiveInPeriod(asActiveLocal(t), imp.label));
    const devTotalAppliedSP: Record<string, number> = {};
    for (const t of periodTickets) if (t.assigneeId && devMap.has(t.assigneeId)) devTotalAppliedSP[t.assigneeId] = (devTotalAppliedSP[t.assigneeId] || 0) + appliedSP(t);
    const tks = periodTickets.map((t) => {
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
    tks.sort((a, b) => a.projectName.localeCompare(b.projectName) || a.ticketId.localeCompare(b.ticketId));
    const devTotals: Record<string, number> = {};
    for (const t of tks) for (const [devId, alloc] of Object.entries(t.allocations)) devTotals[devId] = (devTotals[devId] || 0) + alloc.amount;
    const totalAllocated = Object.values(devTotals).reduce((s, v) => s + v, 0);
    const totalLoadedCost = developersRow.reduce((s, d) => s + d.loadedCost, 0);
    return { label: imp.label, payDate: imp.payDate, developers: developersRow, tickets: tks, devTotals, totalAllocated, totalLoadedCost, unallocated: totalLoadedCost - totalAllocated };
  });
  return { periods, globalFringeRate };
}

async function loadShared() {
  const [fringeRaw, developers, imports, entries, tickets, projects, qualifying] = await Promise.all([
    configValue("FRINGE_BENEFIT_RATE"),
    listAll(client.models.Developer, { filter: { isActive: { eq: true } } }),
    listAll(client.models.PayrollImport),
    listAll(client.models.PayrollEntry),
    listAll(client.models.JiraTicket),
    listAll(client.models.Project),
    getQualifyingPeriodLabels(),
  ]);
  const globalFringeRate = fringeRaw ? parseFloat(fringeRaw) : 0.25;
  const projById = new Map(projects.map((p) => [p.id, p]));
  const devIds = new Set(developers.map((d) => d.id));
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
  return { developers, payrollImports, ticketsByDev, globalFringeRate };
}

const asActive = (t: any) => ({ importPeriod: t.importPeriod ?? null, resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null });

export async function costAllocation(): Promise<any> {
  const { developers, payrollImports, ticketsByDev, globalFringeRate } = await loadShared();
  const allocationMap: Record<string, Record<string, any>> = {};
  const columnTotals: Record<string, number> = {};
  const devTotals: Record<string, number> = {};
  for (const dev of developers) { allocationMap[dev.id] = {}; devTotals[dev.id] = 0; }

  for (const imp of payrollImports) {
    columnTotals[imp.id] = 0;
    const salaryByDev: Record<string, number> = {};
    for (const e of imp.entries) salaryByDev[e.developerId] = e.grossSalary;
    for (const dev of developers) {
      const salary = salaryByDev[dev.id] || 0;
      const fringeRate = dev.fringeBenefitRate || globalFringeRate;
      const fringe = salary * fringeRate;
      const sbc = dev.stockCompAllocation ?? 0;
      const totalCost = computeLoadedCost(salary, fringeRate, sbc);
      const devTickets = (ticketsByDev.get(dev.id) ?? []).filter((t) => isTicketActiveInPeriod(asActive(t), imp.label));
      const totalPoints = devTickets.reduce((s, t) => s + t.storyPoints, 0);
      const projMap: Record<string, any> = {};
      for (const t of devTickets) {
        if (!t.projectId || !t.project) continue;
        projMap[t.projectId] ??= { projectId: t.project.id, projectName: t.project.name, points: 0 };
        projMap[t.projectId].points += t.storyPoints;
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
    developers: developers.map((d) => ({ id: d.id, name: d.name, email: d.email, role: d.role })),
    payrollImports: payrollImports.map((p) => ({ id: p.id, label: p.label, payDate: p.payDate, year: p.year })),
    allocationMap, columnTotals, devTotals, grandTotal,
    yearLabel: years.length === 1 ? `Total ${years[0]}` : "Grand Total", globalFringeRate,
  };
}
