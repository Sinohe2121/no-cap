/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Period-close engine — ported from the 723-line POST in
 * src/app/api/accounting/route.ts. Generates CAPITALIZATION / EXPENSE_BUG /
 * EXPENSE_TASK / ADJUSTMENT / AMORTIZATION journal entries + audit trails for a
 * period, and updates period + project + ticket rollups.
 *
 * Reuses the cost engine + classification + amortization helpers from the
 * period-costs Lambda's calc.ts. Prisma atomic `increment`/`decrement` and
 * `$transaction` become explicit read-modify-write loops (DynamoDB has neither).
 *
 * Concurrency: regeneration is reverse-then-recreate with no transaction, so
 * closePeriod takes a GENERATING status lock on the period (plus the Lambda's
 * reservedConcurrentExecutions=1 cap) — a second call while one is running gets
 * a 409 instead of double-booking the ledger.
 *
 * Amortization: each ticket's charge is (straight-line schedule through this
 * period) − (amortization already BOOKED for the ticket in other periods'
 * journal entries). Skipped close months therefore self-heal in the next close
 * instead of losing a month of amortization forever, and re-closing an old
 * month never double-charges. A ticket amortizes off its BOOKED allocatedAmount
 * regardless of how today's classification rules would treat it — booked assets
 * don't silently stop amortizing when a project is retired or rules change
 * (write-offs are an explicit decision, surfaced by audit anomalies).
 */
import {
  calculatePeriodCosts,
  classifyTicketFull,
  isTicketActiveInPeriod,
  formatPeriodLabel,
  calculateTicketAmortization,
  calculateAmortization,
  type CapRule,
} from "../period-costs/calc";

const ACCOUNTS = {
  WIP_SOFTWARE: "WIP — Software Assets",
  ACCUMULATED_AMORT: "Accumulated Amortization — Software",
  RD_SALARIES: "R&D Salaries / Payroll Expense",
  RD_EXPENSE_SOFTWARE: "R&D Expense — Software",
  AMORTIZATION_EXPENSE: "Amortization Expense",
  ACCRUED_PAYROLL: "Accrued Payroll / Cash",
  OVERHEAD_PAYROLL: "Payroll Expense — Overhead / Meetings",
};
const ENTRY_TYPES = {
  CAPITALIZATION: "CAPITALIZATION", EXPENSE_BUG: "EXPENSE_BUG", EXPENSE_TASK: "EXPENSE_TASK",
  ADJUSTMENT: "ADJUSTMENT", AMORTIZATION: "AMORTIZATION",
};
const UNALLOCATED_KEY = "__UNALLOCATED__";
/** Stale-lock takeover window — far above the Lambda's max runtime. */
const GENERATING_LOCK_MS = 15 * 60 * 1000;

/** Round to cents at every write boundary — raw float accumulation drifts and
 *  eventually breaks exact tie-outs between entries and rollups. */
const cents = (n: number): number => Math.round(n * 100) / 100;

async function listAll(model: any, options: Record<string, any> = {}): Promise<any[]> {
  const out: any[] = [];
  let nextToken: string | null | undefined = undefined;
  do {
    const res: any = await model.list({ ...options, nextToken, limit: 1000 });
    if (res?.data) out.push(...res.data);
    nextToken = res?.nextToken;
  } while (nextToken);
  return out;
}

/** Run fn over items in parallel chunks of `size`. Sequential per-row writes
 *  for 1000+-ticket periods blow AppSync's hard 30s resolver cap. */
