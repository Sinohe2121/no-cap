import { type ClientSchema, a, defineData } from "@aws-amplify/backend";
import { periodCosts } from "../functions/period-costs/resource";
import { memoGenerate } from "../functions/memo-generate/resource";
import { githubWebhook } from "../functions/github-webhook/resource";
import { jiraProxy } from "../functions/jira-proxy/resource";
import { periodClose } from "../functions/period-close/resource";
import { fluxAnalysis } from "../functions/flux-analysis/resource";
import { githubSync } from "../functions/github-sync/resource";
import { bamboohr } from "../functions/bamboohr/resource";

/**
 * no-cap data model — ported from the pre-workbench Prisma/Postgres schema
 * (prisma/schema.prisma) to Amplify Data (DynamoDB + AppSync).
 *
 * Faithful-port notes / relational→NoSQL caveats (see PR body):
 *  - Amplify manages `id`, `createdAt`, `updatedAt` on every model, so the
 *    explicit Prisma equivalents are dropped.
 *  - Prisma `@@unique` / `@unique` constraints are NOT enforceable in DynamoDB.
 *    Single-field uniques become lookup secondary indexes; composite uniques
 *    (e.g. PayrollEntry[developerId,payrollImportId]) become app-level checks.
 *  - Aggregations / joins that calculations.ts did in SQL move to a Lambda
 *    (Phase 4b) or client-side reduction; DynamoDB has no GROUP BY.
 *  - Secrets are NOT modeled here: LlmConfig.apiKey and User.passwordHash are
 *    intentionally omitted (keys -> APP_SECRETS, auth -> Okta/Cognito).
 *  - Status/enum-like fields are kept as plain strings to preserve the source's
 *    free-string values and avoid enum-migration friction.
 */
