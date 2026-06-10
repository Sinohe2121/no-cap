/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/accounting/{roll-forward,financial-report,quarterly-pl,payroll-audit}.
 * Ported from src/app/api/accounting/*.
 */
import { client, listAll } from "./_shared";
import { ENTRY_TYPES } from "@/lib/constants";

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

async function journalsWithPeriod() {
  const [journals, periods] = await Promise.all([listAll(client.models.JournalEntry), listAll(client.models.AccountingPeriod)]);
  const periodById = new Map(periods.map((p) => [p.id, p]));
  return { journals: journals.map((j) => ({ ...j, period: periodById.get(j.periodId) ?? null })), periods };
}

export async function rollForward(query: URLSearchParams): Promise<any> {
  const now = new Date();
  const periodEnd = query.get("end") ? new Date(query.get("end") + "T23:59:59") : now;
  const periodStart = query.get("start") ? new Date(query.get("start") + "T00:00:00") : new Date(now.getFullYear(), 0, 1);
  const [projects, { journals }] = await Promise.all([listAll(client.models.Project), journalsWithPeriod()]);
  const jeByProject = new Map<string, any[]>();
  for (const e of journals) { if (!e.projectId || !e.period) continue; const arr = jeByProject.get(e.projectId) ?? []; arr.push(e); jeByProject.set(e.projectId, arr); }

  const rollForward = projects.map((proj) => {
    const projEntries = jeByProject.get(proj.id) ?? [];
    const prior = projEntries.filter((e) => new Date(e.period.year, e.period.month - 1, 1) < periodStart);
    const period = projEntries.filter((e) => { const d = new Date(e.period.year, e.period.month - 1, 1); return d >= periodStart && d <= periodEnd; });
    const sum = (arr: any[], type: string) => arr.filter((e) => e.entryType === type).reduce((s, e) => s + e.amount, 0);
    const beginningGross = (proj.startingBalance ?? 0) + sum(prior, ENTRY_TYPES.CAPITALIZATION);
    const beginningAccumAmort = (proj.startingAmortization ?? 0) + sum(prior, ENTRY_TYPES.AMORTIZATION);
    const periodCapitalized = sum(period, ENTRY_TYPES.CAPITALIZATION);
    const periodAmortized = sum(period, ENTRY_TYPES.AMORTIZATION);
    const endingGross = beginningGross + periodCapitalized;
    const endingAccumAmort = beginningAccumAmort + periodAmortized;
    return {
      project: { id: proj.id, name: proj.name, status: proj.status, isCapitalizable: proj.isCapitalizable, amortizationMonths: proj.amortizationMonths, launchDate: proj.launchDate },
      beginningGross, beginningAccumAmort, beginningNBV: beginningGross - beginningAccumAmort,
      periodCapitalized, periodAmortized, endingGross, endingAccumAmort, endingNBV: endingGross - endingAccumAmort,
    };
  }).filter((r) => r.beginningGross > 0 || r.periodCapitalized > 0 || r.endingGross > 0);

  const totals = rollForward.reduce((acc, r) => ({
    beginningGross: acc.beginningGross + r.beginningGross, beginningAccumAmort: acc.beginningAccumAmort + r.beginningAccumAmort, beginningNBV: acc.beginningNBV + r.beginningNBV,
    periodCapitalized: acc.periodCapitalized + r.periodCapitalized, periodAmortized: acc.periodAmortized + r.periodAmortized,
    endingGross: acc.endingGross + r.endingGross, endingAccumAmort: acc.endingAccumAmort + r.endingAccumAmort, endingNBV: acc.endingNBV + r.endingNBV,
  }), { beginningGross: 0, beginningAccumAmort: 0, beginningNBV: 0, periodCapitalized: 0, periodAmortized: 0, endingGross: 0, endingAccumAmort: 0, endingNBV: 0 });

  return {
    projects: rollForward, totals,
    periodLabel: `${periodStart.toLocaleDateString("en-US", { month: "short", year: "numeric" })} – ${periodEnd.toLocaleDateString("en-US", { month: "short", year: "numeric" })}`,
    periodStart: periodStart.toISOString().slice(0, 10), periodEnd: periodEnd.toISOString().slice(0, 10),
  };
}

