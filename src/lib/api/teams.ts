/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/teams — ported from src/app/api/teams/route.ts. Groups developers by
 * primary project and computes per-team SP/cost/cap-ratio metrics.
 */
import { client, listAll, jsonField, loadEngineConfig, makeAppliedSP, classifyTicketFull } from "./_shared";

export async function teamView(query: URLSearchParams): Promise<any> {
  const startParam = query.get("start");
  const endParam = query.get("end");

  const [developers, tickets, projects, audits, journals, imports, entries, ec] = await Promise.all([
    listAll(client.models.Developer, { filter: { isActive: { eq: true } } }),
    listAll(client.models.JiraTicket),
    listAll(client.models.Project),
    listAll(client.models.AuditTrail),
    listAll(client.models.JournalEntry),
    listAll(client.models.PayrollImport),
    listAll(client.models.PayrollEntry),
    loadEngineConfig(),
  ]);

  const appliedSP = makeAppliedSP(ec);

  const projById = new Map(projects.map((p) => [p.id, p]));
  // Cost = labor allocated to the ticket (CAPITALIZATION + EXPENSE rows), NOT
  // amortization charges — including those inflated team cost every month.
  const laborJEIds = new Set(journals.filter((j) => j.entryType !== "AMORTIZATION").map((j) => j.id));
  const auditSumByTicket = new Map<string, number>();
  for (const a of audits) {
    if (!laborJEIds.has(a.journalEntryId)) continue;
    auditSumByTicket.set(a.jiraTicketId, (auditSumByTicket.get(a.jiraTicketId) ?? 0) + (a.allocatedAmount ?? 0));
  }

  const ticketsByDev = new Map<string, any[]>();
  for (const t of tickets) {
    if (!t.assigneeId) continue;
    const arr = ticketsByDev.get(t.assigneeId) ?? [];
    arr.push({ ...t, project: t.projectId ? projById.get(t.projectId) ?? null : null, _trailCost: auditSumByTicket.get(t.id) ?? 0 });
    ticketsByDev.set(t.assigneeId, arr);
  }

  // latest payroll import by payDate
  const entriesByImport = new Map<string, any[]>();
  for (const e of entries) {
    const arr = entriesByImport.get(e.payrollImportId) ?? [];
    arr.push(e);
    entriesByImport.set(e.payrollImportId, arr);
  }
  const sortedImports = [...imports].sort((a, b) => new Date(b.payDate).getTime() - new Date(a.payDate).getTime());
  const latest = sortedImports[0];
  const payrollHeadcount = new Set((latest ? entriesByImport.get(latest.id) ?? [] : []).map((e: any) => e.developerId)).size;

  const rangeStart = startParam ? new Date(startParam + "T00:00:00").getTime() : null;
  const rangeEnd = endParam ? new Date(endParam + "T23:59:59").getTime() : null;
  const isInRange = (t: any) => {
    if (!rangeStart || !rangeEnd) return true;
    const ts = new Date((jsonField(t.customFields) as any)?.Created || t.createdAt).getTime();
    if (isNaN(ts)) return true;
    return ts >= rangeStart && ts <= rangeEnd;
  };

  const teamMap: Record<string, any> = {};
  for (const dev of developers) {
    const periodTickets = (ticketsByDev.get(dev.id) ?? []).filter(isInRange);
    if (periodTickets.length === 0) continue;

    const projectSP: Record<string, { name: string; sp: number }> = {};
    for (const t of periodTickets) {
      if (!t.project) continue;
      projectSP[t.project.id] ??= { name: t.project.name, sp: 0 };
      projectSP[t.project.id].sp += t.storyPoints || 0;
    }
    let primary = { id: "unassigned", name: "Unassigned" };
    let maxSP = 0;
    for (const [pid, d] of Object.entries(projectSP)) if (d.sp > maxSP) { maxSP = d.sp; primary = { id: pid, name: d.name }; }

    teamMap[primary.id] ??= {
      projectId: primary.id, projectName: primary.name, members: [], totalSP: 0, totalAppliedSP: 0,
      totalTickets: 0, totalCost: 0, bugSP: 0, capSP: 0, capRatio: 0, bugRatio: 0, avgCycleTimeDays: 0, costPerSP: 0,
    };
    const devJiraSP = periodTickets.reduce((s, t) => s + (t.storyPoints || 0), 0);
    const devAppliedSP = periodTickets.reduce((s, t) => s + appliedSP(t), 0);
    const devBugSP = periodTickets.filter((t) => (t.issueType || "").toUpperCase() === "BUG").reduce((s, t) => s + appliedSP(t), 0);
    // Same classification the books use (rules + status + ASU gates), not a
    // hardcoded STORY check.
    const devCapSP = periodTickets.filter((t) => classifyTicketFull(ec, t, t.project ?? null) === "CAPITALIZE").reduce((s, t) => s + appliedSP(t), 0);
    const devCost = periodTickets.reduce((s, t) => s + (t._trailCost || 0), 0);
    teamMap[primary.id].members.push({
      id: dev.id, name: dev.name, jiraSP: devJiraSP, appliedSP: devAppliedSP, ticketCount: periodTickets.length,
      bugSP: devBugSP, allocatedCost: Math.round(devCost), capSP: devCapSP,
    });
  }

  const teams = Object.values(teamMap).map((team: any) => {
    team.totalSP = team.members.reduce((s: number, m: any) => s + m.jiraSP, 0);
    team.totalAppliedSP = team.members.reduce((s: number, m: any) => s + m.appliedSP, 0);
    team.totalTickets = team.members.reduce((s: number, m: any) => s + m.ticketCount, 0);
    team.totalCost = team.members.reduce((s: number, m: any) => s + m.allocatedCost, 0);
    team.bugSP = team.members.reduce((s: number, m: any) => s + m.bugSP, 0);
    team.capSP = team.members.reduce((s: number, m: any) => s + m.capSP, 0);
    team.capRatio = team.totalAppliedSP > 0 ? Math.round((team.capSP / team.totalAppliedSP) * 100) : 0;
    team.bugRatio = team.totalAppliedSP > 0 ? Math.round((team.bugSP / team.totalAppliedSP) * 100) : 0;
    team.costPerSP = team.totalAppliedSP > 0 ? Math.round(team.totalCost / team.totalAppliedSP) : 0;
    team.members.sort((a: any, b: any) => b.appliedSP - a.appliedSP);
    return team;
  });
  teams.sort((a, b) => b.totalCost - a.totalCost);

  const devsInTeams = new Set(teams.flatMap((t) => t.members.map((m: any) => m.id)));
  const openDevIds = new Set<string>();
  for (const dev of developers) {
    if (devsInTeams.has(dev.id)) continue;
    if ((ticketsByDev.get(dev.id) ?? []).some((t) => isInRange(t) && !t.resolutionDate)) openDevIds.add(dev.id);
  }
  const closedTicketDevs = devsInTeams.size;
  const openTicketDevs = openDevIds.size;
  const summary = {
    totalTeams: teams.length,
    totalDevs: devsInTeams.size + openDevIds.size,
    closedTicketDevs,
    openTicketDevs,
    noTicketDevs: Math.max(0, payrollHeadcount - closedTicketDevs - openTicketDevs),
    totalPayrollDevs: payrollHeadcount,
    totalSP: teams.reduce((s, t) => s + t.totalSP, 0),
    totalCost: Math.round(teams.reduce((s, t) => s + t.totalCost, 0)),
    avgCapRatio: teams.length > 0 ? Math.round(teams.reduce((s, t) => s + t.capRatio, 0) / teams.length) : 0,
    avgBugRatio: teams.length > 0 ? Math.round(teams.reduce((s, t) => s + t.bugRatio, 0) / teams.length) : 0,
  };
  return { teams, summary };
}
