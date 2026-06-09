/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Misc small endpoints: /api/config/logo, /api/search, /api/sbc-register.
 * Ported from src/app/api/{config/logo,search,sbc-register}/route.ts.
 */
import { client, listAll, configValue } from "./_shared";

export async function getLogo(): Promise<any> {
  const value = await configValue("COMPANY_LOGO");
  return { logoUrl: value || null };
}

export async function search(query: URLSearchParams): Promise<any> {
  const q = query.get("q")?.trim().toLowerCase();
  if (!q || q.length < 2) return { results: [] };
  const [projects, developers, tickets] = await Promise.all([
    listAll(client.models.Project),
    listAll(client.models.Developer),
    listAll(client.models.JiraTicket),
  ]);
  const inc = (s: any) => String(s ?? "").toLowerCase().includes(q);
  const results = [
    ...projects.filter((p) => inc(p.name)).slice(0, 5).map((p) => ({
      type: "project" as const, id: p.id, title: p.name,
      subtitle: p.isCapitalizable ? "Capitalizable" : "Non-capitalizable", href: `/projects/${p.id}`,
    })),
    ...developers.filter((d) => inc(d.name) || inc(d.email)).slice(0, 5).map((d) => ({
      type: "developer" as const, id: d.id, title: d.name, subtitle: d.role || "Developer", href: `/developers/${d.id}`,
    })),
    ...tickets.filter((t) => inc(t.summary) || inc(t.ticketId)).slice(0, 5).map((t) => ({
      type: "ticket" as const, id: t.id, title: t.ticketId,
      subtitle: t.summary.length > 60 ? t.summary.slice(0, 60) + "…" : t.summary,
      href: t.projectId ? `/projects/${t.projectId}/tickets` : "/projects",
    })),
  ];
  return { results };
}

export async function sbcRegister(): Promise<any> {
  const [developers, imports] = await Promise.all([
    listAll(client.models.Developer, { filter: { isActive: { eq: true } } }),
    listAll(client.models.PayrollImport),
  ]);
  const devs = [...developers]
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((d) => ({ id: d.id, name: d.name, email: d.email, role: d.role, stockCompAllocation: d.stockCompAllocation ?? 0 }));
  const importsSorted = [...imports].sort((a, b) => new Date(a.payDate).getTime() - new Date(b.payDate).getTime());

  const sbcMap: Record<string, Record<string, number>> = {};
  for (const dev of devs) {
    sbcMap[dev.id] = {};
    for (const imp of importsSorted) sbcMap[dev.id][imp.id] = dev.stockCompAllocation;
  }
  const importTotals: Record<string, number> = {};
  for (const imp of importsSorted) importTotals[imp.id] = devs.reduce((s, d) => s + d.stockCompAllocation, 0);
  const devTotals: Record<string, number> = {};
  for (const dev of devs) devTotals[dev.id] = Object.values(sbcMap[dev.id]).reduce((s, v) => s + v, 0);
  const grandTotal = Object.values(devTotals).reduce((s, v) => s + v, 0);
  const years = Array.from(new Set(importsSorted.map((p) => p.year)));
  return {
    developers: devs,
    payrollImports: importsSorted.map((p) => ({ id: p.id, label: p.label, payDate: p.payDate, year: p.year })),
    salaryMap: sbcMap, importTotals, devTotals, grandTotal,
    yearLabel: years.length === 1 ? `Total ${years[0]}` : "Grand Total",
  };
}