const schema = a.schema({
  // ─── App Users (role registry; auth itself is Okta/Cognito) ──────
  User: a
    .model({
      email: a.string().required(),
      name: a.string().required(),
      role: a.string().default("VIEWER"), // ADMIN | VIEWER
    })
    .secondaryIndexes((index) => [index("email").name("usersByEmail")])
    .authorization((allow) => [allow.authenticated()]),

  // ─── Developers / FTEs ───────────────────────────────────────────
  Developer: a
    .model({
      name: a.string().required(),
      email: a.string().required(),
      // Optional: a developer may have no linked Jira account. This must NOT be
      // required — it's a GSI key (developersByJiraUserId) and DynamoDB rejects
      // empty-string values for index keys. Omit it on create when unknown
      // (sparse index) rather than writing "".
      jiraUserId: a.string(),
      role: a.string().required(), // ENG | PRODUCT | DESIGN
      monthlySalary: a.float().default(0),
      fringeBenefitRate: a.float().default(0.25),
      stockCompAllocation: a.float().default(0),
      isActive: a.boolean().default(true),
      tickets: a.hasMany("JiraTicket", "assigneeId"),
      payrollEntries: a.hasMany("PayrollEntry", "developerId"),
    })
    .secondaryIndexes((index) => [
      index("email").name("developersByEmail"),
      index("jiraUserId").name("developersByJiraUserId"),
    ])
    .authorization((allow) => [allow.authenticated()]),

  // ─── Payroll Imports (pay-period snapshots) ──────────────────────
  PayrollImport: a
    .model({
      label: a.string().required(),
      payDate: a.datetime().required(),
      year: a.integer().required(),
      fringeBenefitRate: a.float().default(0.25),
      meetingTimeRate: a.float().default(0),
      entries: a.hasMany("PayrollEntry", "payrollImportId"),
    })
    .secondaryIndexes((index) => [index("payDate").name("payrollImportsByPayDate")])
    .authorization((allow) => [allow.authenticated()]),

  PayrollEntry: a
    .model({
      grossSalary: a.float().required(),
      sbcAmount: a.float().default(0),
      developerId: a.id().required(),
      developer: a.belongsTo("Developer", "developerId"),
      payrollImportId: a.id().required(),
      payrollImport: a.belongsTo("PayrollImport", "payrollImportId"),
    })
    .authorization((allow) => [allow.authenticated()]),

  // ─── Projects (the capitalizable asset) ──────────────────────────
  Project: a
    .model({
      name: a.string().required(),
      description: a.string(),
      epicKey: a.string().required(),
      status: a.string().default("PLANNING"), // PLANNING | DEV | LIVE | RETIRED
      isCapitalizable: a.boolean().default(true),
      isQRE: a.boolean().default(false),
      amortizationMonths: a.integer().default(36),
      accumulatedCost: a.float().default(0),
      startingBalance: a.float().default(0),
      startingAmortization: a.float().default(0),
      startDate: a.datetime(),
      launchDate: a.datetime(),
      overrideReason: a.string(),
      mgmtAuthorized: a.boolean().default(false),
      probableToComplete: a.boolean().default(false),
      budgetTarget: a.float(),
      // self-relation: legacy assets linked under a parent project
      parentProjectId: a.id(),
      parentProject: a.belongsTo("Project", "parentProjectId"),
      legacyChildren: a.hasMany("Project", "parentProjectId"),
      tickets: a.hasMany("JiraTicket", "projectId"),
      journalEntries: a.hasMany("JournalEntry", "projectId"),
      amortOverrides: a.hasMany("AmortizationOverride", "projectId"),
    })
    .secondaryIndexes((index) => [index("epicKey").name("projectsByEpicKey")])
    .authorization((allow) => [allow.authenticated()]),

  // ─── Jira Tickets (imported activity) ────────────────────────────
  JiraTicket: a
    .model({
      ticketId: a.string().required(), // e.g. "PROJ-123"
      epicKey: a.string().required(),
      issueType: a.string().required(), // STORY | BUG | TASK
      summary: a.string().required(),
      storyPoints: a.float().default(0),
      isQRE: a.boolean(), // null = inherit from project
      resolutionDate: a.datetime(),
      fixVersion: a.string(),
      customFields: a.json(),
      importPeriod: a.string(), // e.g. "February 2026"
      allocatedAmount: a.float().default(0),
      amortizationMonths: a.integer().default(36),
      firstCapitalizedDate: a.datetime(),
      assigneeId: a.id(),
      assignee: a.belongsTo("Developer", "assigneeId"),
      projectId: a.id(),
      project: a.belongsTo("Project", "projectId"),
      auditTrails: a.hasMany("AuditTrail", "jiraTicketId"),
    })
    .secondaryIndexes((index) => [
      index("ticketId").name("ticketsByTicketId"),
      index("epicKey").name("ticketsByEpicKey"),
      index("importPeriod").name("ticketsByImportPeriod"),
    ])
    .authorization((allow) => [allow.authenticated()]),

  // ─── Accounting Periods ──────────────────────────────────────────
  AccountingPeriod: a
    .model({
      month: a.integer().required(), // 1-12
      year: a.integer().required(),
      status: a.string().default("OPEN"), // OPEN | CLOSED
      totalCapitalized: a.float().default(0),
      totalExpensed: a.float().default(0),
      totalAmortization: a.float().default(0),
      journalEntries: a.hasMany("JournalEntry", "periodId"),
    })
    .secondaryIndexes((index) => [index("year").sortKeys(["month"]).name("periodsByYearMonth")])
    .authorization((allow) => [allow.authenticated()]),

  // ─── Journal Entries ─────────────────────────────────────────────
  JournalEntry: a
    .model({
      entryType: a.string().required(), // CAPITALIZATION | AMORTIZATION | EXPENSE | ...
      debitAccount: a.string().required(),
      creditAccount: a.string().required(),
      amount: a.float().required(),
      description: a.string(),
      periodId: a.id().required(),
      period: a.belongsTo("AccountingPeriod", "periodId"),
      projectId: a.id(),
      project: a.belongsTo("Project", "projectId"),
      auditTrails: a.hasMany("AuditTrail", "journalEntryId"),
    })
    .secondaryIndexes((index) => [index("entryType").name("journalEntriesByEntryType")])
    .authorization((allow) => [allow.authenticated()]),

  // ─── Audit Trail ─────────────────────────────────────────────────
  AuditTrail: a
    .model({
      allocatedAmount: a.float().required(),
      developerName: a.string().required(),
      ticketId: a.string().required(), // display reference
      journalEntryId: a.id().required(),
      journalEntry: a.belongsTo("JournalEntry", "journalEntryId"),
      jiraTicketId: a.id().required(),
      jiraTicket: a.belongsTo("JiraTicket", "jiraTicketId"),
    })
    .authorization((allow) => [allow.authenticated()]),

  // ─── Global Configuration (key/value) ────────────────────────────
  GlobalConfig: a
    .model({
      key: a.string().required(),
      value: a.string().required(),
      label: a.string().required(),
    })
    .secondaryIndexes((index) => [index("key").name("globalConfigByKey")])
    .authorization((allow) => [allow.authenticated()]),

  // ─── R&D Tax Credit — Contract Research (IRC §41) ────────────────
  ContractResearch: a
    .model({
      vendor: a.string().required(),
      description: a.string(),
      amount: a.float().required(),
      qrePct: a.float().default(0.65),
      period: a.string().required(), // "January 2026"
      year: a.integer().required(),
    })
    .secondaryIndexes((index) => [index("year").name("contractResearchByYear")])
    .authorization((allow) => [allow.authenticated()]),

  // ─── Policy Memos (TipTap rich-text docs) ────────────────────────
  PolicyMemo: a
    .model({
      title: a.string().required(),
      category: a.string().default("CAPITALIZATION"),
      year: a.integer().required(),
      content: a.json().required(), // TipTap JSON document
    })
    .secondaryIndexes((index) => [
      index("year").name("memosByYear"),
      index("category").name("memosByCategory"),
    ])
    .authorization((allow) => [allow.authenticated()]),

  // ─── GitHub Integration ──────────────────────────────────────────
  GitHubRepo: a
    .model({
      owner: a.string().required(),
      name: a.string().required(),
      projectId: a.id(), // mapped project (null = unassigned)
      isActive: a.boolean().default(true),
      events: a.hasMany("GitHubEvent", "repoId"),
    })
    .authorization((allow) => [allow.authenticated()]),

  GitHubEvent: a
    .model({
      eventType: a.string().required(), // PR | COMMIT
      githubId: a.string().required(),
      repoOwner: a.string().required(),
      repoName: a.string().required(),
      title: a.string().required(),
      author: a.string().required(),
      url: a.string(),
      mergedAt: a.datetime(),
      classification: a.string(), // CAPITALIZE | EXPENSE | UNCLASSIFIED
      projectId: a.id(),
      repoId: a.id(),
      repo: a.belongsTo("GitHubRepo", "repoId"),
    })
    .secondaryIndexes((index) => [
      index("githubId").name("githubEventsByGithubId"),
      index("classification").name("githubEventsByClassification"),
    ])
    .authorization((allow) => [allow.authenticated()]),

  // ─── SOC 2 Type II Readiness ─────────────────────────────────────
  Soc2Control: a
    .model({
      criterion: a.string().required(), // CC6 | CC7 | ...
      controlId: a.string().required(), // e.g. "CC6.1"
      title: a.string().required(),
      description: a.string().required(),
      owner: a.string(),
      frequency: a.string().default("ANNUAL"),
      status: a.string().default("NOT_STARTED"),
      dueDate: a.datetime(),
      notes: a.string(),
      evidence: a.hasMany("Soc2Evidence", "controlId"),
    })
    .secondaryIndexes((index) => [index("controlId").name("soc2ControlsByControlId")])
    .authorization((allow) => [allow.authenticated()]),

  Soc2Evidence: a
    .model({
      title: a.string().required(),
      description: a.string(),
      url: a.string(),
      reviewer: a.string(),
      reviewedAt: a.datetime(),
      isVerified: a.boolean().default(false),
      controlId: a.id().required(),
      control: a.belongsTo("Soc2Control", "controlId"),
    })
    .authorization((allow) => [allow.authenticated()]),

  Soc2RiskItem: a
    .model({
      title: a.string().required(),
      description: a.string(),
      criterion: a.string(),
      likelihood: a.integer().default(2), // 1-4
      impact: a.integer().default(2), // 1-4
      owner: a.string(),
      mitigation: a.string(),
      status: a.string().default("OPEN"),
    })
    .authorization((allow) => [allow.authenticated()]),

  Soc2IncidentLog: a
    .model({
      title: a.string().required(),
      incidentType: a.string().default("AVAILABILITY"),
      severity: a.string().default("LOW"),
      occurredAt: a.datetime().required(),
      resolvedAt: a.datetime(),
      durationMins: a.integer(),
      description: a.string(),
      rootCause: a.string(),
      remediation: a.string(),
      reportedBy: a.string(),
      isResolved: a.boolean().default(false),
    })
    .authorization((allow) => [allow.authenticated()]),

  // ─── Amortization Overrides (user-edited schedule rows) ──────────
  AmortizationOverride: a
    .model({
      month: a.integer().required(), // 1-12
      year: a.integer().required(),
      charge: a.float().required(),
      projectId: a.id().required(),
      project: a.belongsTo("Project", "projectId"),
    })
    .authorization((allow) => [allow.authenticated()]),

  // ─── Saved column-filter selections from a Jira import ───────────
  JiraImportFilter: a
    .model({
      importPeriod: a.string().required(), // e.g. "February 2026"
      columnFilters: a.json().required(),
    })
    .secondaryIndexes((index) => [index("importPeriod").name("importFiltersByImportPeriod")])
    .authorization((allow) => [allow.authenticated()]),

  // ─── LLM Configuration (apiKey omitted — lives in APP_SECRETS) ───
  LlmConfig: a
    .model({
      provider: a.string().required(), // "openai" | "anthropic" | "gemini"
      model: a.string(),
      customSystemPrompt: a.string(),
    })
    .authorization((allow) => [allow.authenticated()]),

  // ─── Custom query: period cost-allocation engine (Lambda-backed) ──
  // Replaces the GET /api/accounting?month&year aggregation. Returns the
  // per-developer PeriodCostResult[] as JSON. See functions/period-costs.
  calculatePeriodCosts: a
    .query()
    .arguments({ month: a.integer().required(), year: a.integer().required() })
    .returns(a.json())
    .handler(a.handler.function(periodCosts))
    .authorization((allow) => [allow.authenticated()]),

  // ─── Custom mutation: AI policy-memo generation (Lambda-backed) ───
  // Replaces POST /api/memos/generate. Reads LlmConfig + financial data,
  // calls the configured LLM, persists a PolicyMemo, returns it as JSON.
  generatePolicyMemo: a
    .mutation()
    .arguments({
      memoType: a.string().required(),
      year: a.integer().required(),
      month: a.integer(),
      title: a.string(),
      category: a.string(),
    })
    .returns(a.json())
    .handler(a.handler.function(memoGenerate))
    .authorization((allow) => [allow.authenticated()]),

  // ─── Custom mutation: Jira REST proxy (Lambda-backed) ─────────────
  // Backs the credential-bearing integration routes that can't run in the
  // browser (CORS): test connection, list fields, ticket sync, user-id sync.
  // `action` ∈ "test" | "fields" | "sync" | "sync-users". Credentials are read
  // from GlobalConfig at runtime. See functions/jira-proxy.
  jiraProxy: a
    .mutation()
    // `payload` carries preview/import params (dates, roster flag, ticket rows,
    // column filters) for the "preview"/"import" actions; unused by the others.
    .arguments({ action: a.string().required(), payload: a.json() })
    .returns(a.json())
    .handler(a.handler.function(jiraProxy))
    .authorization((allow) => [allow.authenticated()]),

  // ─── Custom mutation: period-close journal-entry generator ────────
  // Replaces POST /api/accounting. Generates CAPITALIZATION/EXPENSE/AMORT
  // journal entries + audit trails for a period and updates rollups.
  closePeriod: a
    .mutation()
    .arguments({ month: a.integer().required(), year: a.integer().required() })
    .returns(a.json())
    .handler(a.handler.function(periodClose))
    .authorization((allow) => [allow.authenticated()]),

  // ─── Custom mutation: AI flux/variance analysis (Lambda-backed) ───
  fluxAnalysis: a
    .mutation()
    .arguments({ comparisonData: a.json().required(), prompt: a.string().required(), labelA: a.string(), labelB: a.string() })
    .returns(a.json())
    .handler(a.handler.function(fluxAnalysis))
    .authorization((allow) => [allow.authenticated()]),

  // ─── Custom mutations: GitHub PR sync + BambooHR directory (Lambda-backed) ──
  githubSync: a.mutation().arguments({}).returns(a.json()).handler(a.handler.function(githubSync)).authorization((allow) => [allow.authenticated()]),
  bambooHr: a.mutation().arguments({ action: a.string().required(), rows: a.json() }).returns(a.json()).handler(a.handler.function(bamboohr)).authorization((allow) => [allow.authenticated()]),
})
  // Grant the Lambdas access to all models (schema-level; per-model
  // allow.authenticated() still governs browser/client access).
  .authorization((allow) => [
    allow.resource(periodCosts),
    allow.resource(memoGenerate),
    allow.resource(githubWebhook),
    allow.resource(jiraProxy),
    allow.resource(periodClose),
    allow.resource(fluxAnalysis),
    allow.resource(githubSync),
    allow.resource(bamboohr),
  ]);

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: { defaultAuthorizationMode: "userPool" },
});