async function inChunks<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}
async function configVal(client: any, key: string): Promise<string | null> {
  // Paginated filtered read — `limit: 1` + filter is broken on DynamoDB (limit
  // caps rows SCANNED before the filter), which made the close engine silently
  // ignore admin-configured rules/threshold/amortization life.
  return (await listAll(client.models.GlobalConfig, { filter: { key: { eq: key } } }))[0]?.value ?? null;
}
async function loadRules(client: any): Promise<CapRule[]> {
  const v = await configVal(client, "classification_rules");
  if (!v) return DEFAULT_RULES;
  try { const p = JSON.parse(v); if (Array.isArray(p) && p.length) return [...p].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0)); } catch { /* */ }
  return DEFAULT_RULES;
}
async function loadCapStatuses(client: any): Promise<string[]> {
  const v = await configVal(client, "CAPITALIZABLE_STATUSES");
  if (!v) return ["DEV", "LIVE"];
  try { const p = JSON.parse(v); if (Array.isArray(p)) return p.map((s) => String(s).toUpperCase()).filter((s) => ["PLANNING", "DEV", "LIVE", "RETIRED"].includes(s)); } catch { /* */ }
  return ["DEV", "LIVE"];
}
const DEFAULT_RULES: CapRule[] = [
  { priority: 1, issueType: "BUG", projectStatus: "ANY", projectCapitalizable: null, action: "EXPENSE" },
  { priority: 2, issueType: "STORY", projectStatus: "ANY", projectCapitalizable: true, action: "CAPITALIZE" },
  { priority: 3, issueType: "ANY", projectStatus: "ANY", projectCapitalizable: null, action: "EXPENSE" },
];

/**
 * Close-control actions (review / lock / reopen) with maker-checker:
 *  - REVIEW requires generated entries and a reviewer DIFFERENT from the
 *    generator (the second pair of eyes).
 *  - LOCK requires a completed review. The locker may be the generator —
 *    the reviewer already provided the independent check.
 *  - REOPEN clears the lock and the review (the period must be re-reviewed
 *    after any change). Regeneration also clears the review.
 * Every action appends an immutable ControlEvent.
 */
export async function controlPeriod(client: any, action: string, month: number, year: number, actor: string): Promise<any> {
  const m = client.models;
  const period = (await listAll(m.AccountingPeriod, { filter: { and: [{ month: { eq: month } }, { year: { eq: year } }] } }))[0] ?? null;
  if (!period) return { __status: 404, error: "Period not found — generate journal entries first." };
  const act = String(action || "").toUpperCase();
  const now = new Date().toISOString();
  const log = async (detail: string) => { await m.ControlEvent.create({ action: act, actor, detail, periodId: period.id }); };

  if (act === "REVIEW") {
    if (!period.generatedAt) return { __status: 409, error: "Nothing to review — generate journal entries first." };
    if (period.status === "CLOSED") return { __status: 409, error: "Period is locked — reopen it before re-reviewing." };
    if (period.generatedBy && period.generatedBy === actor) {
      return { __status: 403, error: `Maker-checker: entries were generated by ${actor}; a different user must review them.` };
    }
    await m.AccountingPeriod.update({ id: period.id, reviewedBy: actor, reviewedAt: now });
    await log(`Reviewed entries generated by ${period.generatedBy ?? "unknown"} at ${period.generatedAt ?? "?"}`);
    return { ok: true, action: act, reviewedBy: actor, reviewedAt: now };
  }
  if (act === "LOCK") {
    if (period.status === "CLOSED") return { __status: 409, error: "Period is already locked." };
    if (!period.reviewedAt) return { __status: 409, error: "Review required before locking — a second user must review the generated entries." };
    await m.AccountingPeriod.update({ id: period.id, status: "CLOSED", lockedBy: actor, lockedAt: now });
    await log(`Locked after review by ${period.reviewedBy ?? "unknown"}`);
    return { ok: true, action: act, status: "CLOSED", lockedBy: actor, lockedAt: now };
  }
  if (act === "REOPEN") {
    if (period.status !== "CLOSED") return { __status: 409, error: "Period is not locked." };
    await m.AccountingPeriod.update({ id: period.id, status: "OPEN", lockedBy: null, lockedAt: null, reviewedBy: null, reviewedAt: null });
    await log(`Reopened (was locked by ${period.lockedBy ?? "unknown"} at ${period.lockedAt ?? "?"}) — review cleared, re-review required before re-locking`);
    return { ok: true, action: act, status: "OPEN" };
  }
  return { __status: 400, error: `Unknown control action: ${action}` };
}

