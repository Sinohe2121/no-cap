/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/projects/:id[...] — detail, tickets, amortization (GET/PUT), audit-trail.
 * Ported from src/app/api/projects/[id]/*.
 */
import { client, listAll, configValue } from "./_shared";

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export async function getProject(id: string): Promise<any> {
  const project = (await client.models.Project.get({ id })).data;
  if (!project) throw Object.assign(new Error("Project not found"), { status: 404 });
  const [tickets, developers, journals, periods] = await Promise.all([
    listAll(client.models.JiraTicket, { filter: { projectId: { eq: id } } }),
    listAll(client.models.Developer),
    listAll(client.models.JournalEntry, { filter: { projectId: { eq: id } } }),
    listAll(client.models.AccountingPeriod),
  ]);
  const devById = new Map(developers.map((d) => [d.id, d]));
  const periodById = new Map(periods.map((p) => [p.id, p]));

  const ticketsOut = [...tickets]
    .sort((a, b) => new Date(b.resolutionDate ?? 0).getTime() - new Date(a.resolutionDate ?? 0).getTime())
    .map((t) => {
      const a = t.assigneeId ? devById.get(t.assigneeId) : null;
      return { ...t, assignee: a ? { id: a.id, name: a.name, role: a.role } : null };
    });

  const byDev = new Map<string, any>();
  for (const t of ticketsOut) {
    if (!t.assignee) continue;
    const acc = byDev.get(t.assignee.id) ?? { id: t.assignee.id, name: t.assignee.name, role: t.assignee.role, ticketCount: 0, totalPoints: 0, storyPoints: 0 };
    acc.ticketCount += 1;
    acc.totalPoints += t.storyPoints;
    if (t.issueType === "STORY") acc.storyPoints += t.storyPoints;
    byDev.set(t.assignee.id, acc);
  }

  const journalEntries = [...journals]
    .sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime())
    .slice(0, 20)
    .map((e) => {
      const p = periodById.get(e.periodId);
      return { id: e.id, entryType: e.entryType, debitAccount: e.debitAccount, creditAccount: e.creditAccount, amount: e.amount, description: e.description, period: p ? { month: p.month, year: p.year } : null };
    });

  return { ...project, tickets: ticketsOut, journalEntries, developers: Array.from(byDev.values()) };
}

export async function getProjectTickets(id: string): Promise<any> {
  const project = (await client.models.Project.get({ id })).data;
  if (!project) throw Object.assign(new Error("Project not found"), { status: 404 });
  const [tickets, developers, allProjects, bugRaw, otherRaw] = await Promise.all([
    listAll(client.models.JiraTicket, { filter: { projectId: { eq: id } } }),
    listAll(client.models.Developer),
    listAll(client.models.Project),
    configValue("BUG_SP_FALLBACK"),
    configValue("OTHER_SP_FALLBACK"),
  ]);
  const devById = new Map(developers.map((d) => [d.id, d]));
  const bugSpFallback = parseFloat(bugRaw ?? "1") || 1;
  const otherSpFallback = parseFloat(otherRaw ?? "1") || 1;
  const getAppliedSP = (t: any) => (t.storyPoints > 0 ? t.storyPoints : t.issueType === "BUG" ? bugSpFallback : otherSpFallback);

  const mapped = [...tickets]
    .sort((a, b) => new Date(b.resolutionDate ?? 0).getTime() - new Date(a.resolutionDate ?? 0).getTime() || new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime())
    .map((t) => {
      const a = t.assigneeId ? devById.get(t.assigneeId) : null;
      return { ...t, assignee: a ? { id: a.id, name: a.name, email: a.email, role: a.role } : null, appliedSP: getAppliedSP(t) };
    });

  const legacyChildren = allProjects
    .filter((p) => p.parentProjectId === id)
    .map((p) => ({ id: p.id, name: p.name, epicKey: p.epicKey, startingBalance: p.startingBalance, startingAmortization: p.startingAmortization, amortizationMonths: p.amortizationMonths, launchDate: p.launchDate, status: p.status }));

  return {
    project: { id: project.id, name: project.name, epicKey: project.epicKey, status: project.status },
    tickets: mapped,
    legacyChildren,
    summary: {
      totalTickets: tickets.length,
      totalStoryPoints: tickets.reduce((s, t) => s + t.storyPoints, 0),
      totalAppliedSP: mapped.reduce((s, t) => s + t.appliedSP, 0),
      stories: tickets.filter((t) => t.issueType === "STORY").length,
      bugs: tickets.filter((t) => t.issueType === "BUG").length,
      tasks: tickets.filter((t) => t.issueType === "TASK").length,
    },
  };
}

