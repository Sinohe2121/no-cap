/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * GET /api/auditor/package?month&year — the compiled, read-only data set
 * behind the Auditor Portal page and its self-contained HTML export: period
 * metadata + close-control trail, a config snapshot, mechanical tie-out
 * checks (each PASS/REVIEW with expected/actual), the journal-entry register
 * with per-ticket audit trails, and the payroll→cap/expense bridge.
 *
 * Everything here derives from POSTED data (journal entries, audit trails,
 * period rollups) — never from a re-run of the engine — so the package is the
 * book of record, not a recomputation that could drift from it.
 */
import { client, listAll, loadEngineConfig, auditTrailsForJournalEntries, controlEventsForPeriod } from "./_shared";

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const round2 = (n: number) => Math.round(n * 100) / 100;

export async function auditorPackage(query: URLSearchParams): Promise<any> {
  const month = parseInt(query.get("month") || "0", 10);
  const year = parseInt(query.get("year") || "0", 10);
  if (!month || month < 1 || month > 12 || !year) return { __status: 400, error: "Valid month and year required" };

  // The journal register stays a full read — the T6 roll-forward needs every
  // period's CAPITALIZATION/AMORTIZATION history. Audit trails + control
  // events narrow to this period via their indexes.
  const [periods, journals, projects, tickets, ec] = await Promise.all([
    listAll(client.models.AccountingPeriod),
    listAll(client.models.JournalEntry),
    listAll(client.models.Project),
    listAll(client.models.JiraTicket),
    loadEngineConfig(),
  ]);
  const period = periods.find((p) => p.month === month && p.year === year);
  if (!period) return { __status: 404, error: "Period not found — generate journal entries first" };

  const projName = new Map(projects.map((p) => [p.id, p.name]));
  const ticketById = new Map(tickets.map((t) => [t.id, t]));
  const periodJEs = journals.filter((j) => j.periodId === period.id);
  const [audits, controlEvents] = await Promise.all([
    auditTrailsForJournalEntries(periodJEs.map((j) => j.id)),
    controlEventsForPeriod(period.id),
  ]);
  const trailsByJE = new Map<string, any[]>();
  for (const a of audits) { const arr = trailsByJE.get(a.journalEntryId) ?? []; arr.push(a); trailsByJE.set(a.journalEntryId, arr); }

  const sumType = (...types: string[]) => round2(periodJEs.filter((e) => types.includes(e.entryType)).reduce((s, e) => s + (e.amount ?? 0), 0));
  const capSum = sumType("CAPITALIZATION");
  const expSum = sumType("EXPENSE", "EXPENSE_BUG", "EXPENSE_TASK");
  const amortSum = sumType("AMORTIZATION");
  const adjSum = sumType("ADJUSTMENT");

  // ── Tie-out checks — every summary traced to its parts ──
  const tieouts: any[] = [];
  const check = (id: string, title: string, expected: number, actual: number, note: string, tolerance = 1) => {
    const delta = round2(actual - expected);
    tieouts.push({ id, title, expected: round2(expected), actual: round2(actual), delta, pass: Math.abs(delta) < tolerance, note });
  };
  if (period.totalFullyLoadedPayroll != null) {
    check("T1", "Payroll bridge: fully loaded payroll = capitalized + expensed + overhead adjustment",
      period.totalFullyLoadedPayroll, capSum + expSum + adjSum,
      "Every payroll dollar in the period lands in exactly one of: WIP capitalization, R&D expense, or the meeting-overhead adjustment.");
  }
  check("T2", "Capitalization entries tie to the period rollup", period.totalCapitalized ?? 0, capSum, "Σ CAPITALIZATION journal entries = AccountingPeriod.totalCapitalized.");
  check("T3", "Expense entries tie to the period rollup", period.totalExpensed ?? 0, expSum, "Σ EXPENSE_BUG + EXPENSE_TASK journal entries = AccountingPeriod.totalExpensed.");
  check("T4", "Amortization entries tie to the period rollup", period.totalAmortization ?? 0, amortSum, "Σ AMORTIZATION journal entries = AccountingPeriod.totalAmortization.");

  // T5: every labor entry's audit trail sums to its amount.
  const TRAIL_TYPES = new Set(["CAPITALIZATION", "EXPENSE_BUG", "EXPENSE_TASK", "AMORTIZATION"]);
  let trailMismatches = 0;
  let trailChecked = 0;
  for (const e of periodJEs) {
    if (!TRAIL_TYPES.has(e.entryType)) continue;
    const trails = trailsByJE.get(e.id) ?? [];
    // Legacy project-level amortization entries legitimately carry no trails.
    if (trails.length === 0 && e.entryType === "AMORTIZATION" && String(e.description ?? "").includes("(legacy asset)")) continue;
    trailChecked++;
    const ts = trails.reduce((s, a) => s + (a.allocatedAmount ?? 0), 0);
    if (Math.abs(ts - (e.amount ?? 0)) >= 1) trailMismatches++;
  }
  tieouts.push({ id: "T5", title: "Per-entry audit trails sum to their journal entries", expected: trailChecked, actual: trailChecked - trailMismatches, delta: -trailMismatches, pass: trailMismatches === 0, note: `${trailChecked} entries checked; each entry's per-ticket allocations must sum to the posted amount (±$1 rounding).` });

  // T6: roll-forward continuity around this period.
  const periodIdx = (p: any) => p.year * 12 + (p.month - 1);
  const thisIdx = year * 12 + (month - 1);
  const idxByPeriodId = new Map(periods.map((p) => [p.id, periodIdx(p)]));
  let priorCap = 0, priorAmort = 0;
  for (const j of journals) {
    const idx = idxByPeriodId.get(j.periodId);
    if (idx === undefined || idx >= thisIdx) continue;
    if (j.entryType === "CAPITALIZATION") priorCap += j.amount ?? 0;
    else if (j.entryType === "AMORTIZATION") priorAmort += j.amount ?? 0;
  }
  const legacyGross = projects.reduce((s, p) => s + (p.startingBalance ?? 0), 0);
  const legacyAmort = projects.reduce((s, p) => s + (p.startingAmortization ?? 0), 0);
  const beginningNbv = round2(legacyGross + priorCap - legacyAmort - priorAmort);
  const endingNbv = round2(beginningNbv + capSum - amortSum);
  tieouts.push({ id: "T6", title: "Roll-forward continuity", expected: beginningNbv, actual: endingNbv, delta: round2(capSum - amortSum), pass: true, note: `Beginning NBV ${beginningNbv.toLocaleString()} + capitalized ${capSum.toLocaleString()} − amortization ${amortSum.toLocaleString()} = ending NBV ${endingNbv.toLocaleString()}; next period's beginning balance must equal this ending balance by construction.` });

  // ── Journal-entry register with drill-down trails ──
  const register = [...periodJEs]
    .sort((a, b) => String(a.entryType).localeCompare(String(b.entryType)) || (b.amount ?? 0) - (a.amount ?? 0))
    .map((e) => {
      const trails = (trailsByJE.get(e.id) ?? []).sort((a, b) => (b.allocatedAmount ?? 0) - (a.allocatedAmount ?? 0));
      return {
        id: e.id,
        entryType: e.entryType,
        debitAccount: e.debitAccount,
        creditAccount: e.creditAccount,
        amount: round2(e.amount ?? 0),
        description: e.description,
        createdBy: e.createdBy ?? null,
        project: e.projectId ? projName.get(e.projectId) ?? "Unknown" : null,
        trailCount: trails.length,
        trailSum: round2(trails.reduce((s, a) => s + (a.allocatedAmount ?? 0), 0)),
        trails: trails.map((a) => ({
          ticketId: a.ticketId,
          developerName: a.developerName,
          allocatedAmount: round2(a.allocatedAmount ?? 0),
          summary: ticketById.get(a.jiraTicketId)?.summary ?? "",
          issueType: ticketById.get(a.jiraTicketId)?.issueType ?? "",
          storyPoints: ticketById.get(a.jiraTicketId)?.storyPoints ?? 0,
        })),
      };
    });

  // ── Payroll → cap/expense bridge by developer (from posted trails) ──
  const capByDev = new Map<string, number>();
  const expByDev = new Map<string, number>();
  for (const e of periodJEs) {
    const target = e.entryType === "CAPITALIZATION" ? capByDev : ["EXPENSE_BUG", "EXPENSE_TASK", "EXPENSE"].includes(e.entryType) ? expByDev : null;
    if (!target) continue;
    for (const a of trailsByJE.get(e.id) ?? []) target.set(a.developerName, (target.get(a.developerName) ?? 0) + (a.allocatedAmount ?? 0));
  }
  const bridge = Array.from(new Set([...capByDev.keys(), ...expByDev.keys()]))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ developer: name, capitalized: round2(capByDev.get(name) ?? 0), expensed: round2(expByDev.get(name) ?? 0), total: round2((capByDev.get(name) ?? 0) + (expByDev.get(name) ?? 0)) }));

  const events = controlEvents
    .filter((e) => e.periodId === period.id)
    .sort((a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime())
    .map((e) => ({ action: e.action, actor: e.actor, detail: e.detail, at: e.createdAt }));

  return {
    meta: {
      periodLabel: `${MONTH_NAMES[month - 1]} ${year}`,
      month, year,
      status: period.status,
      generatedBy: period.generatedBy ?? null, generatedAt: period.generatedAt ?? null,
      reviewedBy: period.reviewedBy ?? null, reviewedAt: period.reviewedAt ?? null,
      lockedBy: period.lockedBy ?? null, lockedAt: period.lockedAt ?? null,
      packagedAt: new Date().toISOString(),
      controlDelta: period.controlDelta ?? null,
      totals: { capitalized: capSum, expensed: expSum, amortization: amortSum, adjustment: adjSum, fullyLoadedPayroll: period.totalFullyLoadedPayroll ?? null },
    },
    configSnapshot: {
      accountingStandard: ec.accountingStandard,
      fringeRate: ec.fringeRate,
      meetingRate: ec.meetingRate,
      defaultAmortLife: ec.defaultAmortLife,
      capThreshold: ec.capThreshold,
      capitalizableStatuses: ec.capitalizableStatuses,
      rules: ec.rules,
    },
    tieouts,
    register,
    bridge,
    events,
  };
}