export async function closePeriod(client: any, month: number, year: number, actor = "unknown"): Promise<any> {
  const m = client.models;
  // Paginated filtered read. A `limit: 1` + filter lookup missed the existing
  // period once the table grew, creating a DUPLICATE AccountingPeriod: the
  // reversal pass then reversed nothing (prior JEs hang off the first period)
  // and the CLOSED lock below never fired — silent double-booking.
  let period = (await listAll(m.AccountingPeriod, { filter: { and: [{ month: { eq: month } }, { year: { eq: year } }] } }))[0] ?? null;
  if (period?.status === "CLOSED") throw Object.assign(new Error("Period is closed. Reopen it before generating entries."), { status: 409 });
  if (period?.status === "GENERATING") {
    const lockAge = Date.now() - new Date(period.updatedAt ?? 0).getTime();
    if (lockAge < GENERATING_LOCK_MS) {
      return { __status: 409, error: "generation_in_progress", message: "Journal-entry generation is already running for this period. Wait for it to finish before retrying." };
    }
    // Stale lock (a prior run died) — take it over.
  }

  // Readiness gate: need payroll + active tickets for the period.
  const startDate = new Date(year, month - 1, 1);
  const endDate = new Date(year, month, 0, 23, 59, 59);
  const periodLabelGuess = formatPeriodLabel(month, year);
  const allImports = await listAll(m.PayrollImport);
  const payrollCount = allImports.filter((i: any) => { const d = new Date(i.payDate); return d >= startDate && d <= endDate; }).length;
  const allTicketsRaw = await listAll(m.JiraTicket);
  const ticketActive = (t: any, label: string) => isTicketActiveInPeriod({ importPeriod: t.importPeriod ?? null, resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null }, label);
  const ticketCount = allTicketsRaw.filter((t: any) => ticketActive(t, periodLabelGuess)).length;
  const missing: string[] = [];
  if (payrollCount === 0) missing.push("payroll");
  if (ticketCount === 0) missing.push("tickets");
  if (missing.length > 0) {
    const human = missing.length === 2 ? "payroll and Jira tickets" : missing[0] === "payroll" ? "payroll" : "Jira tickets";
    return { __status: 409, error: "period_not_ready", missing, message: `Period not ready — ${human} have not been imported for ${year}-${String(month).padStart(2, "0")}. Import them in the wizard's earlier steps before generating entries.` };
  }

  // Acquire the GENERATING lock (create the period holding it if missing).
  if (!period) {
    period = (await m.AccountingPeriod.create({ month, year, status: "GENERATING" })).data;
  } else {
    await m.AccountingPeriod.update({ id: period.id, status: "GENERATING" });
  }

  try {
    return await generate(client, m, { month, year, period, actor, startDate, endDate, allImports, allTicketsRaw, ticketActive });
  } catch (err) {
    // Best-effort lock release — leave the period usable after a crash.
    try { await m.AccountingPeriod.update({ id: period.id, status: "OPEN" }); } catch { /* keep original error */ }
    throw err;
  }
}

