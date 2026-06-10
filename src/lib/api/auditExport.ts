/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * GET /api/audit/export — the master audit CSV export (14 sections), ported
 * from src/app/api/audit/export/route.ts. Assembles period/payroll/tickets/
 * projects/journal data client-side and emits the same CSV (returned via the
 * adapter's __csv raw-response path). Verify the CSV output against the original
 * once real data exists.
 */
import { client, listAll, loadEngineConfig, classifyTicketFull, calculateAmortization, calculateTicketAmortization, MONTH_NAMES, formatPeriodLabel, isTicketActiveInPeriod } from "./_shared";

const esc = (val: any): string => {
  if (val === null || val === undefined) return "";
  const s = String(val);
  return /[,"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const money = (n: number): string => (n ?? 0).toFixed(2);
const isoDate = (d: any): string => (d ? new Date(d).toISOString().slice(0, 10) : "");
const pad = (cells: any[], width: number): string => {
  const out = [...cells];
  while (out.length < width) out.push("");
  return out.join(",");
};

export async function auditExport(query: URLSearchParams): Promise<any> {
  const month = parseInt(query.get("month") || "0", 10);
  const year = parseInt(query.get("year") || "0", 10);
  if (!month || !year || month < 1 || month > 12) return { __status: 400, error: "Valid month and year required" };

  const periodStart = new Date(year, month - 1, 1);
  const periodEndDate = new Date(year, month, 0, 23, 59, 59);
  const asOfDate = new Date(year, month - 1, 15);
  const monthLabel = formatPeriodLabel(month, year);

  const [periods, allJournals, allProjectsRaw, allAudits, allTickets, allImports, allEntries, allDevelopers, allOverrides, ec] = await Promise.all([
    listAll(client.models.AccountingPeriod), listAll(client.models.JournalEntry), listAll(client.models.Project),
    listAll(client.models.AuditTrail), listAll(client.models.JiraTicket), listAll(client.models.PayrollImport),
    listAll(client.models.PayrollEntry), listAll(client.models.Developer), listAll(client.models.AmortizationOverride),
    loadEngineConfig(),
  ]);
  const period = periods.find((p) => p.month === month && p.year === year);
  if (!period) return { __status: 404, error: "Period not found — generate journal entries first" };

  const fringeRate = ec.fringeRate;
  const accountingStandard = ec.accountingStandard;
  const meetingTimeRate = ec.meetingRate;
  const bugSpFallback = ec.bugSpFallback;
  const otherSpFallback = ec.otherSpFallback;

  const projById = new Map(allProjectsRaw.map((p) => [p.id, p]));
  const devById = new Map(allDevelopers.map((d) => [d.id, d]));
  const ticketById = new Map(allTickets.map((t) => [t.id, t]));
  const auditsByJE = new Map<string, any[]>();
  for (const a of allAudits) { const arr = auditsByJE.get(a.journalEntryId) ?? []; arr.push(a); auditsByJE.set(a.journalEntryId, arr); }

  // period.journalEntries with nested project + auditTrails(+jiraTicket)
  const typeOrderIdx = (t: string) => ["ADJUSTMENT", "AMORTIZATION", "CAPITALIZATION", "EXPENSE", "EXPENSE_BUG", "EXPENSE_TASK"].indexOf(t);
  const journalEntries: any[] = allJournals
    .filter((e) => e.periodId === period.id)
    .map((e) => ({
      ...e,
      project: e.projectId ? projById.get(e.projectId) ?? null : null,
      auditTrails: (auditsByJE.get(e.id) ?? []).sort((a, b) => (b.allocatedAmount ?? 0) - (a.allocatedAmount ?? 0)).map((at: any) => ({ ...at, jiraTicket: ticketById.get(at.jiraTicketId) ?? { issueType: "", storyPoints: 0, resolutionDate: null } })),
    }))
    .sort((a, b) => typeOrderIdx(a.entryType) - typeOrderIdx(b.entryType) || new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime());

  // payroll imports in range + entries(+developer)
  const entriesByImport = new Map<string, any[]>();
  for (const e of allEntries) { const arr = entriesByImport.get(e.payrollImportId) ?? []; arr.push(e); entriesByImport.set(e.payrollImportId, arr); }
  const payrollImports: any[] = allImports
    .filter((i) => { const d = new Date(i.payDate); return d >= periodStart && d <= periodEndDate; })
    .sort((a, b) => new Date(a.payDate).getTime() - new Date(b.payDate).getTime())
    .map((i) => ({ ...i, entries: (entriesByImport.get(i.id) ?? []).map((pe: any) => ({ ...pe, developer: devById.get(pe.developerId) ?? { id: pe.developerId, name: "Unknown", email: "" } })).sort((a, b) => String(a.developer.name).localeCompare(String(b.developer.name))) }));
  const periodLabel = payrollImports[0]?.label ?? monthLabel;

  const ticketsWorked: any[] = allTickets
    .filter((t) => isTicketActiveInPeriod({ importPeriod: t.importPeriod ?? null, resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null }, periodLabel))
    .map((t) => ({ ...t, project: t.projectId ? projById.get(t.projectId) ?? null : null }))
    .sort((a, b) => String(a.projectId ?? "").localeCompare(String(b.projectId ?? "")) || String(a.ticketId).localeCompare(String(b.ticketId)));

  const overridesByProject = new Map<string, any[]>();
  for (const o of allOverrides) { const arr = overridesByProject.get(o.projectId) ?? []; arr.push(o); overridesByProject.set(o.projectId, arr); }
  const projects: any[] = allProjectsRaw
    .filter((p) => ["DEV", "LIVE"].includes(p.status) || (p.accumulatedCost ?? 0) > 0 || (p.startingBalance ?? 0) > 0)
    .map((p) => ({ ...p, amortOverrides: (overridesByProject.get(p.id) ?? []).sort((a, b) => a.year - b.year || a.month - b.month) }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  // Booked assets amortize regardless of how TODAY's rules would classify them
  // (mirrors the close engine) — no classification filter here.
  const amortTickets: any[] = allTickets
    .filter((t) => (t.allocatedAmount ?? 0) > 0 && t.resolutionDate && new Date(t.resolutionDate) < periodStart)
    .map((t) => ({ ...t, project: t.projectId ? projById.get(t.projectId) ?? null : null }));

  const lines: string[] = [];
  const exportedAt = new Date().toISOString();

  // S1 — header
  lines.push(`═══ NO CAP — MASTER AUDIT EXPORT ═══`);
  lines.push(`Period,${monthLabel}`);
  lines.push(`Period Status,${period.status}`);
  lines.push(`Period Range,${isoDate(periodStart)} to ${isoDate(periodEndDate)}`);
  lines.push(`Exported At (UTC),${exportedAt}`);
  lines.push("");
  lines.push(`─── ACTIVE CONFIGURATION (used to generate this period) ───`);
  lines.push(`Accounting Standard,${accountingStandard}`);
  lines.push(`Fringe Benefit Rate,${(fringeRate * 100).toFixed(1)}%`);
  lines.push(`Meeting Time / Overhead Rate,${(meetingTimeRate * 100).toFixed(1)}%`);
  lines.push(`Story Point Fallback — Bugs,${bugSpFallback}`);
  lines.push(`Story Point Fallback — Other,${otherSpFallback}`);

  // S2 — period summary
  const sumByType = (t: string) => journalEntries.filter((e) => e.entryType === t).reduce((s, e) => s + e.amount, 0);
  const sumExpense = journalEntries.filter((e) => ["EXPENSE", "EXPENSE_BUG", "EXPENSE_TASK"].includes(e.entryType)).reduce((s, e) => s + e.amount, 0);
  const totalCapitalized = sumByType("CAPITALIZATION"), totalExpensedBugs = sumByType("EXPENSE_BUG"), totalExpensedTasks = sumByType("EXPENSE_TASK"), totalExpensedOther = sumByType("EXPENSE"), totalAdjustment = sumByType("ADJUSTMENT"), totalAmortization = sumByType("AMORTIZATION");
  const totalExpensed = sumExpense;
  const grandTotal = totalCapitalized + totalExpensed + totalAmortization + totalAdjustment;
  lines.push("");
  lines.push(`═══ PERIOD SUMMARY ═══`);
  lines.push("Bucket,Amount");
  lines.push(`Capitalization,${money(totalCapitalized)}`);
  lines.push(`Expense — Bugs,${money(totalExpensedBugs)}`);
  lines.push(`Expense — Tasks,${money(totalExpensedTasks)}`);
  lines.push(`Expense — Other,${money(totalExpensedOther)}`);
  lines.push(`Overhead / Meeting Adjustment,${money(totalAdjustment)}`);
  lines.push(`Amortization,${money(totalAmortization)}`);
  lines.push(`GRAND TOTAL,${money(grandTotal)}`);
  const capDenominator = totalCapitalized + totalExpensed;
  lines.push(`Capitalization Rate,${(capDenominator > 0 ? (totalCapitalized / capDenominator) * 100 : 0).toFixed(2)}%`);

  // S3 — tie-out
  const grossPayroll = payrollImports.reduce((s, pi) => s + pi.entries.reduce((ss: number, pe: any) => ss + pe.grossSalary, 0), 0);
  const fringePayroll = payrollImports.reduce((s, pi) => s + pi.entries.reduce((ss: number, pe: any) => ss + pe.grossSalary * (pi.fringeBenefitRate ?? fringeRate), 0), 0);
  const sbcPayroll = payrollImports.reduce((s, pi) => s + pi.entries.reduce((ss: number, pe: any) => ss + (pe.sbcAmount ?? 0), 0), 0);
  const fullyLoadedPayroll = grossPayroll + fringePayroll + sbcPayroll;
  const accountedForPayroll = totalCapitalized + totalExpensed + totalAdjustment;
  const payrollDelta = fullyLoadedPayroll - accountedForPayroll;
  const capAuditTrailAmount = journalEntries.filter((e) => e.entryType === "CAPITALIZATION").reduce((s, e) => s + e.auditTrails.reduce((ss: number, t: any) => ss + (t.allocatedAmount ?? 0), 0), 0);
  const capTrailDelta = totalCapitalized - capAuditTrailAmount;
  lines.push("");
  lines.push(`═══ TIE-OUT RECONCILIATION ═══`);
  lines.push("Check,Amount A,Amount B,Δ (A − B),Pass");
  lines.push(["Fully Loaded Payroll vs Cap + Exp + Adj", money(fullyLoadedPayroll), money(accountedForPayroll), money(payrollDelta), Math.abs(payrollDelta) < 1 ? "PASS" : "REVIEW"].join(","));
  lines.push(["Capitalization JE total vs Audit Trail total", money(totalCapitalized), money(capAuditTrailAmount), money(capTrailDelta), Math.abs(capTrailDelta) < 1 ? "PASS" : "REVIEW"].join(","));

  // S4 — rules snapshot
  lines.push("");
  lines.push(`═══ CLASSIFICATION RULES SNAPSHOT (priority order, first match wins) ═══`);
  lines.push("Priority,Issue Type,Project Status,Capitalizable,Action");
  for (const r of ec.rules) lines.push([r.priority, r.issueType, r.projectStatus, r.projectCapitalizable === null ? "Any" : r.projectCapitalizable ? "Yes" : "No", r.action].join(","));

  // S5 — journal entries
  lines.push("");
  lines.push(`═══ JOURNAL ENTRIES (${journalEntries.length}) ═══`);
  lines.push("Entry Type,Project,Epic Key,Project Status,Debit Account,Credit Account,Amount,Mgmt Authorized,Probable to Complete,Tickets,Developers");
  const entriesByType = new Map<string, any[]>();
  for (const e of journalEntries) { const arr = entriesByType.get(e.entryType) ?? []; arr.push(e); entriesByType.set(e.entryType, arr); }
  for (const t of ["CAPITALIZATION", "EXPENSE_BUG", "EXPENSE_TASK", "EXPENSE", "ADJUSTMENT", "AMORTIZATION"]) {
    const arr = entriesByType.get(t);
    if (!arr || arr.length === 0) continue;
    let typeSubtotal = 0;
    for (const entry of arr) {
      const devNames = new Set(entry.auditTrails.map((at: any) => at.developerName));
      lines.push([entry.entryType, esc(entry.project?.name ?? "Period Adjustment"), entry.project?.epicKey ?? "", entry.project?.status ?? "", entry.debitAccount, entry.creditAccount, money(entry.amount), entry.project ? (entry.project.mgmtAuthorized ? "Yes" : "No") : "N/A", entry.project ? (entry.project.probableToComplete ? "Yes" : "No") : "N/A", entry.auditTrails.length, devNames.size].join(","));
      typeSubtotal += entry.amount;
    }
    lines.push(pad([`SUBTOTAL — ${t}`, "", "", "", "", "", money(typeSubtotal), "", "", "", ""], 11));
  }
  lines.push(pad(["GRAND TOTAL", "", "", "", "", "", money(grandTotal), "", "", "", ""], 11));

  // S6 — account activity
  const accountActivity = new Map<string, { debit: number; credit: number }>();
  for (const e of journalEntries) {
    if (!accountActivity.has(e.debitAccount)) accountActivity.set(e.debitAccount, { debit: 0, credit: 0 });
    if (!accountActivity.has(e.creditAccount)) accountActivity.set(e.creditAccount, { debit: 0, credit: 0 });
    accountActivity.get(e.debitAccount)!.debit += e.amount;
    accountActivity.get(e.creditAccount)!.credit += e.amount;
  }
  let totalDebits = 0, totalCredits = 0;
  lines.push("");
  lines.push(`═══ ACCOUNT ACTIVITY (debits / credits per account — should balance) ═══`);
  lines.push("Account,Debits,Credits,Net (DR − CR)");
  for (const [account, agg] of Array.from(accountActivity.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    totalDebits += agg.debit; totalCredits += agg.credit;
    lines.push([esc(account), money(agg.debit), money(agg.credit), money(agg.debit - agg.credit)].join(","));
  }
  lines.push(["TOTAL", money(totalDebits), money(totalCredits), money(totalDebits - totalCredits)].join(","));
  lines.push(`,,,${Math.abs(totalDebits - totalCredits) < 0.01 ? "BOOKS BALANCE ✓" : "OUT OF BALANCE — review"}`);

  // S7 — capitalization audit trail
  lines.push("");
  const capEntries = journalEntries.filter((e) => e.entryType === "CAPITALIZATION");
  lines.push(`═══ CAPITALIZATION AUDIT TRAIL (${capEntries.reduce((s, e) => s + e.auditTrails.length, 0)} ticket allocations) ═══`);
  lines.push("Project,Epic Key,Developer,Ticket ID,Issue Type,Story Points,Allocated Amount,Resolution Date");
  let capAllAudit = 0;
  for (const entry of capEntries) {
    let entrySubtotal = 0;
    for (const at of entry.auditTrails as any[]) {
      entrySubtotal += at.allocatedAmount ?? 0;
      lines.push([esc(entry.project?.name ?? "—"), entry.project?.epicKey ?? "", esc(at.developerName), at.ticketId, at.jiraTicket.issueType, at.jiraTicket.storyPoints, money(at.allocatedAmount), isoDate(at.jiraTicket.resolutionDate)].join(","));
    }
    if (entry.auditTrails.length > 0) lines.push(pad([`SUBTOTAL — ${entry.project?.name ?? "Period Adjustment"}`, "", "", "", "", "", money(entrySubtotal), ""], 8));
    capAllAudit += entrySubtotal;
  }
  lines.push(pad(["GRAND TOTAL — Capitalization Audit Trail", "", "", "", "", "", money(capAllAudit), ""], 8));

  // S8 — expense audit trail
  const expEntries = journalEntries.filter((e) => ["EXPENSE_BUG", "EXPENSE_TASK", "EXPENSE"].includes(e.entryType));
  const totalExpAuditRows = expEntries.reduce((s, e) => s + e.auditTrails.length, 0);
  if (totalExpAuditRows > 0) {
    lines.push("");
    lines.push(`═══ EXPENSE AUDIT TRAIL (${totalExpAuditRows} ticket allocations) ═══`);
    lines.push("Bucket,Project,Epic Key,Developer,Ticket ID,Issue Type,Story Points,Allocated Amount");
    let expAllAudit = 0;
    for (const entry of expEntries) {
      let entrySubtotal = 0;
      for (const at of entry.auditTrails as any[]) {
        entrySubtotal += at.allocatedAmount ?? 0;
        lines.push([entry.entryType, esc(entry.project?.name ?? "Unallocated"), entry.project?.epicKey ?? "", esc(at.developerName), at.ticketId, at.jiraTicket.issueType, at.jiraTicket.storyPoints, money(at.allocatedAmount)].join(","));
      }
      if (entry.auditTrails.length > 0) lines.push(pad([`SUBTOTAL — ${entry.entryType} ${entry.project?.name ?? "Unallocated"}`, "", "", "", "", "", "", money(entrySubtotal)], 8));
      expAllAudit += entrySubtotal;
    }
    lines.push(pad(["GRAND TOTAL — Expense Audit Trail", "", "", "", "", "", "", money(expAllAudit)], 8));
  }

  // S9 — amortization detail
  // "Period Charge" is the amount the close engine actually BOOKED for the
  // ticket this period (its audit row under this period's AMORTIZATION
  // entries) — the schedule columns are analytic context. The old version
  // summed level monthlyAmortization (nonzero even for fully-amortized
  // tickets, wrong in stub months) and excluded legacy entries, so its own
  // tie-out flagged REVIEW on correct books.
  const periodAmortJEs = journalEntries.filter((e: any) => e.entryType === "AMORTIZATION");
  const bookedChargeByTicket = new Map<string, number>();
  for (const e of periodAmortJEs) for (const at of e.auditTrails as any[]) {
    bookedChargeByTicket.set(at.jiraTicketId, (bookedChargeByTicket.get(at.jiraTicketId) || 0) + (at.allocatedAmount ?? 0));
  }
  const legacyAmortInPeriod = periodAmortJEs
    .filter((e: any) => String(e.description ?? "").includes("(legacy asset)"))
    .reduce((s: number, e: any) => s + e.amount, 0);
  lines.push("");
  lines.push(`═══ AMORTIZATION DETAIL — ${monthLabel} ═══`);
  lines.push("Project,Epic Key,Ticket ID,Issue Type,Cost Basis,Useful Life (mo),Months Elapsed,Period Charge,Accumulated (sched.),Net Book Value,Resolution Date");
  const projectAmortTotals = new Map<string, any>();
  for (const t of amortTickets) {
    const a = calculateTicketAmortization(t.allocatedAmount, t.amortizationMonths ?? ec.defaultAmortLife, new Date(t.resolutionDate), asOfDate);
    const periodCharge = bookedChargeByTicket.get(t.id) || 0;
    const pid = t.projectId || "__noproj__";
    if (!projectAmortTotals.has(pid)) projectAmortTotals.set(pid, { name: t.project?.name ?? "—", epic: t.project?.epicKey ?? "", charge: 0, accumulated: 0, nbv: 0, basis: 0, tickets: 0 });
    const agg = projectAmortTotals.get(pid)!;
    agg.charge += periodCharge; agg.accumulated += a.totalAmortization; agg.nbv += a.nbv; agg.basis += t.allocatedAmount; agg.tickets += 1;
    lines.push([esc(t.project?.name ?? "—"), t.project?.epicKey ?? "", t.ticketId, t.issueType, money(t.allocatedAmount), t.amortizationMonths ?? ec.defaultAmortLife, a.monthsElapsed, money(periodCharge), money(a.totalAmortization), money(a.nbv), isoDate(t.resolutionDate)].join(","));
  }
  let amortBasisGrand = 0, amortChargeGrand = 0, amortAccumGrand = 0, amortNbvGrand = 0;
  for (const [, agg] of projectAmortTotals) {
    amortBasisGrand += agg.basis; amortChargeGrand += agg.charge; amortAccumGrand += agg.accumulated; amortNbvGrand += agg.nbv;
    lines.push(pad([`SUBTOTAL — ${agg.name} (${agg.tickets} ticket${agg.tickets === 1 ? "" : "s"})`, agg.epic, "", "", money(agg.basis), "", "", money(agg.charge), money(agg.accumulated), money(agg.nbv), ""], 11));
  }
  if (legacyAmortInPeriod > 0) {
    amortChargeGrand += legacyAmortInPeriod;
    lines.push(pad(["SUBTOTAL — Legacy assets (project-level entries)", "", "", "", "", "", "", money(legacyAmortInPeriod), "", "", ""], 11));
  }
  lines.push(pad(["GRAND TOTAL — Amortization", "", "", "", money(amortBasisGrand), "", "", money(amortChargeGrand), money(amortAccumGrand), money(amortNbvGrand), ""], 11));
  const amortDelta = amortChargeGrand - totalAmortization;
  lines.push(pad([`TIE-OUT — Δ vs AMORTIZATION journal entries: ${money(amortDelta)} (${Math.abs(amortDelta) < 1 ? "PASS" : "REVIEW"})`, "", "", "", "", "", "", "", "", "", ""], 11));

  // S10 — payroll register
  lines.push("");
  const totalPayrollEntries = payrollImports.reduce((s, pi) => s + pi.entries.length, 0);
  const uniqueDevs = new Set<string>();
  for (const pi of payrollImports) for (const pe of pi.entries) uniqueDevs.add(pe.developer.id);
  lines.push(`═══ PAYROLL REGISTER (${totalPayrollEntries} entries · ${uniqueDevs.size} developers) ═══`);
  lines.push("Pay Date,Label,Developer,Email,Gross Salary,SBC Amount,Fringe Rate,Fringe Amount,Loaded Cost");
  let grandGross = 0, grandSbc = 0, grandFringe = 0, grandLoaded = 0;
  for (const pi of payrollImports) {
    let impGross = 0, impSbc = 0, impFringe = 0, impLoaded = 0;
    for (const pe of pi.entries) {
      const fr = pi.fringeBenefitRate ?? fringeRate;
      const fringeAmt = pe.grossSalary * fr;
      const loaded = pe.grossSalary + fringeAmt + (pe.sbcAmount ?? 0);
      impGross += pe.grossSalary; impSbc += pe.sbcAmount ?? 0; impFringe += fringeAmt; impLoaded += loaded;
      lines.push([isoDate(pi.payDate), esc(pi.label), esc(pe.developer.name), pe.developer.email, money(pe.grossSalary), money(pe.sbcAmount), (fr * 100).toFixed(2) + "%", money(fringeAmt), money(loaded)].join(","));
    }
    lines.push(pad([`SUBTOTAL — ${pi.label} (${pi.entries.length} entries)`, "", "", "", money(impGross), money(impSbc), "", money(impFringe), money(impLoaded)], 9));
    grandGross += impGross; grandSbc += impSbc; grandFringe += impFringe; grandLoaded += impLoaded;
  }
  lines.push(pad(["GRAND TOTAL — Payroll", "", "", "", money(grandGross), money(grandSbc), "", money(grandFringe), money(grandLoaded)], 9));

  // S11 — developer cost allocation
  const payrollByDevName = new Map<string, number>(), payrollGrossByDevName = new Map<string, number>(), payrollSbcByDevName = new Map<string, number>();
  for (const pi of payrollImports) {
    const fr = pi.fringeBenefitRate ?? fringeRate;
    for (const pe of pi.entries) {
      const loaded = pe.grossSalary + pe.grossSalary * fr + (pe.sbcAmount ?? 0);
      payrollByDevName.set(pe.developer.name, (payrollByDevName.get(pe.developer.name) || 0) + loaded);
      payrollGrossByDevName.set(pe.developer.name, (payrollGrossByDevName.get(pe.developer.name) || 0) + pe.grossSalary);
      payrollSbcByDevName.set(pe.developer.name, (payrollSbcByDevName.get(pe.developer.name) || 0) + (pe.sbcAmount ?? 0));
    }
  }
  const capByDev = new Map<string, number>(), expByDev = new Map<string, number>();
  for (const e of journalEntries) {
    const target = e.entryType === "CAPITALIZATION" ? capByDev : ["EXPENSE_BUG", "EXPENSE_TASK", "EXPENSE"].includes(e.entryType) ? expByDev : null;
    if (!target) continue;
    for (const at of e.auditTrails) target.set(at.developerName, (target.get(at.developerName) || 0) + (at.allocatedAmount ?? 0));
  }
  const sortedDevs = Array.from(new Set([...payrollByDevName.keys(), ...capByDev.keys(), ...expByDev.keys()])).sort((a, b) => a.localeCompare(b));
  lines.push("");
  lines.push(`═══ DEVELOPER COST ALLOCATION (payroll → cap/expense bridge) ═══`);
  lines.push("Developer,Gross Salary,SBC,Fully Loaded Payroll,Capitalized,Expensed,Cap+Exp,Δ vs Loaded");
  let dGross = 0, dSbc = 0, dLoaded = 0, dCap = 0, dExp = 0;
  for (const name of sortedDevs) {
    const gross = payrollGrossByDevName.get(name) || 0, sbc = payrollSbcByDevName.get(name) || 0, loaded = payrollByDevName.get(name) || 0, cap = capByDev.get(name) || 0, exp = expByDev.get(name) || 0;
    dGross += gross; dSbc += sbc; dLoaded += loaded; dCap += cap; dExp += exp;
    lines.push([esc(name), money(gross), money(sbc), money(loaded), money(cap), money(exp), money(cap + exp), money(loaded - (cap + exp))].join(","));
  }
  lines.push(["GRAND TOTAL", money(dGross), money(dSbc), money(dLoaded), money(dCap), money(dExp), money(dCap + dExp), money(dLoaded - (dCap + dExp))].join(","));
  lines.push(`,,,,,,,Note: Δ ≠ 0 expected — overhead/meeting time goes to ADJUSTMENT (${money(totalAdjustment)})`);

  // S12 — tickets imported during period
  lines.push("");
  lines.push(`═══ TICKETS IMPORTED DURING PERIOD (${ticketsWorked.length}) ═══`);
  lines.push("Ticket ID,Epic Key,Project,Project Status,Issue Type,Summary,Story Points,Applied SP,Assignee,Status,Resolution Date,Classification (current rules)");
  const appliedSP = (t: any) => (t.storyPoints > 0 ? t.storyPoints : t.issueType.toUpperCase() === "BUG" ? bugSpFallback : otherSpFallback);
  const ticketTypeAgg = new Map<string, { count: number; sp: number; appliedSp: number }>();
  for (const t of ticketsWorked) {
    const type = (t.issueType || "UNKNOWN").toUpperCase();
    if (!ticketTypeAgg.has(type)) ticketTypeAgg.set(type, { count: 0, sp: 0, appliedSp: 0 });
    const agg = ticketTypeAgg.get(type)!;
    agg.count += 1; agg.sp += t.storyPoints || 0; agg.appliedSp += appliedSP(t);
    const klass = classifyTicketFull(ec, t, t.project);
    const rd = t.resolutionDate ? new Date(t.resolutionDate) : null;
    const isResolved = !!rd && rd >= periodStart && rd <= periodEndDate;
    lines.push([t.ticketId, t.epicKey, esc(t.project?.name || ""), t.project?.status || "", t.issueType, esc(t.summary), t.storyPoints, appliedSP(t), esc(t.assigneeId || ""), isResolved ? "RESOLVED IN PERIOD" : "OPEN", isoDate(t.resolutionDate), klass].join(","));
  }
  let totalTicketCount = 0, totalSp = 0, totalAppliedSp = 0;
  for (const [type, agg] of Array.from(ticketTypeAgg.entries()).sort()) {
    totalTicketCount += agg.count; totalSp += agg.sp; totalAppliedSp += agg.appliedSp;
    lines.push(pad([`SUBTOTAL — ${type}`, `${agg.count} tickets`, "", "", "", "", agg.sp, agg.appliedSp, "", "", "", ""], 12));
  }
  lines.push(pad(["GRAND TOTAL", `${totalTicketCount} tickets`, "", "", "", "", totalSp, totalAppliedSp, "", "", "", ""], 12));

  // S13 — active projects amortization schedule
  lines.push("");
  lines.push(`═══ ACTIVE PROJECTS — CUMULATIVE AMORTIZATION SCHEDULE (${projects.length} projects) ═══`);
  lines.push("Project,Epic Key,Status,Capitalizable,Mgmt Auth,Probable to Complete,Launch Date,Useful Life (mo),Accumulated Cost,Starting Balance,Starting Amort,Monthly Charge,Total Amortization,Net Book Value,Months Elapsed");
  let pAccum = 0, pStartBal = 0, pStartAmort = 0, pMonthly = 0, pTotalAmort = 0, pNbv = 0;
  for (const p of projects) {
    const a = calculateAmortization(p.accumulatedCost ?? 0, p.startingBalance ?? 0, p.startingAmortization ?? 0, p.amortizationMonths ?? ec.defaultAmortLife, p.launchDate ? new Date(p.launchDate) : null, periodEndDate);
    pAccum += p.accumulatedCost ?? 0; pStartBal += p.startingBalance ?? 0; pStartAmort += p.startingAmortization ?? 0; pMonthly += a.monthlyAmortization; pTotalAmort += a.totalAmortization; pNbv += a.netBookValue;
    lines.push([esc(p.name), p.epicKey, p.status, p.isCapitalizable ? "Yes" : "No", p.mgmtAuthorized ? "Yes" : "No", p.probableToComplete ? "Yes" : "No", isoDate(p.launchDate), p.amortizationMonths ?? ec.defaultAmortLife, money(p.accumulatedCost), money(p.startingBalance), money(p.startingAmortization), money(a.monthlyAmortization), money(a.totalAmortization), money(a.netBookValue), a.monthsElapsed].join(","));
  }
  lines.push(pad(["GRAND TOTAL", "", "", "", "", "", "", "", money(pAccum), money(pStartBal), money(pStartAmort), money(pMonthly), money(pTotalAmort), money(pNbv), ""], 15));

  // S14 — amortization overrides
  const projectsWithOverrides = projects.filter((p) => p.amortOverrides.length > 0);
  if (projectsWithOverrides.length > 0) {
    lines.push("");
    lines.push(`═══ AMORTIZATION OVERRIDES ═══`);
    lines.push("Project,Epic Key,Month,Year,Override Charge");
    let ovTotal = 0;
    for (const p of projectsWithOverrides) for (const ov of p.amortOverrides) { ovTotal += ov.charge; lines.push([esc(p.name), p.epicKey, MONTH_NAMES[ov.month - 1], ov.year, money(ov.charge)].join(",")); }
    lines.push(["GRAND TOTAL", "", "", "", money(ovTotal)].join(","));
  }

  lines.push("");
  lines.push(`═══ END OF EXPORT ═══`);
  lines.push(`Generated by No Cap audit export · ${exportedAt}`);

  return { __csv: lines.join("\n"), __filename: `master-export-${MONTH_NAMES[month - 1]}-${year}.csv` };
}
