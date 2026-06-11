/**
 * Shared client-side helpers for the /api adapter endpoint handlers
 * (src/lib/api/*). These reproduce the data-access + period logic the old
 * Next.js routes had, running in the browser against the Amplify Data client.
 */
import { client } from "@/client";

/* eslint-disable @typescript-eslint/no-explicit-any */

export { client };

/** Paginate an Amplify model .list() to completion. */
export async function listAll(model: any, options: Record<string, any> = {}): Promise<any[]> {
  const out: any[] = [];
  let nextToken: string | null | undefined = undefined;
  do {
    const res: any = await model.list({ ...options, nextToken, limit: 1000 });
    if (res?.data) out.push(...res.data);
    nextToken = res?.nextToken;
  } while (nextToken);
  return out;
}

// ── GlobalConfig read-through cache ──
// Config keys are read by nearly every handler (loadEngineConfig alone backs
// 10+ routes), and each uncached read is a full GlobalConfig table scan. One
// page load used to repeat that scan per handler. Cache the whole table (it's
// tiny) behind a short TTL; the fetch adapter invalidates around every /api
// mutation so write paths always see fresh rows.
const CONFIG_CACHE_TTL_MS = 30_000;
let configCache: { promise: Promise<any[]>; ts: number } | null = null;

async function allGlobalConfig(): Promise<any[]> {
  if (!configCache || Date.now() - configCache.ts > CONFIG_CACHE_TTL_MS) {
    const promise = listAll(client.models.GlobalConfig);
    configCache = { promise, ts: Date.now() };
    promise.catch(() => {
      if (configCache?.promise === promise) configCache = null;
    });
  }
  return configCache.promise;
}

export function invalidateConfigCache(): void {
  configCache = null;
}

/**
 * Find a single GlobalConfig row by its unique `key`.
 *
 * Do NOT use `.list({ filter: { key: { eq } }, limit: 1 })` for this: DynamoDB
 * applies `limit` to the number of rows SCANNED *before* the filter runs, so
 * `limit: 1` reads only the first row in the table and returns empty (plus an
 * ignored nextToken) whenever the target isn't that row. Reading through the
 * full-table cache paginates to completion, so the match is always found.
 */
export async function findGlobalConfig(key: string): Promise<any | null> {
  const rows = await allGlobalConfig();
  return rows.find((r) => r.key === key) ?? null;
}

export async function configValue(key: string): Promise<string | null> {
  return (await findGlobalConfig(key))?.value ?? null;
}

// ── Secondary-index reads ──
// The schema defines GSIs (journalEntriesByPeriodId, auditTrailsByJournalEntryId,
// controlEventsByPeriodId) but the handlers historically full-table-scanned and
// filtered client-side. These helpers use the generated index query when the
// client exposes it (a true DynamoDB Query — round trips scale with MATCHING
// rows) and fall back to a server-side filtered scan otherwise, so they can
// never return worse results than the old code.

const warnedFallbacks = new Set<string>();
function warnIndexFallback(queryName: string): void {
  if (warnedFallbacks.has(queryName)) return;
  warnedFallbacks.add(queryName);
  console.warn(`[api] index query ${queryName} unavailable — falling back to table scan`);
}

/** Page a generated Gen-2 index query to completion; null if unavailable/incompatible. */
async function tryIndexQuery(model: any, queryName: string, args: Record<string, any>): Promise<any[] | null> {
  const fn = model?.[queryName];
  if (typeof fn !== "function") {
    warnIndexFallback(queryName);
    return null;
  }
  try {
    const out: any[] = [];
    let nextToken: string | null | undefined = undefined;
    do {
      const res: any = await fn(args, { nextToken, limit: 1000 });
      if (res?.errors?.length) {
        warnIndexFallback(queryName);
        return null;
      }
      if (res?.data) out.push(...res.data);
      nextToken = res?.nextToken;
    } while (nextToken);
    return out;
  } catch {
    warnIndexFallback(queryName);
    return null;
  }
}

/** All JournalEntry rows for one period. */
export async function journalEntriesForPeriod(periodId: string): Promise<any[]> {
  return (await tryIndexQuery(client.models.JournalEntry, "listJournalEntryByPeriodId", { periodId }))
    ?? listAll(client.models.JournalEntry, { filter: { periodId: { eq: periodId } } });
}

/** All ControlEvent rows for one period. */
export async function controlEventsForPeriod(periodId: string): Promise<any[]> {
  return (await tryIndexQuery(client.models.ControlEvent, "listControlEventByPeriodId", { periodId }))
    ?? listAll(client.models.ControlEvent, { filter: { periodId: { eq: periodId } } });
}