export async function financialReport(query: URLSearchParams): Promise<any> {
  const filterStart = query.get("start") ? new Date(query.get("start") + "T00:00:00") : new Date("2000-01-01");
  const filterEnd = query.get("end") ? new Date(query.get("end") + "T23:59:59") : new Date("2100-12-31");
  const [{ journals, periods }, projects] = await Promise.all([journalsWithPeriod(), listAll(client.models.Project)]);
  const jeByPeriod = new Map<string, any[]>();
  for (const j of journals) { const arr = jeByPeriod.get(j.periodId) ?? []; arr.push(j); jeByPeriod.set(j.periodId, arr); }
  const allPeriods = [...periods].sort((a, b) => a.year - b.year || a.month - b.month);
  const cap = (id: string) => (jeByPeriod.get(id) ?? []).filter((e) => e.entryType === "CAPITALIZATION").reduce((s, e) => s + e.amount, 0);
  const exp = (id: string) => (jeByPeriod.get(id) ?? []).filter((e) => ["EXPENSE", "EXPENSE_BUG", "EXPENSE_TASK"].includes(e.entryType)).reduce((s, e) => s + e.amount, 0);
  const amort = (id: string) => (jeByPeriod.get(id) ?? []).filter((e) => e.entryType === "AMORTIZATION").reduce((s, e) => s + e.amount, 0);

  // Seed the cumulative Balance Sheet with legacy opening balances so it ties
  // to the roll-forward (which includes startingBalance/startingAmortization
  // per project). Without this the two reports disagree by every legacy asset.
  const cumulative = new Map<string, { cap: number; accAmort: number }>();
  let runCap = projects.reduce((s, p) => s + (p.startingBalance ?? 0), 0);
  let runAccAmort = projects.reduce((s, p) => s + (p.startingAmortization ?? 0), 0);
  for (const p of allPeriods) { runCap += cap(p.id); runAccAmort += amort(p.id); cumulative.set(p.id, { cap: runCap, accAmort: runAccAmort }); }

  const inWindow = allPeriods.filter((p) => { const d = new Date(p.year, p.month - 1, 1); return d >= filterStart && d <= filterEnd; });
  const colHeaders: string[] = [], plCap: number[] = [], plExp: number[] = [], plAmort: number[] = [];
  const bsAsset: number[] = [], bsAccum: number[] = [], bsNBV: number[] = [];
  for (const p of inWindow) {
    colHeaders.push(`${MONTH_ABBR[p.month - 1]} ${p.year}`);
    plCap.push(cap(p.id)); plExp.push(exp(p.id)); plAmort.push(amort(p.id));
    const cum = cumulative.get(p.id) ?? { cap: 0, accAmort: 0 };
    bsAsset.push(cum.cap); bsAccum.push(cum.accAmort); bsNBV.push(cum.cap - cum.accAmort);
  }
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const lastCap = bsAsset.at(-1) ?? 0, lastAccAmort = bsAccum.at(-1) ?? 0, lastNBV = bsNBV.at(-1) ?? 0;
  return {
    columns: colHeaders,
    sections: [
      { title: "Balance Sheet", subtitle: "As of end of period", type: "balance_sheet", rows: [
        { account: "Software Asset (WIP / Cap)", values: bsAsset, total: lastCap, color: "#21944E" },
        { account: "Accumulated Amortization", values: bsAccum.map((v) => -v), total: -lastAccAmort, color: "#FA4338" },
        { account: "Net Book Value", values: bsNBV, total: lastNBV, color: "#4141A2", bold: true },
      ] },
      { title: "Profit & Loss", subtitle: "Period activity only", type: "pl", rows: [
        { account: "Capitalized Labor", values: plCap, total: sum(plCap), color: "#21944E" },
        { account: "R&D Expense (Expensed Labor)", values: plExp, total: sum(plExp), color: "#FA4338" },
        { account: "Amortization Expense", values: plAmort, total: sum(plAmort), color: "#4141A2" },
      ] },
    ],
  };
}

