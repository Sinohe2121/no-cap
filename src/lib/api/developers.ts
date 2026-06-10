/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/developers[/:id] — ported from src/app/api/developers/*. Aggregation
 * (loaded cost from payroll, applied-SP point totals, cap ratio) reproduced
 * client-side. All authenticated users are treated as ADMIN (per the auth
 * shim), so compensation fields are always included.
 */
import { client, listAll, loadEngineConfig } from "./_shared";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function loadJoined() {
  const [developers, tickets, projects, entries, imports] = await Promise.all([
    listAll(client.models.Developer),
    listAll(client.models.JiraTicket),
    listAll(client.models.Project),
    listAll(client.models.PayrollEntry),
    listAll(client.models.PayrollImport),
  ]);
  const projectById = new Map<string, any>(projects.map((p) => [p.id, p]));
  const importById = new Map<string, any>(imports.map((i) => [i.id, i]));
  const ticketsByDev = new Map<string, any[]>();
  for (const t of tickets) {
    if (!t.assigneeId) continue;
    const arr = ticketsByDev.get(t.assigneeId) ?? [];
    arr.push({ ...t, project: t.projectId ? projectById.get(t.projectId) ?? null : null });
    ticketsByDev.set(t.assigneeId, arr);
  }
  const entriesByDev = new Map<string, any[]>();
  for (const e of entries) {
    const arr = entriesByDev.get(e.developerId) ?? [];
    arr.push({ ...e, payrollImport: importById.get(e.payrollImportId) ?? null });
    entriesByDev.set(e.developerId, arr);
  }
  return { developers, ticketsByDev, entriesByDev };
}

export async function listDevelopers(query: URLSearchParams): Promise<any> {
  const startParam = query.get("start");
  const endParam = query.get("end");
  let start: Date | null = null;
  let end: Date | null = null;
  if (startParam && endParam) {
    if (!ISO_DATE_RE.test(startParam) || !ISO_DATE_RE.test(endParam)) {
      throw new Error("start and end must be ISO dates (YYYY-MM-DD)");
    }
    start = new Date(startParam + "T00:00:00");
    end = new Date(endParam + "T23:59:59");
    if (start > end) throw new Error("start must be before end");
  }

  const [{ developers, ticketsByDev, entriesByDev }, ec] = await Promise.all([loadJoined(), loadEngineConfig()]);
  const globalFringeRate = ec.fringeRate;
  const sorted = [...developers].sort((a, b) => String(a.name).localeCompare(String(b.name)));

  return sorted.map((dev) => {
    const allDevTickets = ticketsByDev.get(dev.id) ?? [];
    const devTickets =
      start && end
        ? allDevTickets.filter((t) => t.resolutionDate && new Date(t.resolutionDate) >= start! && new Date(t.resolutionDate) <= end!)
        : allDevTickets;

    const allEntries = entriesByDev.get(dev.id) ?? [];
    const relevant = allEntries.filter((pe) => {
      if (!start || !end || !pe.payrollImport) return !start;
      const pd = new Date(pe.payrollImport.payDate);
      return pd >= start && pd <= end;
    });
    const effective =
      relevant.length > 0
        ? relevant
        : [...allEntries]
            .sort((a, b) => new Date(b.payrollImport?.payDate ?? 0).getTime() - new Date(a.payrollImport?.payDate ?? 0).getTime())
            .slice(0, 1);

    const totalSalary = effective.reduce((s, pe) => s + pe.grossSalary, 0);
    const totalFringe = effective.reduce((s, pe) => s + pe.grossSalary * (pe.payrollImport?.fringeBenefitRate ?? globalFringeRate), 0);
    const totalSbc = effective.reduce((s, pe) => s + (pe.sbcAmount || 0), 0);
    const totalLoadedCost = totalSalary + totalFringe + totalSbc;
    const periodCount = relevant.length > 0 ? new Set(relevant.map((pe) => pe.payrollImportId)).size : 1;
    const avgMonthlySalary = periodCount > 0 ? totalSalary / periodCount : 0;

    const totalPoints = devTickets.reduce((s, t) => s + t.storyPoints, 0);
    const capPoints = devTickets
      .filter((t) => t.project && t.issueType === "STORY" && t.project.isCapitalizable)
      .reduce((s, t) => s + t.storyPoints, 0);
    const capRatio = totalPoints > 0 ? capPoints / totalPoints : 0;

    return {
      id: dev.id,
      name: dev.name,
      email: dev.email,
      jiraUserId: dev.jiraUserId,
      role: dev.role,
      isActive: dev.isActive,
      totalPoints,
      capPoints,
      expPoints: totalPoints - capPoints,
      capRatio,
      ticketCount: devTickets.length,
      monthlySalary: avgMonthlySalary,
      fringeBenefitRate: dev.fringeBenefitRate,
      stockCompAllocation: totalSbc,
      loadedCost: totalLoadedCost,
      periodCost: totalLoadedCost,
    };
  });
}

