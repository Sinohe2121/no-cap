/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/tickets[/:id] — ported from src/app/api/tickets/*. Audit-trail cost
 * rollups (Prisma groupBy) and per-ticket amortization reproduced client-side.
 */
import { client, listAll, configValue , jsonField } from "./_shared";

export async function listTickets(query: URLSearchParams): Promise<any> {
  const startParam = query.get("start");
  const endParam = query.get("end");

  const [tickets, developers, projects, audits, journals, customRaw, bugRaw, otherRaw] = await Promise.all([
    listAll(client.models.JiraTicket),
    listAll(client.models.Developer),
    listAll(client.models.Project),
    listAll(client.models.AuditTrail),
    listAll(client.models.JournalEntry),
    configValue("jira_custom_fields"),
    configValue("BUG_SP_FALLBACK"),
    configValue("OTHER_SP_FALLBACK"),
  ]);

  const devById = new Map(developers.map((d) => [d.id, { id: d.id, name: d.name, role: d.role, isActive: d.isActive }]));
  const projById = new Map(
    projects.map((p) => [p.id, { id: p.id, name: p.name, status: p.status, epicKey: p.epicKey, isCapitalizable: p.isCapitalizable }]),
  );
  // Only CAPITALIZATION audit rows count toward a ticket's capitalized amount.
  // Summing ALL rows also added the monthly amortization charges (one per
  // closed period) and expense allocations — a number that grew every month
  // and could never tie back to the project's capitalization entries.
  const capJEIds = new Set(journals.filter((j) => j.entryType === "CAPITALIZATION").map((j) => j.id));
  const auditSumByTicket = new Map<string, number>();
  for (const a of audits) {
    if (!capJEIds.has(a.journalEntryId)) continue;
    auditSumByTicket.set(a.jiraTicketId, (auditSumByTicket.get(a.jiraTicketId) ?? 0) + (a.allocatedAmount ?? 0));
  }

  const now = new Date();
  let formatted = [...tickets]
    .sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime())
    .map((t) => {
      const allocatedCost = auditSumByTicket.get(t.id) ?? 0;
      // Booked capitalization drives NBV/amortization; before any close has
      // booked anything, fall back to the import-time estimate for display.
      const capAmount = allocatedCost > 0 ? allocatedCost : (t.allocatedAmount || t.costSnapshot || 0);
      const amortMonths = t.amortizationMonths || 36;
      let accumulatedAmortization = 0;
      let netBookValue = capAmount;
      let monthlyAmortization = 0;
      if (t.resolutionDate && capAmount > 0 && amortMonths > 0) {
        const rd = new Date(t.resolutionDate);
        const amortStart = new Date(rd.getFullYear(), rd.getMonth() + 1, 1);
        if (now >= amortStart) {
          monthlyAmortization = capAmount / amortMonths;
          const monthsElapsed = Math.min(
            amortMonths,
            Math.max(0, (now.getFullYear() - amortStart.getFullYear()) * 12 + (now.getMonth() - amortStart.getMonth()) + 1),
          );
          accumulatedAmortization = Math.round(monthlyAmortization * monthsElapsed * 100) / 100;
          netBookValue = Math.max(0, Math.round((capAmount - accumulatedAmortization) * 100) / 100);
          monthlyAmortization = Math.round(monthlyAmortization * 100) / 100;
        }
      }
      return {
        id: t.id, ticketId: t.ticketId, epicKey: t.epicKey, issueType: t.issueType, summary: t.summary,
        storyPoints: t.storyPoints, resolutionDate: t.resolutionDate, fixVersion: t.fixVersion, createdAt: t.createdAt,
        assignee: t.assigneeId ? devById.get(t.assigneeId) ?? null : null, assigneeId: t.assigneeId,
        project: t.projectId ? projById.get(t.projectId) ?? null : null,
        allocatedCost: capAmount, allocatedAmount: capAmount, amortizationMonths: amortMonths,
        monthlyAmortization, accumulatedAmortization, netBookValue, firstCapitalizedDate: t.firstCapitalizedDate,
        monthsCapitalized: t.firstCapitalizedDate
          ? Math.max(1, Math.ceil((Date.now() - new Date(t.firstCapitalizedDate).getTime()) / (1000 * 60 * 60 * 24 * 30.44)))
          : null,
        customFields: jsonField(t.customFields), importPeriod: t.importPeriod,
      };
    });

  if (startParam && endParam) {
    const rangeStart = new Date(startParam + "T00:00:00").getTime();
    const rangeEnd = new Date(endParam + "T23:59:59").getTime();
    formatted = formatted.filter((t) => {
      const jiraCreated = (t.customFields as any)?.Created;
      const ts = new Date(jiraCreated || t.createdAt).getTime();
      if (isNaN(ts)) return true;
      return ts >= rangeStart && ts <= rangeEnd;
    });
  }

  let customFieldsConfig: { id: string; name: string }[] = [];
  if (customRaw) {
    try {
      const parsed = JSON.parse(customRaw);
      customFieldsConfig =
        parsed.length > 0 && typeof parsed[0] === "string" ? parsed.map((id: string) => ({ id, name: id })) : parsed;
    } catch {
      /* ignore */
    }
  }
  return {
    tickets: formatted,
    customFieldsConfig,
    bugSpFallback: parseFloat(bugRaw ?? "1") || 1,
    otherSpFallback: parseFloat(otherRaw ?? "1") || 1,
  };
}