export async function quarterlyPl(query: URLSearchParams): Promise<any> {
  const startParam = query.get("start"), endParam = query.get("end");
  const { journals, periods } = await journalsWithPeriod();
  const jeByPeriod = new Map<string, any[]>();
  for (const j of journals) { const arr = jeByPeriod.get(j.periodId) ?? []; arr.push(j); jeByPeriod.set(j.periodId, arr); }
  const filtered = periods.filter((p) => {
    if (!startParam || !endParam) return true;
    const d = new Date(p.year, p.month - 1, 1);
    return d >= new Date(startParam + "T00:00:00") && d <= new Date(endParam + "T23:59:59");
  });
  const quarterMap: Record<string, any> = {};
  for (const period of filtered) {
    const q = Math.ceil(period.month / 3);
    const key = `${period.year}-Q${q}`;
    quarterMap[key] ??= { label: `Q${q} ${period.year}`, rdExpense: 0, amortExpense: 0, capitalized: 0 };
    for (const je of jeByPeriod.get(period.id) ?? []) {
      // The close engine writes EXPENSE_BUG/EXPENSE_TASK (never bare EXPENSE) —
      // matching only "EXPENSE" reported $0 R&D expense in the Quarterly P&L.
      if ([ENTRY_TYPES.EXPENSE, ENTRY_TYPES.EXPENSE_BUG, ENTRY_TYPES.EXPENSE_TASK].includes(je.entryType)) quarterMap[key].rdExpense += je.amount;
      else if (je.entryType === ENTRY_TYPES.AMORTIZATION) quarterMap[key].amortExpense += je.amount;
      else if (je.entryType === ENTRY_TYPES.CAPITALIZATION) quarterMap[key].capitalized += je.amount;
    }
  }
  const quarters = Object.entries(quarterMap).sort(([a], [b]) => a.localeCompare(b)).map(([, q]: any) => ({
    label: q.label, rdExpense: Math.round(q.rdExpense), amortExpense: Math.round(q.amortExpense),
    totalPLCharge: Math.round(q.rdExpense + q.amortExpense), capitalized: Math.round(q.capitalized),
    withoutCap: Math.round(q.rdExpense + q.amortExpense + q.capitalized), plBenefit: Math.round(q.capitalized),
  }));
  const totals = quarters.reduce((acc, q) => ({
    rdExpense: acc.rdExpense + q.rdExpense, amortExpense: acc.amortExpense + q.amortExpense, totalPLCharge: acc.totalPLCharge + q.totalPLCharge,
    capitalized: acc.capitalized + q.capitalized, withoutCap: acc.withoutCap + q.withoutCap, plBenefit: acc.plBenefit + q.plBenefit,
  }), { rdExpense: 0, amortExpense: 0, totalPLCharge: 0, capitalized: 0, withoutCap: 0, plBenefit: 0 });
  return { quarters, totals };
}

export async function payrollAudit(query: URLSearchParams): Promise<any> {
  const month = parseInt(query.get("month") || "0", 10);
  const year = parseInt(query.get("year") || "0", 10);
  if (!month || !year) throw new Error("month and year query parameters are required");
  const res: any = await client.queries.calculatePeriodCosts({ month, year });
  if (res?.errors?.length) throw new Error(res.errors[0]?.message ?? "period cost calc failed");
  const costResults: any[] = res.data ?? [];

  const developers = costResults
    .map((r) => {
      const total = r.allocatedAmount + r.expensedAmount;
      // loadedCost = netCost (allocated+expensed) + meetingAdjustment, so the
      // tie-out delta must add the meeting adjustment back — the old formula
      // (total − loadedCost) flagged a false variance of −meetingAdjustment on
      // every developer whenever MEETING_TIME_RATE > 0.
      const meetingAdjustment = r.meetingAdjustment ?? 0;
      return { name: r.developerName, capitalized: r.allocatedAmount, expensed: r.expensedAmount, meetingAdjustment, total, totalPayroll: r.loadedCost, delta: total + meetingAdjustment - r.loadedCost };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const totals = {
    capitalized: developers.reduce((s, d) => s + d.capitalized, 0),
    expensed: developers.reduce((s, d) => s + d.expensed, 0),
    meetingAdjustment: developers.reduce((s, d) => s + d.meetingAdjustment, 0),
    total: developers.reduce((s, d) => s + d.total, 0),
    totalPayroll: developers.reduce((s, d) => s + d.totalPayroll, 0),
    delta: developers.reduce((s, d) => s + d.delta, 0),
  };
  return { developers, totals, month, year };
}
