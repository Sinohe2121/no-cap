/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/engineering-health — ported from src/app/api/engineering-health/route.ts.
 */
import { client, listAll, configValue, computeLoadedCost } from "./_shared";
import { ISSUE_TYPES } from "@/lib/constants";

export async function engineeringHealth(query: URLSearchParams): Promise<any> {
  const startParam = query.get("start");
  const endParam = query.get("end");
  const now = new Date();
  const periodEnd = endParam ? new Date(endParam + "T23:59:59") : now;
  const periodStart = startParam ? new Date(startParam + "T00:00:00") : new Date(now.getFullYear(), 0, 1);

  const [fringeRaw, meetingRaw, bugRaw, otherRaw, allTickets, developers, allImports, allEntries, projects] = await Promise.all([
    configValue("FRINGE_BENEFIT_RATE"), configValue("MEETING_TIME_RATE"), configValue("BUG_SP_FALLBACK"), configValue("OTHER_SP_FALLBACK"),
    listAll(client.models.JiraTicket),
    listAll(client.models.Developer, { filter: { isActive: { eq: true } } }),
    listAll(client.models.PayrollImport),
    listAll(client.models.PayrollEntry),
    listAll(client.models.Project),
  ]);

  const globalFringeRate = fringeRaw ? parseFloat(fringeRaw) : 0.25;
  const globalMeetingRate = meetingRaw ? parseFloat(meetingRaw) : 0;
  const bugSpFallback = parseFloat(bugRaw ?? "1") || 1;
  const otherSpFallback = parseFloat(otherRaw ?? "1") || 1;
  const appliedSP = (t: any) => (t.storyPoints > 0 ? t.storyPoints : t.issueType?.toUpperCase() === "BUG" ? bugSpFallback : otherSpFallback);

  const projById = new Map(projects.map((p) => [p.id, p]));
  const devById = new Map(developers.map((d) => [d.id, d]));
  const tickets = allTickets
    .filter((t) => t.assigneeId)
    .map((t) => ({ ...t, assignee: t.assigneeId ? devById.get(t.assigneeId) ?? null : null, project: t.projectId ? projById.get(t.projectId) ?? null : null }));

  const entriesByImport = new Map<string, any[]>();
  for (const e of allEntries) {
    const arr = entriesByImport.get(e.payrollImportId) ?? [];
    arr.push(e);
    entriesByImport.set(e.payrollImportId, arr);
  }
  const periodImports = allImports.filter((i) => { const d = new Date(i.payDate); return d >= periodStart && d <= periodEnd; });
  const sortedImports = [...allImports].sort((a, b) => new Date(b.payDate).getTime() - new Date(a.payDate).getTime());
  const latest = sortedImports[0];
  const activeDevelopers = latest ? new Set((entriesByImport.get(latest.id) ?? []).map((e: any) => e.developerId)).size : 0;

  const devPeriodCost: Record<string, number> = {};
  for (const imp of periodImports) {
    for (const entry of entriesByImport.get(imp.id) ?? []) {
      const dev = devById.get(entry.developerId);
      if (!dev) continue;
      const net = computeLoadedCost(entry.grossSalary, dev.fringeBenefitRate || globalFringeRate, dev.stockCompAllocation ?? 0) * (1 - globalMeetingRate);
      devPeriodCost[entry.developerId] = (devPeriodCost[entry.developerId] || 0) + net;
    }
  }

  const twelveMonthsAgo = new Date(periodEnd);
  twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 11);
  twelveMonthsAgo.setDate(1);
  const monthlyDistribution: any[] = [];
  for (let i = 0; i < 12; i++) {
    const m = new Date(twelveMonthsAgo);
    m.setMonth(m.getMonth() + i);
    const monthStart = new Date(m.getFullYear(), m.getMonth(), 1);
    const monthEnd = new Date(m.getFullYear(), m.getMonth() + 1, 0, 23, 59, 59);
    const monthTickets = tickets.filter((t) => { const d = t.resolutionDate ? new Date(t.resolutionDate) : new Date(t.createdAt); return d >= monthStart && d <= monthEnd; });
    const features = monthTickets.filter((t) => t.issueType === ISSUE_TYPES.STORY).reduce((s, t) => s + t.storyPoints, 0);
    const bugs = monthTickets.filter((t) => t.issueType === ISSUE_TYPES.BUG).reduce((s, t) => s + t.storyPoints, 0);
    const tasks = monthTickets.filter((t) => t.issueType === ISSUE_TYPES.TASK || t.issueType === ISSUE_TYPES.SUBTASK).reduce((s, t) => s + t.storyPoints, 0);
    monthlyDistribution.push({ month: m.toLocaleString("en-US", { month: "short", year: "2-digit" }), features, bugs, tasks, total: features + bugs + tasks });
  }

  const cycleTimes = tickets.filter((t) => t.resolutionDate).map((t) => Math.max(1, Math.round((new Date(t.resolutionDate!).getTime() - new Date(t.createdAt).getTime()) / 86400000)));
  const cycleTimeBuckets = [
    { label: "1-3 days", min: 1, max: 3, count: 0 }, { label: "4-7 days", min: 4, max: 7, count: 0 },
    { label: "1-2 weeks", min: 8, max: 14, count: 0 }, { label: "2-4 weeks", min: 15, max: 28, count: 0 },
    { label: "1-2 months", min: 29, max: 60, count: 0 }, { label: "2+ months", min: 61, max: 9999, count: 0 },
  ];
  for (const ct of cycleTimes) { const b = cycleTimeBuckets.find((x) => ct >= x.min && ct <= x.max); if (b) b.count++; }
  const avgCycleTime = cycleTimes.length > 0 ? cycleTimes.reduce((a, b) => a + b, 0) / cycleTimes.length : 0;
  const medianCycleTime = cycleTimes.length > 0 ? [...cycleTimes].sort((a, b) => a - b)[Math.floor(cycleTimes.length / 2)] : 0;

  const heatmap = developers.slice(0, 15).map((dev) => {
    const devTickets = tickets.filter((t) => t.assigneeId === dev.id);
    const totalPoints = devTickets.reduce((s, t) => s + appliedSP(t), 0);
    const bugPoints = devTickets.filter((t) => t.issueType === ISSUE_TYPES.BUG).reduce((s, t) => s + appliedSP(t), 0);
    const capPoints = devTickets.filter((t) => t.issueType === ISSUE_TYPES.STORY && t.project?.isCapitalizable).reduce((s, t) => s + appliedSP(t), 0);
    const projectBreakdown: Record<string, number> = {};
    for (const t of devTickets) if (t.projectId) projectBreakdown[t.projectId] = (projectBreakdown[t.projectId] || 0) + appliedSP(t);
    const projectEntries = Object.entries(projectBreakdown)
      .map(([pid, pts]) => ({ projectId: pid, projectName: projById.get(pid)?.name || "Unknown", points: pts, pct: totalPoints > 0 ? Math.round((pts / totalPoints) * 100) : 0 }))
      .sort((a, b) => b.points - a.points);
    return { developer: { id: dev.id, name: dev.name }, projects: projectEntries, bugPoints, totalPoints, capRatio: totalPoints > 0 ? Math.round((capPoints / totalPoints) * 100) : 0 };
  });

  const topExpensiveTickets = tickets
    .filter((t) => t.allocatedAmount && t.allocatedAmount > 0)
    .map((t) => ({ ticketId: t.ticketId, summary: t.summary, issueType: t.issueType, storyPoints: t.storyPoints, developer: t.assignee?.name || "Unknown", project: t.project?.name || "Unlinked", estimatedCost: Math.round(t.allocatedAmount || 0), isCapitalizable: t.project?.isCapitalizable || false }))
    .sort((a, b) => b.estimatedCost - a.estimatedCost)
    .slice(0, 10);

  const periodTickets = tickets.filter((t) => { const d = t.resolutionDate ? new Date(t.resolutionDate) : new Date(t.createdAt); return d >= periodStart && d <= periodEnd; });
  const totalSP = periodTickets.reduce((s, t) => s + t.storyPoints, 0);
  const bugSP = periodTickets.filter((t) => t.issueType === ISSUE_TYPES.BUG).reduce((s, t) => s + appliedSP(t), 0);
  const featureSP = periodTickets.filter((t) => t.issueType === ISSUE_TYPES.STORY).reduce((s, t) => s + appliedSP(t), 0);
  const totalAllocatedCost = periodTickets.reduce((s, t) => s + (t.allocatedAmount || 0), 0);
  const capAllocatedCost = periodTickets.filter((t) => t.issueType === ISSUE_TYPES.STORY && t.project?.isCapitalizable).reduce((s, t) => s + (t.allocatedAmount || 0), 0);
  const bugAllocatedCost = periodTickets.filter((t) => t.issueType === ISSUE_TYPES.BUG).reduce((s, t) => s + (t.allocatedAmount || 0), 0);

  return {
    summary: {
      totalTickets: periodTickets.length, totalStoryPoints: totalSP, bugStoryPoints: bugSP, featureStoryPoints: featureSP,
      capRatio: totalAllocatedCost > 0 ? Math.round((capAllocatedCost / totalAllocatedCost) * 100) : 0,
      bugRatio: totalAllocatedCost > 0 ? Math.round((bugAllocatedCost / totalAllocatedCost) * 100) : 0,
      avgCycleTimeDays: Math.round(avgCycleTime * 10) / 10, medianCycleTimeDays: medianCycleTime,
      totalBugCost: bugAllocatedCost, totalDevSpend: Object.values(devPeriodCost).reduce((a, b) => a + b, 0), activeDevelopers,
    },
    monthlyDistribution, cycleTimeBuckets, heatmap, topExpensiveTickets,
    projects: Array.from(new Set(tickets.filter((t) => t.projectId).map((t) => t.projectId!))).map((pid) => ({ id: pid, name: projById.get(pid)?.name || "Unknown" })),
  };
}