export async function getTicket(id: string): Promise<any> {
  const ticket = (await client.models.JiraTicket.get({ id })).data;
  if (!ticket) throw Object.assign(new Error("Ticket not found"), { status: 404 });
  const [audits, project, assignee] = await Promise.all([
    listAll(client.models.AuditTrail, { filter: { jiraTicketId: { eq: id } } }),
    ticket.projectId ? client.models.Project.get({ id: ticket.projectId }).then((r: any) => r.data) : Promise.resolve(null),
    ticket.assigneeId ? client.models.Developer.get({ id: ticket.assigneeId }).then((r: any) => r.data) : Promise.resolve(null),
  ]);
  // Fetch only the journal entries (and their periods) this ticket's trails
  // reference — one detail page used to scan the full JournalEntry +
  // AccountingPeriod tables to label a handful of rows.
  const jeIds = Array.from(new Set(audits.map((a) => a.journalEntryId)));
  const jeRows = (await Promise.all(jeIds.map((jid) => client.models.JournalEntry.get({ id: jid }).then((r: any) => r.data)))).filter(Boolean);
  const journalById = new Map(jeRows.map((j: any) => [j.id, j]));
  const periodIds = Array.from(new Set(jeRows.map((j: any) => j.periodId).filter(Boolean)));
  const periodRows = (await Promise.all(periodIds.map((pid) => client.models.AccountingPeriod.get({ id: pid }).then((r: any) => r.data)))).filter(Boolean);
  const periodById = new Map(periodRows.map((p: any) => [p.id, p]));

  // Capitalized amount = CAPITALIZATION audit rows only (amortization/expense
  // rows on the same ticket are history, not cost basis).
  const allocatedCost = audits
    .filter((a) => journalById.get(a.journalEntryId)?.entryType === "CAPITALIZATION")
    .reduce((s, a) => s + (a.allocatedAmount ?? 0), 0);
  const allocatedAmount = allocatedCost > 0 ? allocatedCost : (ticket.allocatedAmount || ticket.costSnapshot || 0);
  const amortMonths = ticket.amortizationMonths || project?.amortizationMonths || 36;
  const resolutionDate = ticket.resolutionDate ? new Date(ticket.resolutionDate) : null;

  const amortizationSchedule: any[] = [];
  if (resolutionDate && allocatedAmount > 0) {
    const monthlyAmort = allocatedAmount / amortMonths;
    let currentMonth = resolutionDate.getMonth() + 2;
    let currentYear = resolutionDate.getFullYear();
    if (currentMonth > 12) { currentMonth = 1; currentYear += 1; }
    const now = new Date();
    const nowMonth = now.getMonth() + 1;
    const nowYear = now.getFullYear();
    let cumulative = 0;
    for (let i = 0; i < amortMonths; i++) {
      const monthly = Math.min(monthlyAmort, allocatedAmount - cumulative);
      cumulative += monthly;
      const nbv = Math.max(0, allocatedAmount - cumulative);
      amortizationSchedule.push({
        month: currentMonth, year: currentYear,
        label: new Date(currentYear, currentMonth - 1).toLocaleDateString("en-US", { month: "short", year: "numeric" }),
        monthlyAmortization: Math.round(monthly * 100) / 100,
        cumulativeAmortization: Math.round(cumulative * 100) / 100,
        netBookValue: Math.round(nbv * 100) / 100,
        isCurrent: currentMonth === nowMonth && currentYear === nowYear,
      });
      currentMonth++;
      if (currentMonth > 12) { currentMonth = 1; currentYear++; }
    }
  }

  return {
    ticket: {
      id: ticket.id, ticketId: ticket.ticketId, epicKey: ticket.epicKey, issueType: ticket.issueType,
      summary: ticket.summary, storyPoints: ticket.storyPoints, resolutionDate: ticket.resolutionDate,
      fixVersion: ticket.fixVersion, importPeriod: ticket.importPeriod, allocatedAmount, amortizationMonths: amortMonths,
      firstCapitalizedDate: ticket.firstCapitalizedDate,
      monthsCapitalized: ticket.firstCapitalizedDate
        ? Math.max(1, Math.ceil((Date.now() - new Date(ticket.firstCapitalizedDate).getTime()) / (1000 * 60 * 60 * 24 * 30.44)))
        : null,
      createdAt: ticket.createdAt, customFields: jsonField(ticket.customFields),
    },
    assignee: assignee ? { id: assignee.id, name: assignee.name, email: assignee.email, role: assignee.role } : null,
    project,
    auditTrails: audits.map((at) => {
      const period = journalById.get(at.journalEntryId)?.periodId
        ? periodById.get(journalById.get(at.journalEntryId)!.periodId)
        : null;
      return {
        id: at.id, allocatedAmount: at.allocatedAmount, developerName: at.developerName,
        period: period ? { month: period.month, year: period.year } : null,
      };
    }),
    amortizationSchedule,
  };
}