/** AuditTrail rows for a set of journal entries (parallel per-entry index
 *  queries; one filtered scan as the fallback). */
export async function auditTrailsForJournalEntries(jeIds: string[]): Promise<any[]> {
  if (jeIds.length === 0) return [];
  const model = client.models.AuditTrail;
  // Probe one entry before fanning out, so an unusable index query costs one
  // call (not jeIds.length failed calls followed by the scan anyway).
  const first = await tryIndexQuery(model, "listAuditTrailByJournalEntryId", { journalEntryId: jeIds[0] });
  if (first !== null) {
    const rest = await Promise.all(
      jeIds.slice(1).map((id) => tryIndexQuery(model, "listAuditTrailByJournalEntryId", { journalEntryId: id })),
    );
    if (rest.every((r) => r !== null)) return [first, ...(rest as any[][])].flat();
  }
  const idSet = new Set(jeIds);
  const all = await listAll(model);
  return all.filter((a: any) => idSet.has(a.journalEntryId));
}

export const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

export function formatPeriodLabel(month: number, year: number): string {
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

export function parsePeriodLabel(label: string): { year: number; month: number } | null {
  const m = label.match(/^(\w+)\s+(\d{4})$/);
  if (!m) return null;
  const idx = MONTH_NAMES.findIndex((x) => x === m[1]);
  if (idx < 0) return null;
  const year = parseInt(m[2], 10);
  if (!Number.isFinite(year)) return null;
  return { year, month: idx + 1 };
}

/** Matches src/lib/periodTickets.isTicketActiveInPeriod. */
export function isTicketActiveInPeriod(
  ticket: { importPeriod: string | null; resolutionDate: Date | null },
  label: string,
): boolean {
  if (!ticket.importPeriod) return false;
  const target = parsePeriodLabel(label);
  const tp = parsePeriodLabel(ticket.importPeriod);
  if (!target || !tp) return ticket.importPeriod === label;
  if (tp.year > target.year) return false;
  if (tp.year === target.year && tp.month > target.month) return false;
  if (!ticket.resolutionDate) return true;
  return ticket.resolutionDate >= new Date(target.year, target.month - 1, 1);
}

export async function loadCapitalizableStatuses(): Promise<string[]> {
  const value = await configValue("CAPITALIZABLE_STATUSES");
  const ALL = ["PLANNING", "DEV", "LIVE", "RETIRED"];
  if (!value) return ["DEV", "LIVE"];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.map((s) => String(s).toUpperCase()).filter((s) => ALL.includes(s));
  } catch {
    /* fall through */
  }
  return ["DEV", "LIVE"];
}

/** Enumerate period labels from (targetYear - lookback) Jan through target month/year. */
export function periodLabelsThrough(targetYear: number, targetMonth: number, lookbackYears = 10): string[] {
  const labels: string[] = [];
  for (let y = targetYear - lookbackYears; y <= targetYear; y++) {
    const monthCap = y === targetYear ? targetMonth : 12;
    for (let m = 1; m <= monthCap; m++) labels.push(formatPeriodLabel(m, y));
  }
  return labels;
}

/** Payroll labels that ALSO have a Jira ticket import (qualifying periods).
 *  Pass already-fetched imports/tickets when the caller has them — most pages
 *  fetch both tables anyway, and this used to re-scan them a second time. */
export async function getQualifyingPeriodLabels(prefetchedImports?: any[], prefetchedTickets?: any[]): Promise<Set<string>> {
  const [imports, tickets] = await Promise.all([
    prefetchedImports ?? listAll(client.models.PayrollImport),
    prefetchedTickets ?? listAll(client.models.JiraTicket),
  ]);
  const ticketLabels = new Set(tickets.map((t) => t.importPeriod).filter(Boolean));
  const out = new Set<string>();
  for (const imp of imports) if (ticketLabels.has(imp.label)) out.add(imp.label);
  return out;
}

export const computeLoadedCost = (salary: number, fringeRate: number, sbc: number): number =>
  salary + salary * fringeRate + sbc;

// ── AWSJSON model-field helpers ──
// a.json() fields map to AppSync's AWSJSON scalar: writes must send a JSON
// *string* (a raw object → "Variable 'X' has an invalid value"), and reads may
// come back as either a parsed value or a string depending on client/path.

/** Serialize a value for writing INTO an a.json() model field. */
export const toAWSJSON = (v: any): any =>
  v === undefined || v === null ? v : typeof v === "string" ? v : JSON.stringify(v);

/** Normalize a value read FROM an a.json() model field (parse if string). */
export const jsonField = (v: any): any => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

