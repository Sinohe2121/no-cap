/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/memos/live-data — ported from src/app/api/memos/live-data/route.ts.
 * Returns embeddable tables (PROJECT_SUMMARY | QRE_SUMMARY | PAYROLL_SUMMARY |
 * AMORT_SCHEDULE) for the memo editor.
 */
import { client, listAll, configValue, isTicketActiveInPeriod } from "./_shared";

const asActive = (t: any) => ({ importPeriod: t.importPeriod ?? null, resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null });

export async function memosLiveData(query: URLSearchParams): Promise<any> {
  const type = query.get("type") || "";
  const year = parseInt(query.get("year") || String(new Date().getFullYear()), 10);

  if (type === "PROJECT_SUMMARY") {
    const [projects, tickets, journals] = await Promise.all([
      listAll(client.models.Project),
      listAll(client.models.JiraTicket),
      listAll(client.models.JournalEntry, { filter: { entryType: { eq: "AMORTIZATION" } } }),
    ]);
    const allocByProject = new Map<string, number>();
    for (const t of tickets) if (t.projectId) allocByProject.set(t.projectId, (allocByProject.get(t.projectId) ?? 0) + (t.allocatedAmount || 0));
    const amortByProject = new Map<string, number>();
    for (const j of journals) if (j.projectId) amortByProject.set(j.projectId, (amortByProject.get(j.projectId) ?? 0) + j.amount);
    const rows = projects.filter((p) => !p.parentProjectId).sort((a, b) => String(a.name).localeCompare(String(b.name))).map((p) => {
      const cap = (allocByProject.get(p.id) ?? 0) + (p.startingBalance ?? 0);
      const dep = (amortByProject.get(p.id) ?? 0) + (p.startingAmortization ?? 0);
      return { project: p.name, status: p.status, isCapitalizable: p.isCapitalizable, isQRE: p.isQRE ?? false, allocatedAmount: cap, depreciation: dep, netAssetValue: Math.max(0, cap - dep) };
    });
    return { type, year, columns: ["Project", "Status", "Capitalizable", "QRE", "Capitalized", "Accumulated Amortization", "Net Asset Value"], rows };
  }

  if (type === "QRE_SUMMARY") {
    const [fringeRaw, imports, entries, developers, tickets, projects, contractors] = await Promise.all([
      configValue("FRINGE_BENEFIT_RATE"),
      listAll(client.models.PayrollImport), listAll(client.models.PayrollEntry), listAll(client.models.Developer),
      listAll(client.models.JiraTicket), listAll(client.models.Project), listAll(client.models.ContractResearch),
    ]);
    const globalFringeRate = fringeRaw ? parseFloat(fringeRaw) : 0.25;
    const devById = new Map(developers.map((d) => [d.id, d]));
    const projById = new Map(projects.map((p) => [p.id, p]));
    const entriesByImport = new Map<string, any[]>();
    for (const e of entries) { const arr = entriesByImport.get(e.payrollImportId) ?? []; arr.push(e); entriesByImport.set(e.payrollImportId, arr); }
    const yearImports = imports.filter((i) => i.year === year);
    const allTickets = tickets.map((t) => ({ ...t, project: t.projectId ? projById.get(t.projectId) ?? null : null }));
    const devQRE: Record<string, any> = {};
    for (const imp of yearImports) {
      const fringeRate = imp.fringeBenefitRate ?? globalFringeRate;
      const meetingRate = imp.meetingTimeRate ?? 0;
      const periodTickets = allTickets.filter((t) => isTicketActiveInPeriod(asActive(t), imp.label));
      const devTotalSP: Record<string, number> = {}, devQRESP: Record<string, number> = {};
      for (const t of periodTickets) {
        if (!t.assigneeId) continue;
        devTotalSP[t.assigneeId] = (devTotalSP[t.assigneeId] || 0) + t.storyPoints;
        const isQRE = t.isQRE ?? t.project?.isQRE ?? false;
        if (isQRE) devQRESP[t.assigneeId] = (devQRESP[t.assigneeId] || 0) + t.storyPoints;
      }
      for (const entry of entriesByImport.get(imp.id) ?? []) {
        const dev = devById.get(entry.developerId);
        if (!dev) continue;
        const net = (entry.grossSalary * (1 + fringeRate) + (entry.sbcAmount ?? 0)) * (1 - meetingRate);
        const totalSP = devTotalSP[dev.id] || 0;
        const qreWages = totalSP > 0 ? net * ((devQRESP[dev.id] || 0) / totalSP) : 0;
        devQRE[dev.id] ??= { name: dev.name, netCost: 0, qreWages: 0 };
        devQRE[dev.id].netCost += net;
        devQRE[dev.id].qreWages += qreWages;
      }
    }
    const rows = Object.values(devQRE).sort((a: any, b: any) => b.qreWages - a.qreWages).map((d: any) => ({ developer: d.name.split(",").reverse().join(" ").trim(), netCost: d.netCost, qreWages: d.qreWages, qrePct: d.netCost > 0 ? d.qreWages / d.netCost : 0 }));
    const totalQREWages = rows.reduce((s, r) => s + r.qreWages, 0);
    const contractQRE = contractors.filter((c) => c.year === year).reduce((s, c) => s + c.amount * c.qrePct, 0);
    return { type, year, columns: ["Developer", "Net Allocated Cost", "QRE Wages", "QRE %"], rows, summary: { totalQREWages, contractQRE, totalQRE: totalQREWages + contractQRE } };
  }

  if (type === "PAYROLL_SUMMARY") {
    const [imports, entries, fringeRaw] = await Promise.all([listAll(client.models.PayrollImport), listAll(client.models.PayrollEntry), configValue("FRINGE_BENEFIT_RATE")]);
    const globalFringeRate = fringeRaw ? parseFloat(fringeRaw) : 0.25;
    const entriesByImport = new Map<string, any[]>();
    for (const e of entries) { const arr = entriesByImport.get(e.payrollImportId) ?? []; arr.push(e); entriesByImport.set(e.payrollImportId, arr); }
    const rows = imports.filter((i) => i.year === year).sort((a, b) => new Date(a.payDate).getTime() - new Date(b.payDate).getTime()).map((imp) => {
      const impEntries = entriesByImport.get(imp.id) ?? [];
      const totalGross = impEntries.reduce((s, e) => s + e.grossSalary, 0);
      const totalSBC = impEntries.reduce((s, e) => s + (e.sbcAmount || 0), 0);
      const fringeRate = imp.fringeBenefitRate ?? globalFringeRate;
      const meetingRate = imp.meetingTimeRate ?? 0;
      const fringe = totalGross * fringeRate;
      const loaded = totalGross + fringe + totalSBC;
      return { period: imp.label, totalGross, fringe, sbc: totalSBC, loaded, meetingAdj: loaded * meetingRate, netCost: loaded * (1 - meetingRate) };
    });
    return { type, year, columns: ["Period", "Gross Wages", "Fringe Benefits", "SBC", "Loaded Cost", "Meeting Adj.", "Net Allocated Cost"], rows };
  }

  if (type === "AMORT_SCHEDULE") {
    const [journals, projects, periods] = await Promise.all([
      listAll(client.models.JournalEntry, { filter: { entryType: { eq: "AMORTIZATION" } } }),
      listAll(client.models.Project), listAll(client.models.AccountingPeriod),
    ]);
    const projById = new Map(projects.map((p) => [p.id, p]));
    const periodById = new Map(periods.map((p) => [p.id, p]));
    const rows = journals
      .map((e) => ({ ...e, project: e.projectId ? projById.get(e.projectId) : null, period: periodById.get(e.periodId) }))
      .filter((e) => e.project && e.period && e.period.year === year)
      .sort((a, b) => a.period!.month - b.period!.month || String(a.project!.name).localeCompare(String(b.project!.name)))
      .map((e) => ({ project: e.project!.name, month: e.period!.month, year: e.period!.year, charge: e.amount }));
    return { type, year, columns: ["Project", "Month", "Year", "Amortization Charge"], rows };
  }

  throw new Error("Unknown type. Use PROJECT_SUMMARY, QRE_SUMMARY, PAYROLL_SUMMARY, or AMORT_SCHEDULE");
}
