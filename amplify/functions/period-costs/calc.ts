/**
 * Cost-allocation engine — ported from src/lib/{calculations,classification,
 * periodTickets,periodLabel}.ts. The capitalization math is unchanged; only the
 * data-access seam moved from Prisma to the Amplify Data client passed in as
 * `client`. Helpers that hit the DB (classification rules, capitalizable
 * statuses, period costs) take `client`; pure helpers are verbatim copies.
 */

// ─── periodLabel ────────────────────────────────────────────────────
export const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

export function formatPeriodLabel(month: number, year: number): string {
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

// ─── period parsing / active-in-period predicate ────────────────────
interface ParsedPeriod { year: number; month: number }

export function parsePeriodLabel(label: string): ParsedPeriod | null {
  const match = label.match(/^(\w+)\s+(\d{4})$/);
  if (!match) return null;
  const monthIdx = MONTH_NAMES.findIndex((m) => m === match[1]);
  if (monthIdx < 0) return null;
  const year = parseInt(match[2], 10);
  if (!Number.isFinite(year)) return null;
  return { year, month: monthIdx + 1 };
}

/** In-memory match for "ticket active in period {label}" (DynamoDB has no joins,
 *  so we fetch + filter here rather than build a WHERE clause). */
export function isTicketActiveInPeriod(
  ticket: { importPeriod: string | null; resolutionDate: Date | null },
  label: string,
): boolean {
  if (!ticket.importPeriod) return false;
  const target = parsePeriodLabel(label);
  const ticketP = parsePeriodLabel(ticket.importPeriod);
  if (!target || !ticketP) return ticket.importPeriod === label;
  if (ticketP.year > target.year) return false;
  if (ticketP.year === target.year && ticketP.month > target.month) return false;
  if (!ticket.resolutionDate) return true;
  const startOfTarget = new Date(target.year, target.month - 1, 1);
  return ticket.resolutionDate >= startOfTarget;
}

// ─── classification ─────────────────────────────────────────────────
export interface CapRule {
  priority: number;
  issueType: string;
  projectStatus: string;
  projectCapitalizable: boolean | null;
  action: string;
}
type ClassificationAction = "CAPITALIZE" | "EXPENSE";

const DEFAULT_RULES: CapRule[] = [
  { priority: 1, issueType: "BUG", projectStatus: "ANY", projectCapitalizable: null, action: "EXPENSE" },
  { priority: 2, issueType: "STORY", projectStatus: "ANY", projectCapitalizable: true, action: "CAPITALIZE" },
  { priority: 3, issueType: "ANY", projectStatus: "ANY", projectCapitalizable: null, action: "EXPENSE" },
];
const ALL_PROJECT_STATUSES = ["PLANNING", "DEV", "LIVE", "RETIRED"] as const;
const DEFAULT_CAPITALIZABLE_STATUSES = ["DEV", "LIVE"];

export function classifyTicket(
  rules: CapRule[],
  ticket: { issueType: string },
  project: { status: string; isCapitalizable: boolean } | null,
  capitalizableStatuses?: readonly string[],
): ClassificationAction {
  if (!project) return "EXPENSE";
  const ticketType = (ticket.issueType || "").toUpperCase();
  const projStatus = (project.status || "").toUpperCase();
  const projCap = !!project.isCapitalizable;

  let decision: ClassificationAction = "EXPENSE";
  for (const rule of rules) {
    const ruleType = (rule.issueType || "ANY").toUpperCase();
    const ruleStatus = (rule.projectStatus || "ANY").toUpperCase();
    if (ruleType !== "ANY" && ruleType !== ticketType) continue;
    if (ruleStatus !== "ANY" && ruleStatus !== projStatus) continue;
    if (rule.projectCapitalizable !== null && rule.projectCapitalizable !== projCap) continue;
    decision = rule.action === "CAPITALIZE" ? "CAPITALIZE" : "EXPENSE";
    break;
  }
  if (decision === "CAPITALIZE" && capitalizableStatuses) {
    const allowed = capitalizableStatuses.map((s) => s.toUpperCase());
    if (!allowed.includes(projStatus)) return "EXPENSE";
  }
  return decision;
}

/**
 * Full period classification: rule-based classifyTicket PLUS the ASU 2025-06
 * management-authorization / probable-to-complete gates. The allocation,
 * journal-entry audit-trail attribution, and amortization paths must all share
 * THIS function — re-deriving classification without the ASU gates made audit
 * trails disagree with the allocation they explain under ASU 2025-06.
 */
export function classifyTicketFull(
  rules: CapRule[],
  ticket: { issueType: string },
  project: { status: string; isCapitalizable: boolean; mgmtAuthorized?: boolean | null; probableToComplete?: boolean | null } | null,
  capitalizableStatuses: readonly string[],
  accountingStandard: string,
): ClassificationAction {
  let decision = classifyTicket(rules, ticket, project, capitalizableStatuses);
  if (decision === "CAPITALIZE" && accountingStandard === "ASU_2025_06" && project) {
    const mgmtAuthorized = (project.mgmtAuthorized ?? false) === true;
    const probableToComplete = (project.probableToComplete ?? false) === true;
    if (!mgmtAuthorized || !probableToComplete) decision = "EXPENSE";
  }
  return decision;
}

// ─── tiny pagination helper (DynamoDB lists page at ~100 rows) ──────
/* eslint-disable @typescript-eslint/no-explicit-any */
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

async function configValue(client: any, key: string): Promise<string | null> {
  // Paginated filtered read. `limit: 1` + filter is broken on DynamoDB (limit
  // caps rows SCANNED before the filter), which made the engine silently fall
  // back to hardcoded defaults instead of admin-configured rates/rules.
  const rows = await listAll(client.models.GlobalConfig, { filter: { key: { eq: key } } });
  return rows[0]?.value ?? null;
}

async function loadClassificationRules(client: any): Promise<CapRule[]> {
  const value = await configValue(client, "classification_rules");
  if (!value) return DEFAULT_RULES;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return [...parsed].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
    }
  } catch { /* fall through */ }
  return DEFAULT_RULES;
}