export async function getProjectAmortization(id: string): Promise<any> {
  const project = (await client.models.Project.get({ id })).data;
  if (!project) throw Object.assign(new Error("Project not found"), { status: 404 });
  const [overrides, allTickets] = await Promise.all([
    listAll(client.models.AmortizationOverride, { filter: { projectId: { eq: id } } }),
    listAll(client.models.JiraTicket, { filter: { projectId: { eq: id } } }),
  ]);
  // Amplify types default()'d numeric fields as nullable — coalesce up front.
  const amortizationMonths = project.amortizationMonths ?? 36;
  const accumulatedCost = project.accumulatedCost ?? 0;
  const startingBalance = project.startingBalance ?? 0;
  const launchDate = project.launchDate ?? null;
  const amortizableTickets = allTickets.filter((t) => t.allocatedAmount > 0 && t.resolutionDate && t.amortizationMonths > 0);
  const hasProjectLevelAmort = !!launchDate && amortizationMonths > 0 && accumulatedCost + startingBalance > 0;
  if (amortizableTickets.length === 0 && !hasProjectLevelAmort) return { rows: [], costBasis: 0, defaultMonthly: 0, hasOverrides: false };

  const monthCharges = new Map<string, number>();
  // Basis = the same gross the page header shows (booked capitalization +
  // legacy opening balance) so the two NBVs on the page agree. Charges below
  // come only from resolved tickets + the legacy layer — unresolved booked
  // cost sits in the basis without amortizing yet, exactly like the books.
  let totalCostBasis = accumulatedCost;
  let earliestStart: Date | null = null;
  let latestEnd: Date | null = null;
  for (const t of amortizableTickets) {
    const months = t.amortizationMonths;
    const resDate = new Date(t.resolutionDate);
    const amortStart = new Date(resDate.getFullYear(), resDate.getMonth() + 1, 1);
    const monthlyCharge = t.allocatedAmount / months;
    if (!earliestStart || amortStart < earliestStart) earliestStart = amortStart;
    for (let i = 0; i < months; i++) {
      const d = new Date(amortStart.getFullYear(), amortStart.getMonth() + i, 1);
      monthCharges.set(`${d.getFullYear()}-${d.getMonth() + 1}`, (monthCharges.get(`${d.getFullYear()}-${d.getMonth() + 1}`) || 0) + monthlyCharge);
      if (!latestEnd || d > latestEnd) latestEnd = d;
    }
  }
  // The legacy startingBalance layer amortizes as its own schedule alongside
  // the ticket-level charges (mirrors the close engine). It used to be added
  // only when the project had NO tickets, so mixed projects showed a cost
  // basis here that disagreed with the header NBV on the same page.
  const legacyRemaining = Math.max(0, startingBalance - (project.startingAmortization || 0));
  if (launchDate && amortizationMonths > 0 && legacyRemaining > 0) {
    totalCostBasis += startingBalance;
    const launch = new Date(launchDate);
    const amortStart = new Date(launch.getFullYear(), launch.getMonth() + 1, 1);
    const monthlyCharge = legacyRemaining / amortizationMonths;
    if (!earliestStart || amortStart < earliestStart) earliestStart = amortStart;
    for (let i = 0; i < amortizationMonths; i++) {
      const d = new Date(amortStart.getFullYear(), amortStart.getMonth() + i, 1);
      monthCharges.set(`${d.getFullYear()}-${d.getMonth() + 1}`, (monthCharges.get(`${d.getFullYear()}-${d.getMonth() + 1}`) || 0) + monthlyCharge);
      if (!latestEnd || d > latestEnd) latestEnd = d;
    }
  }
  if (!earliestStart || !latestEnd) return { rows: [], costBasis: 0, defaultMonthly: 0, hasOverrides: false };

  const overrideMap = new Map<string, number>();
  for (const ov of overrides) overrideMap.set(`${ov.year}-${ov.month}`, ov.charge);

  const now = new Date();
  const rows: any[] = [];
  const startingAmort = project.startingAmortization || 0;
  let accumulated = startingAmort;
  const cursor = new Date(earliestStart);
  while (cursor <= latestEnd) {
    const m = cursor.getMonth() + 1;
    const y = cursor.getFullYear();
    const key = `${y}-${m}`;
    const isOverridden = overrideMap.has(key);
    const charge = isOverridden ? overrideMap.get(key)! : monthCharges.get(key) || 0;
    const opening = Math.max(0, totalCostBasis - accumulated);
    accumulated += charge;
    const nbv = Math.max(0, totalCostBasis - accumulated);
    rows.push({
      month: m, year: y, label: `${MONTH_ABBR[cursor.getMonth()]} ${y}`,
      charge: Math.round(charge * 100) / 100, isOverridden,
      opening: Math.round(opening * 100) / 100, accumulated: Math.round(accumulated * 100) / 100,
      nbv: Math.round(nbv * 100) / 100, isFuture: cursor > now,
    });
    cursor.setMonth(cursor.getMonth() + 1);
  }
  const maxAmortMonths = amortizableTickets.length > 0 ? Math.max(...amortizableTickets.map((t) => t.amortizationMonths)) : amortizationMonths;
  const defaultMonthly = maxAmortMonths > 0 ? Math.max(0, totalCostBasis - startingAmort) / maxAmortMonths : 0;
  return { rows, costBasis: Math.round(totalCostBasis * 100) / 100, defaultMonthly: Math.round(defaultMonthly * 100) / 100, hasOverrides: overrides.length > 0 };
}

