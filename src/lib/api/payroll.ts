/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/payroll-register[/...] — ported from src/app/api/payroll-register/*.
 */
import { client, listAll, loadEngineConfig } from "./_shared";

export async function payrollPeriods(): Promise<any> {
  const imports = await listAll(client.models.PayrollImport);
  return [...imports]
    .sort((a, b) => new Date(b.payDate).getTime() - new Date(a.payDate).getTime())
    .map((p) => ({ id: p.id, label: p.label, payDate: p.payDate, year: p.year }));
}

export async function payrollPeriod(id: string): Promise<any> {
  if (!id) throw new Error("Missing id parameter");
  const [imp, entries, developers] = await Promise.all([
    client.models.PayrollImport.get({ id }).then((r: any) => r.data),
    listAll(client.models.PayrollEntry, { filter: { payrollImportId: { eq: id } } }),
    listAll(client.models.Developer),
  ]);
  if (!imp) throw Object.assign(new Error("Period not found"), { status: 404 });
  const devName = new Map(developers.map((d) => [d.id, d.name]));
  const sorted = [...entries]
    .map((e) => ({ developerId: e.developerId, grossSalary: e.grossSalary, sbcAmount: e.sbcAmount }))
    .sort((a, b) => String(devName.get(a.developerId) ?? "").localeCompare(String(devName.get(b.developerId) ?? "")));
  return {
    id: imp.id, label: imp.label, payDate: imp.payDate, year: imp.year,
    fringeBenefitRate: imp.fringeBenefitRate, meetingTimeRate: imp.meetingTimeRate, entries: sorted,
  };
}

export async function payrollRegister(): Promise<any> {
  const [developers, imports, entries, ec] = await Promise.all([
    listAll(client.models.Developer, { filter: { isActive: { eq: true } } }),
    listAll(client.models.PayrollImport),
    listAll(client.models.PayrollEntry),
    loadEngineConfig(),
  ]);
  const globalFringeRate = ec.fringeRate;
  const devs = [...developers]
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((d) => ({ id: d.id, name: d.name, email: d.email, role: d.role }));
  const importsSorted = [...imports].sort((a, b) => new Date(a.payDate).getTime() - new Date(b.payDate).getTime());

  const entriesByImport = new Map<string, any[]>();
  for (const e of entries) {
    const arr = entriesByImport.get(e.payrollImportId) ?? [];
    arr.push(e);
    entriesByImport.set(e.payrollImportId, arr);
  }

  const costMap: Record<string, Record<string, number>> = {};
  for (const dev of devs) costMap[dev.id] = {};
  const importTotals: Record<string, number> = {};
  for (const imp of importsSorted) {
    // Missing import-level fringe falls back to the configured global rate —
    // ?? 0 made the same import render different loaded costs than every
    // other payroll view.
    const rate = imp.fringeBenefitRate ?? globalFringeRate;
    let total = 0;
    for (const e of entriesByImport.get(imp.id) ?? []) {
      const cost = e.grossSalary + e.grossSalary * rate + (e.sbcAmount || 0);
      if (costMap[e.developerId]) costMap[e.developerId][imp.id] = cost;
      total += cost;
    }
    importTotals[imp.id] = total;
  }
  const devTotals: Record<string, number> = {};
  for (const dev of devs) devTotals[dev.id] = Object.values(costMap[dev.id]).reduce((s, v) => s + v, 0);
  const grandTotal = Object.values(devTotals).reduce((s, v) => s + v, 0);
  const years = Array.from(new Set(importsSorted.map((p) => p.year)));
  return {
    developers: devs,
    payrollImports: importsSorted.map((p) => ({ id: p.id, label: p.label, payDate: p.payDate, year: p.year })),
    salaryMap: costMap,
    importTotals,
    devTotals,
    grandTotal,
    yearLabel: years.length === 1 ? `Total ${years[0]}` : "Grand Total",
  };
}