async function loadCapitalizableStatuses(client: any): Promise<string[]> {
  const value = await configValue(client, "CAPITALIZABLE_STATUSES");
  if (!value) return DEFAULT_CAPITALIZABLE_STATUSES;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed
        .map((s) => String(s).toUpperCase())
        .filter((s) => (ALL_PROJECT_STATUSES as readonly string[]).includes(s));
    }
  } catch { /* fall through */ }
  return DEFAULT_CAPITALIZABLE_STATUSES;
}

// ─── result shape ───────────────────────────────────────────────────
export interface PeriodCostResult {
  developerId: string;
  developerName: string;
  totalPoints: number;
  capPoints: number;
  expPoints: number;
  capRatio: number;
  loadedCost: number;
  meetingAdjustment: number;
  netCost: number;
  allocatedAmount: number;
  expensedAmount: number;
  projectBreakdown: {
    projectId: string;
    projectName: string;
    points: number;
    amount: number;
    isCapitalizable: boolean;
    bugPoints: number;
    taskPoints: number;
    bugAmount: number;
    taskAmount: number;
  }[];
}

// ─── the engine ─────────────────────────────────────────────────────
export async function calculatePeriodCosts(
  client: any,
  month: number,
  year: number,
): Promise<PeriodCostResult[]> {
  const startDate = new Date(year, month - 1, 1);
  const endDate = new Date(year, month, 0, 23, 59, 59);

  const developers = (await listAll(client.models.Developer, { filter: { isActive: { eq: true } } }));

  const [classificationRulesRaw, standardRaw, meetingRaw, bugSpRaw, otherSpRaw, fringeRaw] = await Promise.all([
    loadClassificationRules(client),
    configValue(client, "ACCOUNTING_STANDARD"),
    configValue(client, "MEETING_TIME_RATE"),
    configValue(client, "BUG_SP_FALLBACK"),
    configValue(client, "OTHER_SP_FALLBACK"),
    configValue(client, "FRINGE_BENEFIT_RATE"),
  ]);
  const rules = classificationRulesRaw;
  const capitalizableStatuses = await loadCapitalizableStatuses(client);

  const globalFringeRate = fringeRaw ? parseFloat(fringeRaw) : 0.25;
  const accountingStandard = standardRaw || "ASC_350_40";
  const globalMeetingRate = meetingRaw ? parseFloat(meetingRaw) : 0;
  const bugSpFallback = parseFloat(bugSpRaw ?? "1") || 1;
  const otherSpFallback = parseFloat(otherSpRaw ?? "1") || 1;

  const appliedSP = (ticket: { storyPoints: number; issueType: string }) =>
    ticket.storyPoints > 0
      ? ticket.storyPoints
      : (ticket.issueType || "").toUpperCase() === "BUG" ? bugSpFallback : otherSpFallback;

  // ── Payroll for the period (replaces prisma payDate range + include entries)
  const allImports = await listAll(client.models.PayrollImport);
  const periodImports = allImports.filter((imp: any) => {
    const d = new Date(imp.payDate);
    return d >= startDate && d <= endDate;
  });
  const importIds = new Set(periodImports.map((i: any) => i.id));
  const allEntries = await listAll(client.models.PayrollEntry);
  const payrollSalaryByDev: Record<string, number> = {};
  const payrollSbcByDev: Record<string, number> = {};
  for (const entry of allEntries) {
    if (!importIds.has(entry.payrollImportId)) continue;
    payrollSalaryByDev[entry.developerId] = (payrollSalaryByDev[entry.developerId] || 0) + entry.grossSalary;
    payrollSbcByDev[entry.developerId] = (payrollSbcByDev[entry.developerId] || 0) + (entry.sbcAmount || 0);
  }

  const periodLabel = periodImports.length > 0 ? periodImports[0].label : formatPeriodLabel(month, year);

  // ── Tickets active in period (fetch + in-memory filter; project attached via map)
  const devIds = new Set(developers.map((d: any) => d.id));
  const projects = await listAll(client.models.Project);
  const projectById = new Map<string, any>(projects.map((p: any) => [p.id, p]));
  const allTicketsRaw = await listAll(client.models.JiraTicket);
  const allTickets = allTicketsRaw
    .filter((t: any) => t.assigneeId && devIds.has(t.assigneeId))
    .filter((t: any) => isTicketActiveInPeriod(
      { importPeriod: t.importPeriod ?? null, resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null },
      periodLabel,
    ))
    .map((t: any) => ({ ...t, project: t.projectId ? projectById.get(t.projectId) ?? null : null }));

  const ticketsByDev = new Map<string, any[]>();
  for (const ticket of allTickets) {
    if (!ticket.assigneeId) continue;
    const existing = ticketsByDev.get(ticket.assigneeId) ?? [];
    existing.push(ticket);
    ticketsByDev.set(ticket.assigneeId, existing);
  }

  const results: PeriodCostResult[] = [];

  for (const dev of developers) {
    const fringeRate = dev.fringeBenefitRate ?? globalFringeRate;
    const salary = payrollSalaryByDev[dev.id] ?? dev.monthlySalary ?? 0;
    // SBC: prefer the imported per-entry amounts for the period (the payroll
    // CSV's SBC column previously appeared in every preview/register but never
    // reached the journal entries); fall back to the developer-level monthly
    // allocation when the import carried no SBC.
    const sbc = (payrollSbcByDev[dev.id] || 0) > 0 ? payrollSbcByDev[dev.id] : (dev.stockCompAllocation ?? 0);
    const loadedCost = salary + (salary * fringeRate) + sbc;
    const meetingAdjustment = loadedCost * globalMeetingRate;
    const netCost = loadedCost - meetingAdjustment;

    if (loadedCost <= 0) continue;

    const tickets = ticketsByDev.get(dev.id) ?? [];
    const totalPoints = tickets.reduce((sum, t) => sum + appliedSP(t), 0);

    if (tickets.length === 0 || totalPoints === 0) {
      results.push({
        developerId: dev.id,
        developerName: dev.name,
        totalPoints: 0, capPoints: 0, expPoints: 0, capRatio: 0,
        loadedCost, meetingAdjustment, netCost,
        allocatedAmount: 0, expensedAmount: netCost,
        projectBreakdown: [{
          projectId: "__UNALLOCATED__", projectName: "Unallocated Labor",
          points: 0, isCapitalizable: false, bugPoints: 0, taskPoints: 1,
          amount: netCost, bugAmount: 0, taskAmount: netCost,
        }],
      });
      continue;
    }

    const projectMap: Record<string, { projectId: string; projectName: string; points: number; isCapitalizable: boolean; bugPoints: number; taskPoints: number }> = {};
    let capPoints = 0;
    let expPoints = 0;

    for (const ticket of tickets) {
      const issueType = (ticket.issueType || "").toUpperCase();

      if (!ticket.project || !ticket.projectId) {
        const key = "__UNALLOCATED__::exp";
        if (!projectMap[key]) {
          projectMap[key] = { projectId: "__UNALLOCATED__", projectName: "Unallocated Labor", points: 0, isCapitalizable: false, bugPoints: 0, taskPoints: 0 };
        }
        const sp = appliedSP(ticket);
        projectMap[key].points += sp;
        expPoints += sp;
        if (issueType === "BUG") projectMap[key].bugPoints += sp;
        else projectMap[key].taskPoints += sp;
        continue;
      }

      const isCapitalizableTicket =
        classifyTicketFull(rules, ticket, ticket.project, capitalizableStatuses, accountingStandard) === "CAPITALIZE";

      if (isCapitalizableTicket) capPoints += appliedSP(ticket);
      else expPoints += appliedSP(ticket);

      const key = `${ticket.projectId}::${isCapitalizableTicket ? "cap" : "exp"}`;
      if (!projectMap[key]) {
        projectMap[key] = { projectId: ticket.projectId, projectName: ticket.project.name, points: 0, isCapitalizable: isCapitalizableTicket, bugPoints: 0, taskPoints: 0 };
      }
      const sp = appliedSP(ticket);
      projectMap[key].points += sp;

      if (!isCapitalizableTicket) {
        if (issueType === "BUG") projectMap[key].bugPoints += sp;
        else projectMap[key].taskPoints += sp;
      }
    }

    const capRatio = totalPoints > 0 ? capPoints / totalPoints : 0;
    const allocatedAmount = netCost * capRatio;
    const expensedAmount = netCost * (1 - capRatio);

    const projectBreakdown = Object.values(projectMap).map((p) => ({
      ...p,
      amount: (p.points / totalPoints) * netCost,
      bugAmount: (p.bugPoints / totalPoints) * netCost,
      taskAmount: (p.taskPoints / totalPoints) * netCost,
    }));

    results.push({
      developerId: dev.id, developerName: dev.name,
      totalPoints, capPoints, expPoints, capRatio,
      loadedCost, meetingAdjustment, netCost,
      allocatedAmount, expensedAmount, projectBreakdown,
    });
  }

  return results;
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
  accumulatedCost: number, startingBalance: number, startingAmortization: number, amortizationMonths: number, launchDate: Date | null, asOfDate: Date,
): { monthlyAmortization: number; totalAmortization: number; netBookValue: number; monthsElapsed: number; currentPeriodCharge: number } {
  if (!launchDate) return { monthlyAmortization: 0, totalAmortization: startingAmortization, netBookValue: accumulatedCost + startingBalance - startingAmortization, monthsElapsed: 0, currentPeriodCharge: 0 };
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