export async function putProjectAmortization(id: string, body: any): Promise<any> {
  const existing = await listAll(client.models.AmortizationOverride, { filter: { projectId: { eq: id } } });
  if (body?.reset) {
    for (const ov of existing) await client.models.AmortizationOverride.delete({ id: ov.id });
    return { success: true, reset: true };
  }
  const byKey = new Map(existing.map((o) => [`${o.year}-${o.month}`, o]));
  for (const row of body?.overrides ?? []) {
    const key = `${row.year}-${row.month}`;
    const ex = byKey.get(key);
    if (ex) await client.models.AmortizationOverride.update({ id: ex.id, charge: row.charge });
    else await client.models.AmortizationOverride.create({ projectId: id, month: row.month, year: row.year, charge: row.charge });
  }
  return { success: true };
}

export async function getProjectAuditTrail(id: string): Promise<any> {
  const [journals, periods] = await Promise.all([
    listAll(client.models.JournalEntry, { filter: { projectId: { eq: id } } }),
    listAll(client.models.AccountingPeriod),
  ]);
  const periodById = new Map(periods.map((p) => [p.id, p]));
  const entries = journals
    .map((e) => ({ ...e, _p: periodById.get(e.periodId) }))
    .sort((a, b) => (b._p?.year ?? 0) - (a._p?.year ?? 0) || (b._p?.month ?? 0) - (a._p?.month ?? 0) || new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime())
    .map((e) => ({ id: e.id, entryType: e.entryType, debitAccount: e.debitAccount, creditAccount: e.creditAccount, amount: e.amount, description: e.description, period: e._p ? { month: e._p.month, year: e._p.year } : null }));
  return { entries };
}
