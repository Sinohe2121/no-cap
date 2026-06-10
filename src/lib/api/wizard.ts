/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/wizard/period-projects — ported from src/app/api/wizard/period-projects.
 */
import { client, listAll, isTicketActiveInPeriod, classifyTicketFull, loadEngineConfig, formatPeriodLabel } from "./_shared";

export async function periodProjects(query: URLSearchParams): Promise<any> {
  const month = parseInt(query.get("month") || "0", 10);
  const year = parseInt(query.get("year") || "0", 10);
  if (!month || !year || month < 1 || month > 12) throw new Error("Valid month and year are required");
  const periodStart = new Date(year, month - 1, 1);
  const periodEnd = new Date(year, month, 0, 23, 59, 59);

  const [imports, tickets, projects, ec] = await Promise.all([
    listAll(client.models.PayrollImport),
    listAll(client.models.JiraTicket),
    listAll(client.models.Project),
    loadEngineConfig(),
  ]);
  const projById = new Map(projects.map((p) => [p.id, p]));
  const periodImports = imports.filter((i) => { const d = new Date(i.payDate); return d >= periodStart && d <= periodEnd; });
  const periodLabel = periodImports.length > 0 ? periodImports[0].label : formatPeriodLabel(month, year);

  const active = tickets
    .filter((t) => t.projectId && isTicketActiveInPeriod({ importPeriod: t.importPeriod ?? null, resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null }, periodLabel))
    .map((t) => ({ ...t, project: t.projectId ? projById.get(t.projectId) ?? null : null }));

  const byProject = new Map<string, any>();
  for (const t of active) {
    if (!t.project || !t.projectId) continue;
    let agg = byProject.get(t.projectId);
    if (!agg) {
      agg = { project: t.project, counts: { total: 0, story: 0, bug: 0, task: 0, epic: 0, subtask: 0, other: 0 }, preview: { capitalize: 0, expense: 0 } };
      byProject.set(t.projectId, agg);
    }
    agg.counts.total += 1;
    const type = (t.issueType || "").toUpperCase();
    if (type === "STORY") agg.counts.story += 1;
    else if (type === "BUG") agg.counts.bug += 1;
    else if (type === "TASK") agg.counts.task += 1;
    else if (type === "EPIC") agg.counts.epic += 1;
    else if (type === "SUBTASK") agg.counts.subtask += 1;
    else agg.counts.other += 1;
    // Full engine classification (status gate + ASU gates) so the wizard's
    // CAPITALIZE/EXPENSE preview counts match what close will actually book.
    if (classifyTicketFull(ec, t, t.project) === "CAPITALIZE") agg.preview.capitalize += 1;
    else agg.preview.expense += 1;
  }
  return Array.from(byProject.values()).sort((a, b) => b.counts.total - a.counts.total);
}