// ── Classification (ported from src/lib/classification.ts) ──
export interface CapRule { priority: number; issueType: string; projectStatus: string; projectCapitalizable: boolean | null; action: string }
const DEFAULT_RULES: CapRule[] = [
  { priority: 1, issueType: "BUG", projectStatus: "ANY", projectCapitalizable: null, action: "EXPENSE" },
  { priority: 2, issueType: "STORY", projectStatus: "ANY", projectCapitalizable: true, action: "CAPITALIZE" },
  { priority: 3, issueType: "ANY", projectStatus: "ANY", projectCapitalizable: null, action: "EXPENSE" },
];

export async function loadClassificationRules(): Promise<CapRule[]> {
  const value = await configValue("classification_rules");
  if (!value) return DEFAULT_RULES;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length > 0) return [...parsed].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
  } catch { /* fall through */ }
  return DEFAULT_RULES;
}

/**
 * One-stop engine configuration — the SAME values the period-costs/period-close
 * Lambdas read. Every frontend recomputation must use this instead of
 * hardcoding defaults (0.25/0.28 fringe drift, 36-month lives, STORY-only
 * rules) so previews tie to posted entries.
 */
export interface EngineConfig {
  fringeRate: number;
  meetingRate: number;
  bugSpFallback: number;
  otherSpFallback: number;
  defaultAmortLife: number;
  capThreshold: number;
  accountingStandard: string;
  rules: CapRule[];
  capitalizableStatuses: string[];
}

export async function loadEngineConfig(): Promise<EngineConfig> {
  const rows = await allGlobalConfig();
  const cfg: Record<string, string> = {};
  for (const row of rows) cfg[row.key] = row.value;
  const parseRules = (): CapRule[] => {
    if (!cfg.classification_rules) return DEFAULT_RULES;
    try {
      const parsed = JSON.parse(cfg.classification_rules);
      if (Array.isArray(parsed) && parsed.length > 0) return [...parsed].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
    } catch { /* fall through */ }
    return DEFAULT_RULES;
  };
  const parseStatuses = (): string[] => {
    const ALL = ["PLANNING", "DEV", "LIVE", "RETIRED"];
    if (!cfg.CAPITALIZABLE_STATUSES) return ["DEV", "LIVE"];
    try {
      const parsed = JSON.parse(cfg.CAPITALIZABLE_STATUSES);
      if (Array.isArray(parsed)) return parsed.map((s) => String(s).toUpperCase()).filter((s) => ALL.includes(s));
    } catch { /* fall through */ }
    return ["DEV", "LIVE"];
  };
  return {
    fringeRate: cfg.FRINGE_BENEFIT_RATE ? parseFloat(cfg.FRINGE_BENEFIT_RATE) : 0.25,
    meetingRate: cfg.MEETING_TIME_RATE ? parseFloat(cfg.MEETING_TIME_RATE) : 0,
    bugSpFallback: parseFloat(cfg.BUG_SP_FALLBACK ?? "1") || 1,
    otherSpFallback: parseFloat(cfg.OTHER_SP_FALLBACK ?? "1") || 1,
    defaultAmortLife: parseInt(cfg.DEFAULT_AMORTIZATION_LIFE ?? "36", 10) || 36,
    capThreshold: parseFloat(cfg.CAPITALIZATION_THRESHOLD ?? "0") || 0,
    accountingStandard: cfg.ACCOUNTING_STANDARD || "ASC_350_40",
    rules: parseRules(),
    capitalizableStatuses: parseStatuses(),
  };
}

/** Mirror of the engine's classifyTicketFull (rules + status gate + ASU
 *  2025-06 gates) — what posted entries actually used. */
export function classifyTicketFull(
  ec: EngineConfig,
  ticket: { issueType: string },
  project: { status: string; isCapitalizable: boolean; mgmtAuthorized?: boolean | null; probableToComplete?: boolean | null } | null,
): "CAPITALIZE" | "EXPENSE" {
  let decision = classifyTicket(ec.rules, ticket, project, ec.capitalizableStatuses);
  if (decision === "CAPITALIZE" && ec.accountingStandard === "ASU_2025_06" && project) {
    if (!((project.mgmtAuthorized ?? false) === true) || !((project.probableToComplete ?? false) === true)) decision = "EXPENSE";
  }
  return decision;
}

/** Engine-identical applied story points (zero-point tickets get fallbacks). */
export const makeAppliedSP = (ec: EngineConfig) => (t: { storyPoints: number; issueType: string }): number =>
  t.storyPoints > 0 ? t.storyPoints : (t.issueType || "").toUpperCase() === "BUG" ? ec.bugSpFallback : ec.otherSpFallback;