export async function getDeveloper(id: string): Promise<any> {
  const [dev, tickets, projects, entries, imports, ec] = await Promise.all([
    client.models.Developer.get({ id }).then((r: any) => r.data),
    listAll(client.models.JiraTicket, { filter: { assigneeId: { eq: id } } }),
    listAll(client.models.Project),
    listAll(client.models.PayrollEntry, { filter: { developerId: { eq: id } } }),
    listAll(client.models.PayrollImport),
    loadEngineConfig(),
  ]);
  if (!dev) throw Object.assign(new Error("Developer not found"), { status: 404 });

  const projectById = new Map<string, any>(projects.map((p) => [p.id, p]));
  const importById = new Map<string, any>(imports.map((i) => [i.id, i]));
  const globalFringeRate = ec.fringeRate;
  const appliedSP = (t: any) => (t.storyPoints > 0 ? t.storyPoints : (t.issueType || "").toUpperCase() === "BUG" ? ec.bugSpFallback : ec.otherSpFallback);

  const devTickets = tickets
    .map((t) => ({ ...t, project: t.projectId ? projectById.get(t.projectId) ?? null : null }))
    .sort((a, b) => new Date(b.resolutionDate ?? 0).getTime() - new Date(a.resolutionDate ?? 0).getTime());

  const totalSalary = entries.reduce((s, pe) => s + pe.grossSalary, 0);
  const totalFringe = entries.reduce((s, pe) => s + pe.grossSalary * (importById.get(pe.payrollImportId)?.fringeBenefitRate ?? globalFringeRate), 0);
  const totalSbc = entries.reduce((s, pe) => s + (pe.sbcAmount || 0), 0);
  const loadedCost = totalSalary + totalFringe + totalSbc;

  const totalPoints = devTickets.reduce((s, t) => s + appliedSP(t), 0);
  const storyPoints = devTickets.filter((t) => t.issueType === "STORY").reduce((s, t) => s + appliedSP(t), 0);
  const bugPoints = devTickets.filter((t) => t.issueType === "BUG").reduce((s, t) => s + appliedSP(t), 0);
  const taskPoints = devTickets.filter((t) => !["STORY", "BUG"].includes(t.issueType)).reduce((s, t) => s + appliedSP(t), 0);
  const capPoints = devTickets
    .filter((t) => t.project && t.issueType === "STORY" && t.project.isCapitalizable)
    .reduce((s, t) => s + appliedSP(t), 0);

  return {
    id: dev.id,
    name: dev.name,
    email: dev.email,
    jiraUserId: dev.jiraUserId,
    role: dev.role,
    monthlySalary: dev.monthlySalary,
    fringeBenefitRate: dev.fringeBenefitRate,
    stockCompAllocation: dev.stockCompAllocation,
    isActive: dev.isActive,
    tickets: devTickets.map((t) => ({ ...t, appliedSP: appliedSP(t) })),
    loadedCost,
    totalSalary,
    totalFringe,
    totalSbc,
    totalPoints,
    storyPoints,
    bugPoints,
    taskPoints,
    capPoints,
    capRatio: totalPoints > 0 ? capPoints / totalPoints : 0,
  };
}
