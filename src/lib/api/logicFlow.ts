/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/logic-flow — ported from src/app/api/logic-flow/route.ts. Returns the
 * capitalization decision-flow graph (config-driven nodes) + current-period stats.
 */
import { client, listAll, configValue, isTicketActiveInPeriod, formatPeriodLabel } from "./_shared";

export async function logicFlow(): Promise<any> {
  // DEFAULT_AMORTIZATION_LIFE is the Logic Matrix key (admin page + engines).
  // DEFAULT_AMORT_MONTHS is the legacy key this page's editor used to write —
  // read it as a fallback so an old edit isn't lost, but the canonical key wins.
  const [standardRaw, rulesRaw, amortRaw, legacyAmortRaw, periods] = await Promise.all([
    configValue("ACCOUNTING_STANDARD"),
    configValue("classification_rules"),
    configValue("DEFAULT_AMORTIZATION_LIFE"),
    configValue("DEFAULT_AMORT_MONTHS"),
    listAll(client.models.AccountingPeriod),
  ]);
  const accountingStandard = standardRaw || "ASC_350_40";
  const rules = rulesRaw ? (() => { try { return JSON.parse(rulesRaw); } catch { return DEFAULT_RULES; } })() : DEFAULT_RULES;
  const defaultUsefulLife = parseInt(amortRaw ?? legacyAmortRaw ?? "36", 10) || 36;

  let stats = { totalTicketsThisPeriod: 0, capitalizedTickets: 0, expensedTickets: 0, amortizingTickets: 0, allocatedAmount: 0, expensedAmount: 0, amortizationAmount: 0 };
  const latestPeriod = [...periods].sort((a, b) => b.year - a.year || b.month - a.month)[0];
  if (latestPeriod) {
    const periodStart = new Date(latestPeriod.year, latestPeriod.month - 1, 1);
    const [imports, allTickets, journals, audits] = await Promise.all([
      listAll(client.models.PayrollImport),
      listAll(client.models.JiraTicket),
      listAll(client.models.JournalEntry, { filter: { periodId: { eq: latestPeriod.id } } }),
      listAll(client.models.AuditTrail),
    ]);
    const periodImp = imports.filter((i) => { const d = new Date(i.payDate); return d >= periodStart && d <= new Date(latestPeriod.year, latestPeriod.month, 0, 23, 59, 59); });
    const periodLabel = periodImp[0]?.label ?? formatPeriodLabel(latestPeriod.month, latestPeriod.year);
    const ticketCount = allTickets.filter((t) => isTicketActiveInPeriod({ importPeriod: t.importPeriod ?? null, resolutionDate: t.resolutionDate ? new Date(t.resolutionDate) : null }, periodLabel)).length;
    const capJEIds = new Set(journals.filter((j) => j.entryType === "CAPITALIZATION").map((j) => j.id));
    const capitalizedTickets = audits.filter((a) => capJEIds.has(a.journalEntryId)).length;
    const amortizingTickets = allTickets.filter((t) => (t.allocatedAmount || 0) > 0 && t.resolutionDate && new Date(t.resolutionDate) < periodStart).length;
    stats = {
      totalTicketsThisPeriod: ticketCount, capitalizedTickets, expensedTickets: ticketCount - capitalizedTickets, amortizingTickets,
      allocatedAmount: latestPeriod.totalCapitalized ?? 0, expensedAmount: latestPeriod.totalExpensed ?? 0, amortizationAmount: latestPeriod.totalAmortization ?? 0,
    };
  }

  const nodes: any[] = [
    { id: "jira_import", type: "source", label: "Jira Tickets", description: "Tickets synced from Jira with issue type, story points, assignee, and project", phase: "ingestion", editable: false, nextTarget: "payroll_import", stats: { ticketCount: stats.totalTicketsThisPeriod, dollarAmount: 0 } },
    { id: "payroll_import", type: "source", label: "Payroll Import", description: "Monthly payroll data with gross salary per developer", phase: "ingestion", editable: false, nextTarget: "cost_loading" },
    { id: "cost_loading", type: "process", label: "Fully Loaded Cost", description: "Salary + Fringe Benefits + Stock-Based Compensation = Total Developer Cost", phase: "ingestion", editable: false, nextTarget: "sp_allocation" },
    { id: "sp_allocation", type: "process", label: "Story Point Allocation", description: "Each ticket gets a % of the developer's cost based on its story points relative to their total points that period", phase: "ingestion", editable: false, nextTarget: "check_capitalizable" },
    { id: "check_capitalizable", type: "decision", label: "Is Project Capitalizable?", description: "Projects flagged as capitalizable can have their STORY tickets capitalized", phase: "classification", editable: false, configKey: "project.isCapitalizable", currentValue: true, yesTarget: "check_issue_type", noTarget: "outcome_expense" },
    { id: "check_issue_type", type: "decision", label: "Is Issue Type = STORY?", description: "Only STORY tickets represent capitalizable development work. BUG fixes and TASKs are always expensed.", phase: "classification", editable: true, configKey: "capitalizableIssueTypes", currentValue: "STORY", options: [{ label: "STORY only", value: "STORY" }, { label: "STORY + TASK", value: "STORY,TASK" }, { label: "All types", value: "ALL" }], yesTarget: accountingStandard === "ASU_2025_06" ? "check_mgmt_auth" : "outcome_capitalize", noTarget: "outcome_expense" },
    ...(accountingStandard === "ASU_2025_06" ? [
      { id: "check_mgmt_auth", type: "decision" as const, label: "Management Authorized?", description: "ASU 2025-06 requires management authorization before costs can be capitalized", phase: "classification" as const, editable: false, configKey: "project.mgmtAuthorized", currentValue: true, yesTarget: "check_probable", noTarget: "outcome_expense" },
      { id: "check_probable", type: "decision" as const, label: "Probable to Complete?", description: "ASU 2025-06 requires that the project is probable to be completed as intended", phase: "classification" as const, editable: false, configKey: "project.probableToComplete", currentValue: true, yesTarget: "outcome_capitalize", noTarget: "outcome_expense" },
    ] : []),
    { id: "outcome_capitalize", type: "outcome", label: "CAPITALIZE", description: "Cost added to WIP — Software Assets on the balance sheet", phase: "classification", editable: false, nextTarget: "check_resolved", stats: { ticketCount: stats.capitalizedTickets, dollarAmount: stats.allocatedAmount } },
    { id: "outcome_expense", type: "outcome", label: "EXPENSE", description: "Cost recognized as R&D Expense on the income statement", phase: "classification", editable: false, stats: { ticketCount: stats.expensedTickets, dollarAmount: stats.expensedAmount } },
    { id: "check_resolved", type: "decision", label: "Is Ticket Resolved?", description: "Amortization can only begin after the ticket's work is complete (resolution date set)", phase: "amortization", editable: false, yesTarget: "check_project_live", noTarget: "hold_on_bs" },
    { id: "check_project_live", type: "decision", label: "Is Project LIVE?", description: "Amortization starts only when the project has gone live. If the ticket is resolved but the project isn't live yet, the capitalized amount sits on the balance sheet.", phase: "amortization", editable: false, yesTarget: "amortize", noTarget: "hold_on_bs" },
    { id: "hold_on_bs", type: "outcome", label: "Hold on Balance Sheet", description: "Capitalized cost remains as a WIP asset until both conditions are met", phase: "amortization", editable: false },
    { id: "amortize", type: "process", label: "Amortize — Straight Line", description: `Capitalized cost is amortized over ${defaultUsefulLife} months starting the month after the ticket is resolved`, phase: "amortization", editable: true, configKey: "DEFAULT_AMORTIZATION_LIFE", currentValue: String(defaultUsefulLife), options: [{ label: "24 months", value: "24" }, { label: "36 months", value: "36" }, { label: "48 months", value: "48" }, { label: "60 months", value: "60" }], nextTarget: "outcome_amortized", stats: { ticketCount: stats.amortizingTickets, dollarAmount: stats.amortizationAmount } },
    { id: "outcome_amortized", type: "outcome", label: "AMORTIZATION EXPENSE", description: "Monthly amortization charge recognized on the income statement; accumulated amortization reduces the asset on the balance sheet", phase: "amortization", editable: false, stats: { ticketCount: stats.amortizingTickets, dollarAmount: stats.amortizationAmount } },
  ];

  return { accountingStandard, rules, amortization: { defaultUsefulLife, method: "STRAIGHT_LINE" }, nodes, stats };
}

const DEFAULT_RULES = [
  { priority: 1, issueType: "BUG", projectStatus: "ANY", projectCapitalizable: null, action: "EXPENSE" },
  { priority: 2, issueType: "STORY", projectStatus: "ANY", projectCapitalizable: true, action: "CAPITALIZE" },
  { priority: 3, issueType: "ANY", projectStatus: "ANY", projectCapitalizable: null, action: "EXPENSE" },
];