async function generate(
  client: any,
  m: any,
  ctx: { month: number; year: number; period: any; actor: string; startDate: Date; endDate: Date; allImports: any[]; allTicketsRaw: any[]; ticketActive: (t: any, label: string) => boolean },
): Promise<any> {
  const { month, year, period, actor, startDate, endDate, allImports, allTicketsRaw, ticketActive } = ctx;

  // ── Reverse prior generation ──
  // All JEs are loaded once: the current period's (to reverse + delete) and the
  // other periods' AMORTIZATION entries (the booked-to-date amortization base).
  const allJEs = await listAll(m.JournalEntry);
  const periodJEs = allJEs.filter((e: any) => e.periodId === period.id);
  const existingCap = periodJEs.filter((e: any) => e.entryType === ENTRY_TYPES.CAPITALIZATION);
  // reverse project accumulatedCost
  const decrements: Record<string, number> = {};
  for (const e of existingCap) if (e.projectId) decrements[e.projectId] = (decrements[e.projectId] || 0) + e.amount;
  for (const [pid, amt] of Object.entries(decrements)) {
    const proj = (await m.Project.get({ id: pid })).data;
    if (proj) await m.Project.update({ id: pid, accumulatedCost: cents(Math.max(0, (proj.accumulatedCost ?? 0) - amt)) });
  }
  // reverse ticket allocatedAmount via the cap entries' audit trails
  const allAudits = await listAll(m.AuditTrail);
  const periodJEIds = new Set(periodJEs.map((e: any) => e.id));
  const capJEIds = new Set(existingCap.map((e: any) => e.id));
  const ticketReversal: Record<string, number> = {};
  for (const at of allAudits) if (capJEIds.has(at.journalEntryId)) ticketReversal[at.jiraTicketId] = (ticketReversal[at.jiraTicketId] || 0) + at.allocatedAmount;
  await inChunks(Object.entries(ticketReversal), 40, async ([tid, amt]) => {
    const t = (await m.JiraTicket.get({ id: tid })).data;
    if (!t) return;
    const newAmount = cents(Math.max(0, (t.allocatedAmount || 0) - amt));
    await m.JiraTicket.update({ id: tid, allocatedAmount: newAmount, ...(newAmount <= 0 ? { firstCapitalizedDate: null } : {}) });
  });
  // delete prior audit trails + journal entries for the period
  const periodAudits = allAudits.filter((at: any) => periodJEIds.has(at.journalEntryId));
  await inChunks(periodAudits, 40, async (at: any) => { await m.AuditTrail.delete({ id: at.id }); });
  await inChunks(periodJEs, 40, async (e: any) => { await m.JournalEntry.delete({ id: e.id }); });

  // ── STEP 1: developer-level costs ──
  const costResults = await calculatePeriodCosts(client, month, year);
  let totalCapitalized = 0, totalExpensedBugs = 0, totalExpensedTasks = 0, totalAdjustment = 0, totalFullyLoadedPayroll = 0;
  const projectCaps: Record<string, number> = {}, projectBugExps: Record<string, number> = {}, projectTaskExps: Record<string, number> = {};
  for (const r of costResults) {
    if (!isFinite(r.loadedCost) || !isFinite(r.netCost)) continue;
    totalCapitalized += r.allocatedAmount;
    totalFullyLoadedPayroll += r.loadedCost;
    totalAdjustment += r.meetingAdjustment;
    for (const p of r.projectBreakdown) {
      if (p.amount <= 0 || !isFinite(p.amount)) continue;
      if (p.isCapitalizable) projectCaps[p.projectId] = (projectCaps[p.projectId] || 0) + p.amount;
      else {
        if (p.bugAmount > 0 && isFinite(p.bugAmount)) projectBugExps[p.projectId] = (projectBugExps[p.projectId] || 0) + p.bugAmount;
        if (p.taskAmount > 0 && isFinite(p.taskAmount)) projectTaskExps[p.projectId] = (projectTaskExps[p.projectId] || 0) + p.taskAmount;
      }
    }
  }

  const allProjectIds = Array.from(new Set([...Object.keys(projectCaps), ...Object.keys(projectBugExps), ...Object.keys(projectTaskExps)].filter((id) => id !== UNALLOCATED_KEY)));
  const allProjects = await listAll(m.Project);
  const projectMap = new Map(allProjects.map((p: any) => [p.id, p]));
  const projectNameMap = new Map(allProjects.map((p: any) => [p.id, p.name]));
  const rules = await loadRules(client);
  const capitalizableStatuses = await loadCapStatuses(client);
  // Same standard the allocation engine applied — classification re-derivations
  // below MUST match calculatePeriodCosts (including the ASU 2025-06 gates) or
  // audit trails disagree with the journal entries they substantiate.
  const accountingStandard = (await configVal(client, "ACCOUNTING_STANDARD")) || "ASC_350_40";
  const classify = (t: any, proj: any) => classifyTicketFull(rules, t, proj, capitalizableStatuses, accountingStandard);
  // Logic Matrix variables (admin → accounting standard):
  //  • CAPITALIZATION_THRESHOLD — minimum period capitalizable cost per project;
  //    below it the amount is EXPENSED instead (0 = gate off).
  //  • DEFAULT_AMORTIZATION_LIFE — fallback amortization months wherever a
  //    project/ticket has no explicit value.
  const capThreshold = parseFloat((await configVal(client, "CAPITALIZATION_THRESHOLD")) ?? "0") || 0;
  const defaultAmortLife = parseInt((await configVal(client, "DEFAULT_AMORTIZATION_LIFE")) ?? "36", 10) || 36;
  const projectAmortMap = new Map(allProjects.map((p: any) => [p.id, p.amortizationMonths ?? defaultAmortLife]));

  const periodLabel = allImports.filter((i: any) => { const d = new Date(i.payDate); return d >= startDate && d <= endDate; })[0]?.label ?? formatPeriodLabel(month, year);
  const periodTickets = allTicketsRaw.filter((t: any) => t.projectId && allProjectIds.includes(t.projectId) && ticketActive(t, periodLabel));
  const ticketLookup = new Map<string, any[]>();
  for (const t of periodTickets) { const key = `${t.projectId}::${t.assigneeId}`; const arr = ticketLookup.get(key) ?? []; arr.push(t); ticketLookup.set(key, arr); }
  const bugSpFallback = parseFloat((await configVal(client, "BUG_SP_FALLBACK")) ?? "1") || 1;
  const otherSpFallback = parseFloat((await configVal(client, "OTHER_SP_FALLBACK")) ?? "1") || 1;
  const appliedSP = (t: any) => (t.storyPoints > 0 ? t.storyPoints : (t.issueType || "").toUpperCase() === "BUG" ? bugSpFallback : otherSpFallback);

  // ── STEP 2: capitalization entries ──
  // Audit-trail rows are COLLECTED here and bulk-created in parallel chunks
  // after all JEs exist — one row per ticket per JE, the dominant write volume
  // (sequential creates for a 1500+-ticket period alone exceed the 30s cap).
  const pendingAudits: any[] = [];
  const ticketUpdates: { id: string; allocation: number; amortMonths: number; firstCap: boolean }[] = [];
  const projInc: Record<string, number> = {};
  for (const [projectId, amount] of Object.entries(projectCaps)) {
    if (projectId === UNALLOCATED_KEY) continue;
    // CAPITALIZATION_THRESHOLD gate: a project whose capitalizable cost for the
    // period is under the configured minimum is EXPENSED instead — proper
    // expense JE with the same per-ticket audit trails, but no WIP rollup, no
    // ticket allocation, and no amortization clock.
    const belowThreshold = capThreshold > 0 && amount < capThreshold;
    const entry = (await m.JournalEntry.create(
      belowThreshold
        ? { entryType: ENTRY_TYPES.EXPENSE_TASK, debitAccount: ACCOUNTS.RD_EXPENSE_SOFTWARE, creditAccount: ACCOUNTS.ACCRUED_PAYROLL, amount: cents(amount), description: `Below capitalization threshold ($${capThreshold}) — ${projectNameMap.get(projectId) ?? projectId}`, periodId: period.id, projectId, createdBy: actor }
        : { entryType: ENTRY_TYPES.CAPITALIZATION, debitAccount: ACCOUNTS.WIP_SOFTWARE, creditAccount: ACCOUNTS.RD_SALARIES, amount: cents(amount), description: `Capitalize ${projectNameMap.get(projectId) ?? projectId} development costs`, periodId: period.id, projectId, createdBy: actor },
    )).data;
    for (const r of costResults) {
      const proj = r.projectBreakdown.find((p) => p.projectId === projectId && p.isCapitalizable && p.amount > 0);
      if (!proj) continue;
      const capProject = projectMap.get(projectId) ?? null;
      const capTickets = (ticketLookup.get(`${projectId}::${r.developerId}`) ?? []).filter((t) => classify(t, capProject) === "CAPITALIZE");
      const localPoints = capTickets.reduce((s, t) => s + appliedSP(t), 0);
      for (const ticket of capTickets) {
        const alloc = cents(localPoints > 0 ? proj.amount * (appliedSP(ticket) / localPoints) : 0);
        pendingAudits.push({ journalEntryId: entry.id, jiraTicketId: ticket.id, developerName: r.developerName, ticketId: ticket.ticketId, allocatedAmount: alloc });
        if (!belowThreshold) ticketUpdates.push({ id: ticket.id, allocation: alloc, amortMonths: projectAmortMap.get(projectId) ?? defaultAmortLife, firstCap: !ticket.firstCapitalizedDate });
      }
    }
    if (belowThreshold) {
      totalCapitalized -= amount;
      totalExpensedTasks += amount;
    } else {
      projInc[projectId] = (projInc[projectId] || 0) + amount;
    }
  }
  // apply ticket + project rollups (read-modify-write, parallel chunks)
  await inChunks(ticketUpdates, 40, async (u) => {
    const t = (await m.JiraTicket.get({ id: u.id })).data;
    if (!t) return;
    await m.JiraTicket.update({ id: u.id, allocatedAmount: cents((t.allocatedAmount || 0) + u.allocation), amortizationMonths: u.amortMonths, ...(u.firstCap ? { firstCapitalizedDate: startDate.toISOString() } : {}) });
  });
  await inChunks(Object.entries(projInc), 10, async ([pid, amt]) => {
    const proj = (await m.Project.get({ id: pid })).data;
    if (proj) await m.Project.update({ id: pid, accumulatedCost: cents((proj.accumulatedCost ?? 0) + amt) });
  });

  // ── STEP 3: expense entries ──
  for (const [projectId, amount] of Object.entries(projectBugExps)) {
    if (amount <= 0 || projectId === UNALLOCATED_KEY) continue;
    totalExpensedBugs += amount;
    const entry = (await m.JournalEntry.create({ entryType: ENTRY_TYPES.EXPENSE_BUG, debitAccount: ACCOUNTS.RD_EXPENSE_SOFTWARE, creditAccount: ACCOUNTS.ACCRUED_PAYROLL, amount: cents(amount), description: `Bug/defect costs — ${projectNameMap.get(projectId) ?? projectId}`, periodId: period.id, projectId, createdBy: actor })).data;
    for (const r of costResults) {
      const proj = r.projectBreakdown.find((p) => p.projectId === projectId && !p.isCapitalizable && p.bugAmount > 0);
      if (!proj) continue;
      // Only tickets that were actually classified EXPENSE belong on an expense
      // entry's audit trail — the engine's bugAmount covers exactly these. (A
      // bare issueType filter would also catch bugs a custom rule capitalizes.)
      const expProject = projectMap.get(projectId) ?? null;
      const bugTickets = (ticketLookup.get(`${projectId}::${r.developerId}`) ?? [])
        .filter((t) => (t.issueType || "").toUpperCase() === "BUG" && classify(t, expProject) === "EXPENSE");
      const pts = bugTickets.reduce((s, t) => s + appliedSP(t), 0);
      for (const ticket of bugTickets) pendingAudits.push({ journalEntryId: entry.id, jiraTicketId: ticket.id, developerName: r.developerName, ticketId: ticket.ticketId, allocatedAmount: cents(pts > 0 ? proj.bugAmount * (appliedSP(ticket) / pts) : 0) });
    }
  }
  for (const [projectId, amount] of Object.entries(projectTaskExps)) {
    if (amount <= 0) continue;
    const isUnalloc = projectId === UNALLOCATED_KEY;
    totalExpensedTasks += amount;
    const entry = (await m.JournalEntry.create({ entryType: ENTRY_TYPES.EXPENSE_TASK, debitAccount: ACCOUNTS.RD_EXPENSE_SOFTWARE, creditAccount: ACCOUNTS.ACCRUED_PAYROLL, amount: cents(amount), description: isUnalloc ? "Unallocated labor — developers with no ticket assignments" : `Task/overhead costs — ${projectNameMap.get(projectId) ?? projectId}`, periodId: period.id, projectId: isUnalloc ? null : projectId, createdBy: actor })).data;
    if (!isUnalloc) {
      for (const r of costResults) {
        const proj = r.projectBreakdown.find((p) => p.projectId === projectId && !p.isCapitalizable && p.taskAmount > 0);
        if (!proj) continue;
        // Restrict to tickets classified EXPENSE — the old issueType!=="BUG"
        // filter also swept in the developer's CAPITALIZED stories on the same
        // project, spreading expense dollars over capitalized tickets in the
        // audit trail.
        const expProject = projectMap.get(projectId) ?? null;
        const taskTickets = (ticketLookup.get(`${projectId}::${r.developerId}`) ?? [])
          .filter((t) => (t.issueType || "").toUpperCase() !== "BUG" && classify(t, expProject) === "EXPENSE");
        const pts = taskTickets.reduce((s, t) => s + appliedSP(t), 0);
        for (const ticket of taskTickets) pendingAudits.push({ journalEntryId: entry.id, jiraTicketId: ticket.id, developerName: r.developerName, ticketId: ticket.ticketId, allocatedAmount: cents(pts > 0 ? proj.taskAmount * (appliedSP(ticket) / pts) : 0) });
      }
    }
  }
  if (totalAdjustment > 0) await m.JournalEntry.create({ entryType: ENTRY_TYPES.ADJUSTMENT, debitAccount: ACCOUNTS.OVERHEAD_PAYROLL, creditAccount: ACCOUNTS.ACCRUED_PAYROLL, amount: cents(totalAdjustment), description: `Meeting-time / overhead adjustment — ${year}-${String(month).padStart(2, "0")}`, periodId: period.id, projectId: null, createdBy: actor });

  // ── STEP 4: ticket-level amortization (booked-schedule reconciliation) ──
  // Amortization already booked per ticket in OTHER periods = sum of that
  // ticket's audit rows under AMORTIZATION entries (this period's were deleted
  // in the reversal pass above, so a regenerate never double-counts itself).
  const priorAmortJEIds = new Set(
    allJEs.filter((e: any) => e.entryType === ENTRY_TYPES.AMORTIZATION && e.periodId !== period.id).map((e: any) => e.id),
  );
  const bookedAmortByTicket: Record<string, number> = {};
  for (const at of allAudits) {
    if (priorAmortJEIds.has(at.journalEntryId)) {
      bookedAmortByTicket[at.jiraTicketId] = (bookedAmortByTicket[at.jiraTicketId] || 0) + at.allocatedAmount;
    }
  }

  let totalAmortization = 0;
  const asOfDate = new Date(year, month - 1, 15);
  // Booked assets amortize, full stop — re-running today's classification here
  // made previously-capitalized tickets silently STOP amortizing (stranding
  // NBV forever) whenever a project was retired or rules changed.
  const amortTickets = allTicketsRaw
    .filter((t: any) => (t.allocatedAmount || 0) > 0 && t.resolutionDate && new Date(t.resolutionDate) < startDate)
    .map((t: any) => ({ ...t, project: t.projectId ? projectMap.get(t.projectId) ?? null : null }));
  const projectAmortCharges: Record<string, { amount: number; projectName: string; ticketDetails: any[] }> = {};
  for (const ticket of amortTickets) {
    const sched = calculateTicketAmortization(ticket.allocatedAmount, ticket.amortizationMonths ?? defaultAmortLife, new Date(ticket.resolutionDate), asOfDate);
    const booked = bookedAmortByTicket[ticket.id] || 0;
    // Charge = scheduled-through-this-period minus already-booked: a skipped
    // close month is caught up here, and over-booked history charges nothing.
    const charge = cents(Math.max(0, Math.min(sched.totalAmortization, ticket.allocatedAmount) - booked));
    if (charge > 0.005) {
      const pid = ticket.projectId || "unknown";
      projectAmortCharges[pid] ??= { amount: 0, projectName: ticket.project?.name || pid, ticketDetails: [] };
      projectAmortCharges[pid].amount += charge;
      projectAmortCharges[pid].ticketDetails.push({ ticketDbId: ticket.id, ticketId: ticket.ticketId, monthlyAmort: charge });
      totalAmortization += charge;
    }
  }
  for (const [projectId, { amount, projectName, ticketDetails }] of Object.entries(projectAmortCharges)) {
    if (amount <= 0) continue;
    const entry = (await m.JournalEntry.create({ entryType: ENTRY_TYPES.AMORTIZATION, debitAccount: ACCOUNTS.AMORTIZATION_EXPENSE, creditAccount: ACCOUNTS.ACCUMULATED_AMORT, amount: cents(amount), description: `Monthly amortization for ${projectName} (ticket-level)`, periodId: period.id, projectId, createdBy: actor })).data;
    for (const td of ticketDetails) pendingAudits.push({ journalEntryId: entry.id, jiraTicketId: td.ticketDbId, developerName: "Amortization", ticketId: td.ticketId, allocatedAmount: td.monthlyAmort });
  }

  // Bulk-create ALL collected audit-trail rows in parallel chunks.
  await inChunks(pendingAudits, 40, async (row) => { await m.AuditTrail.create(row); });

  // ── STEP 5: legacy project-level amortization (startingBalance layer) ──
  // The legacy opening balance amortizes as its own layer, independent of the
  // ticket-level charges above (the old code skipped it entirely whenever the
  // project had any ticket charge, under-amortizing every mixed project), and
  // off the LEGACY basis only (passing accumulatedCost in re-levelized the
  // schedule every period and double-counted the ticket layer).
  const legacyProjects = allProjects.filter((p: any) => (p.startingBalance ?? 0) > 0 && p.launchDate && (p.amortizationMonths ?? 0) > 0);
  for (const project of legacyProjects) {
    const sched = calculateAmortization(0, project.startingBalance ?? 0, project.startingAmortization ?? 0, project.amortizationMonths ?? defaultAmortLife, new Date(project.launchDate), asOfDate);
    // Already-booked legacy charges live in prior periods' legacy JEs (tagged
    // in the description; legacy entries carry no per-ticket audit rows).
    const bookedLegacy = allJEs
      .filter((e: any) => e.entryType === ENTRY_TYPES.AMORTIZATION && e.periodId !== period.id && e.projectId === project.id && String(e.description ?? "").includes("(legacy asset)"))
      .reduce((s: number, e: any) => s + e.amount, 0);
    const remaining = Math.max(0, (project.startingBalance ?? 0) - (project.startingAmortization ?? 0) - bookedLegacy);
    const charge = cents(Math.min(Math.max(0, sched.totalAmortization - (project.startingAmortization ?? 0) - bookedLegacy), remaining));
    if (charge > 0.005) {
      totalAmortization += charge;
      await m.JournalEntry.create({ entryType: ENTRY_TYPES.AMORTIZATION, debitAccount: ACCOUNTS.AMORTIZATION_EXPENSE, creditAccount: ACCOUNTS.ACCUMULATED_AMORT, amount: charge, description: `Monthly amortization for ${project.name} (legacy asset)`, periodId: period.id, projectId: project.id, createdBy: actor });
    }
  }

  const totalExpensed = totalExpensedBugs + totalExpensedTasks;
  const controlDelta = totalFullyLoadedPayroll - (totalCapitalized + totalExpensedBugs + totalExpensedTasks + totalAdjustment);
  // Final update releases the GENERATING lock and persists the control totals
  // (so the tie-out banner survives reloads) + actor attribution.
  await m.AccountingPeriod.update({
    id: period.id,
    status: "OPEN",
    totalCapitalized: cents(totalCapitalized),
    totalExpensed: cents(totalExpensed),
    totalAmortization: cents(totalAmortization),
    totalFullyLoadedPayroll: cents(totalFullyLoadedPayroll),
    controlDelta: cents(controlDelta),
    totalExpensedBugs: cents(totalExpensedBugs),
    totalExpensedTasks: cents(totalExpensedTasks),
    totalAdjustment: cents(totalAdjustment),
    generatedBy: actor,
    generatedAt: new Date().toISOString(),
    // Regeneration invalidates any prior review — the reviewed entries no
    // longer exist.
    reviewedBy: null,
    reviewedAt: null,
  });
  await m.ControlEvent.create({
    action: "GENERATE",
    actor,
    detail: `Generated ${pendingAudits.length}-trail entry set: cap ${cents(totalCapitalized)}, exp ${cents(totalExpensed)}, amort ${cents(totalAmortization)}, control Δ ${cents(controlDelta)}`,
    periodId: period.id,
  });

  const newEntries = await listAll(m.JournalEntry, { filter: { periodId: { eq: period.id } } });
  return {
    message: "Journal entries generated",
    totalCapitalized, totalExpensed, totalExpensedBugs, totalExpensedTasks, totalAdjustment, totalAmortization, totalFullyLoadedPayroll, controlDelta,
    entries: newEntries
      .sort((a, b) => String(a.entryType).localeCompare(String(b.entryType)))
      .map((e) => ({ entryType: e.entryType, amount: e.amount, projectName: projectNameMap.get(e.projectId) || (e.entryType === ENTRY_TYPES.ADJUSTMENT ? "Period Adjustment" : "Unknown"), projectId: e.projectId, description: e.description })),
  };
}