export function classifyTicket(rules: CapRule[], ticket: { issueType: string }, project: { status: string; isCapitalizable: boolean } | null, capitalizableStatuses?: readonly string[]): "CAPITALIZE" | "EXPENSE" {
  if (!project) return "EXPENSE";
  const ticketType = (ticket.issueType || "").toUpperCase();
  const projStatus = (project.status || "").toUpperCase();
  const projCap = !!project.isCapitalizable;
  let decision: "CAPITALIZE" | "EXPENSE" = "EXPENSE";
  for (const rule of rules) {
    const rt = (rule.issueType || "ANY").toUpperCase();
    const rs = (rule.projectStatus || "ANY").toUpperCase();
    if (rt !== "ANY" && rt !== ticketType) continue;
    if (rs !== "ANY" && rs !== projStatus) continue;
    if (rule.projectCapitalizable !== null && rule.projectCapitalizable !== projCap) continue;
    decision = rule.action === "CAPITALIZE" ? "CAPITALIZE" : "EXPENSE";
    break;
  }
  if (decision === "CAPITALIZE" && capitalizableStatuses && !capitalizableStatuses.map((s) => s.toUpperCase()).includes(projStatus)) return "EXPENSE";
  return decision;
}

/** Ticket-level straight-line amortization (ported from src/lib/calculations.ts). */
export function calculateTicketAmortization(
  allocatedAmount: number, amortizationMonths: number, resolutionDate: Date, asOfDate: Date,
): { monthlyAmortization: number; totalAmortization: number; nbv: number; monthsElapsed: number; currentPeriodCharge: number } {
  if (allocatedAmount <= 0 || amortizationMonths <= 0) return { monthlyAmortization: 0, totalAmortization: 0, nbv: 0, monthsElapsed: 0, currentPeriodCharge: 0 };
  const amortStart = new Date(resolutionDate.getFullYear(), resolutionDate.getMonth() + 1, 1);
  if (asOfDate < amortStart) return { monthlyAmortization: 0, totalAmortization: 0, nbv: allocatedAmount, monthsElapsed: 0, currentPeriodCharge: 0 };
  const monthlyAmortization = allocatedAmount / amortizationMonths;
  const uncapped = Math.max(0, (asOfDate.getFullYear() - amortStart.getFullYear()) * 12 + (asOfDate.getMonth() - amortStart.getMonth()) + 1);
  const capped = Math.min(uncapped, amortizationMonths);
  const totalAmortization = monthlyAmortization * capped;
  const nbv = Math.max(0, allocatedAmount - totalAmortization);
  let currentPeriodCharge = 0;
  if (uncapped >= 1 && uncapped < amortizationMonths) currentPeriodCharge = monthlyAmortization;
  else if (uncapped === amortizationMonths) currentPeriodCharge = allocatedAmount - monthlyAmortization * (amortizationMonths - 1);
  return { monthlyAmortization, totalAmortization, nbv, monthsElapsed: capped, currentPeriodCharge };
}

/** Project-level straight-line amortization (ported from src/lib/calculations.ts). */
export function calculateAmortization(
  accumulatedCost: number,
  startingBalance: number,
  startingAmortization: number,
  amortizationMonths: number,
  launchDate: Date | null,
  asOfDate: Date,
): { monthlyAmortization: number; totalAmortization: number; netBookValue: number; monthsElapsed: number; currentPeriodCharge: number } {
  if (!launchDate) {
    return {
      monthlyAmortization: 0,
      totalAmortization: startingAmortization,
      netBookValue: accumulatedCost + startingBalance - startingAmortization,
      monthsElapsed: 0,
      currentPeriodCharge: 0,
    };
  }
  const totalCost = accumulatedCost + startingBalance;
  const remainingCost = Math.max(0, totalCost - startingAmortization);
  const monthlyAmortization = amortizationMonths > 0 ? remainingCost / amortizationMonths : 0;
  const amortStart = new Date(launchDate.getFullYear(), launchDate.getMonth() + 1, 1);
  const uncapped = Math.max(0, (asOfDate.getFullYear() - amortStart.getFullYear()) * 12 + (asOfDate.getMonth() - amortStart.getMonth()) + 1);
  const capMonths = Math.min(uncapped, amortizationMonths);
  const totalAmortization = startingAmortization + monthlyAmortization * capMonths;
  const netBookValue = Math.max(0, totalCost - totalAmortization);
  let currentPeriodCharge = 0;
  if (uncapped >= 1 && uncapped < amortizationMonths) currentPeriodCharge = monthlyAmortization;
  else if (uncapped === amortizationMonths) currentPeriodCharge = remainingCost - monthlyAmortization * (amortizationMonths - 1);
  return { monthlyAmortization, totalAmortization, netBookValue, monthsElapsed: capMonths, currentPeriodCharge };
}
