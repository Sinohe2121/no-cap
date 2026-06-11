/**
 * Client-side /api adapter.
 *
 * The pre-workbench app's pages call `fetch('/api/...')` against Next.js route
 * handlers. On workbench there is no Next server — data lives in Amplify Data
 * (DynamoDB) + Lambda custom queries. Rather than rewrite the data-fetching
 * internals of all 38 pages (and risk their markup/behaviour), this module
 * installs a `window.fetch` interceptor that maps each `/api/*` request to the
 * equivalent Amplify operation and returns a Response with the SAME JSON shape
 * the old route produced. Pages keep their `fetch(...).then(r => r.json())`
 * code unchanged — preserving look & feel exactly.
 *
 * Each route handler reproduces the original route's shaping/computation
 * (e.g. SOC2 controls' readiness scoring). Compute-heavy routes delegate to the
 * backend Lambdas via client.queries/.mutations. Unmapped routes return 501 so
 * "not yet ported" is visible rather than a silent 404.
 */
import { client } from "@/client";
import { findGlobalConfig, invalidateConfigCache, toAWSJSON, jsonField } from "./api/_shared";
import { dashboardHandler } from "./api/dashboard";
import { listDevelopers, getDeveloper } from "./api/developers";
import { listProjects, costByType } from "./api/projects";
import { getAdmin, putAdmin, postAdmin } from "./api/admin";
import { listTickets, getTicket } from "./api/tickets";
import { teamView } from "./api/teams";
import { getProject, getProjectTickets, getProjectAmortization, putProjectAmortization, getProjectAuditTrail } from "./api/projectsDetail";
import { listPeriods, getJournalEntry, getPeriodEntries, accountingSummary, updatePeriodStatus, accountingExport, periodControlAction, accountingChecklist } from "./api/accounting";
import { payrollPeriods, payrollPeriod, payrollRegister } from "./api/payroll";
import { rollForward, financialReport, quarterlyPl, payrollAudit } from "./api/accountingReports";
import { costAllocation, ticketMatrix } from "./api/costAllocation";
import { periodProjects } from "./api/wizard";
import { form6765, section174 } from "./api/rdCredit";
import { auditAnomalies, auditPack, auditCommentary, asuReport } from "./api/audit";
import { memosLiveData } from "./api/memosLiveData";
import { payrollRegisterImport, rosterCsv } from "./api/imports";
import { getLogo, search, sbcRegister } from "./api/misc";
import { getLlmConfig, postLlmConfig, deleteLlmConfig, llmModels } from "./api/adminLlm";
import { engineeringHealth } from "./api/engineeringHealth";
import { slugReport, portfolio, forecast, amortForecast, amortizationSchedule, budgetVsActuals, patchBudgetTarget, periodComparison } from "./api/reports";
import { getJiraConfig, saveJiraConfig, getJiraLastSync, jiraProxy, jiraSyncFull, jiraPreviewFull, jiraImportFull } from "./api/jira";
import { githubEvents, githubRepos, addGithubRepo, deleteGithubRepo, patchGithubRepo, githubSyncStatus } from "./api/github";
import { logicFlow } from "./api/logicFlow";
import { getIntacctConfig, saveIntacctConfig, intacctExport } from "./api/intacct";
import { auditExport } from "./api/auditExport";
import { auditorPackage } from "./api/auditorPackage";

/* eslint-disable @typescript-eslint/no-explicit-any */

interface HandlerCtx {
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
  method: string;
}
type Handler = (ctx: HandlerCtx) => Promise<any>;
interface Route {
  method: string;
  re: RegExp;
  handler: Handler;
}

/** Paginate an Amplify model .list() to completion. */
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

const byCreatedDesc = (a: any, b: any) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? ""));

/** Normalize a memo row's a.json() content for page consumption. */
const jsonMemo = (m: any): any => (m ? { ...m, content: jsonField(m.content) } : m);

// Default classification rules (mirrors src/lib/classification.ts in the source app).
const DEFAULT_RULES = [
  { priority: 1, issueType: "BUG", projectStatus: "ANY", projectCapitalizable: null, action: "EXPENSE" },
  { priority: 2, issueType: "STORY", projectStatus: "ANY", projectCapitalizable: true, action: "CAPITALIZE" },
  { priority: 3, issueType: "ANY", projectStatus: "ANY", projectCapitalizable: null, action: "EXPENSE" },
];

/** Upsert a GlobalConfig row by its unique `key` (no native upsert → find-then-write).
 *  Uses findGlobalConfig (paginated filtered scan) — a `limit: 1` filtered list reads
 *  only the first row in the table and misses the match, causing duplicate creates. */
async function upsertConfig(key: string, value: string, label: string): Promise<void> {
  const existing = await findGlobalConfig(key);
  if (existing) await client.models.GlobalConfig.update({ id: existing.id, value });
  else await client.models.GlobalConfig.create({ key, value, label });
}

// ─── Route table ────────────────────────────────────────────────────
// Ordered most-specific first within a method; matching is first-hit.
const routes: Route[] = [
  // ── SOC2 controls (GET computes readiness score; matches old route) ──
  {
    method: "GET",
    re: /^\/api\/soc2\/controls$/,
    handler: async () => {
      const [controls, evidence] = await Promise.all([
        listAll(client.models.Soc2Control),
        listAll(client.models.Soc2Evidence),
      ]);
      const evByControl = new Map<string, any[]>();
      for (const e of evidence) {
        const arr = evByControl.get(e.controlId) ?? [];
        arr.push(e);
        evByControl.set(e.controlId, arr);
      }
      const sorted = [...controls].sort(
        (a, b) =>
          String(a.criterion).localeCompare(String(b.criterion)) ||
          String(a.controlId).localeCompare(String(b.controlId)),
      );
      const scored = sorted.map((c) => {
        const evs = (evByControl.get(c.id) ?? []).sort(byCreatedDesc);
        const verified = evs.filter((e) => e.isVerified).length;
        const total = evs.length;
        let score = 0;
        if (c.status === "COMPLIANT") score = 100;
        else if (c.status === "IN_PROGRESS") score = 50;
        else if (c.status === "AT_RISK") score = 25;
        else if (verified > 0) score = Math.min(75, (verified / Math.max(total, 1)) * 100);
        return { ...c, evidence: evs, evidenceCount: total, verifiedCount: verified, score };
      });
      const overallScore =
        scored.length > 0 ? Math.round(scored.reduce((s, c) => s + c.score, 0) / scored.length) : 0;
      const byCriterion = ["CC6", "CC7", "CC2", "A1", "CC3"].map((criterion) => {
        const ctrls = scored.filter((c) => c.criterion === criterion);
        const avg = ctrls.length > 0 ? Math.round(ctrls.reduce((s, c) => s + c.score, 0) / ctrls.length) : 0;
        const compliant = ctrls.filter((c) => c.status === "COMPLIANT").length;
        return { criterion, score: avg, total: ctrls.length, compliant };
      });
      return { controls: scored, overallScore, byCriterion };
    },
  },
  {
    method: "POST",
    re: /^\/api\/soc2\/controls$/,
    handler: async ({ body }) => (await client.models.Soc2Control.create(body)).data,
  },
  {
    method: "PATCH",
    re: /^\/api\/soc2\/controls$/,
    handler: async ({ body }) => (await client.models.Soc2Control.update(body)).data,
  },

  // ── SOC2 evidence (GET by ?controlId) ──
  {
    method: "GET",
    re: /^\/api\/soc2\/evidence$/,
    handler: async ({ query }) => {
      const controlId = query.get("controlId");
      if (!controlId) throw new Error("controlId required");
      const evidence = (
        await listAll(client.models.Soc2Evidence, { filter: { controlId: { eq: controlId } } })
      ).sort(byCreatedDesc);
      return { evidence };
    },
  },
  {
    method: "POST",
    re: /^\/api\/soc2\/evidence$/,
    handler: async ({ body }) => (await client.models.Soc2Evidence.create(body)).data,
  },
  {
    method: "PATCH",
    re: /^\/api\/soc2\/evidence$/,
    handler: async ({ body }) => (await client.models.Soc2Evidence.update(body)).data,
  },
  {
    method: "DELETE",
    re: /^\/api\/soc2\/evidence$/,
    handler: async ({ body }) => {
      await client.models.Soc2Evidence.delete({ id: body.id });
      return { success: true };
    },
  },

  // ── SOC2 risks (direct CRUD, ordered by createdAt desc) ──
  {
    method: "GET",
    re: /^\/api\/soc2\/risks$/,
    handler: async () => ({ risks: (await listAll(client.models.Soc2RiskItem)).sort(byCreatedDesc) }),
  },
  {
    method: "POST",
    re: /^\/api\/soc2\/risks$/,
    handler: async ({ body }) => (await client.models.Soc2RiskItem.create(body)).data,
  },
  {
    method: "PATCH",
    re: /^\/api\/soc2\/risks$/,
    handler: async ({ body }) => (await client.models.Soc2RiskItem.update(body)).data,
  },
  {
    method: "DELETE",
    re: /^\/api\/soc2\/risks$/,
    handler: async ({ body }) => {
      await client.models.Soc2RiskItem.delete({ id: body.id });
      return { success: true };
    },
  },

  // ── SOC2 incidents (ordered by occurredAt desc) ──
  {
    method: "GET",
    re: /^\/api\/soc2\/incidents$/,
    handler: async () => ({
      incidents: (await listAll(client.models.Soc2IncidentLog)).sort((a, b) =>
        String(b.occurredAt ?? "").localeCompare(String(a.occurredAt ?? "")),
      ),
    }),
  },
  {
    method: "POST",
    re: /^\/api\/soc2\/incidents$/,
    handler: async ({ body }) => (await client.models.Soc2IncidentLog.create(body)).data,
  },
  {
    method: "PATCH",
    re: /^\/api\/soc2\/incidents$/,
    handler: async ({ body }) => (await client.models.Soc2IncidentLog.update(body)).data,
  },
  {
    method: "DELETE",
    re: /^\/api\/soc2\/incidents$/,
    handler: async ({ body }) => {
      await client.models.Soc2IncidentLog.delete({ id: body.id });
      return { success: true };
    },
  },

  // ── Policy memos (list/detail/CRUD) ──
  {
    method: "GET",
    re: /^\/api\/memos$/,
    handler: async () => {
      const memos = (await listAll(client.models.PolicyMemo)).sort(
        (a, b) =>
          (b.year ?? 0) - (a.year ?? 0) ||
          String(a.category).localeCompare(String(b.category)) ||
          String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")),
      );
      return { memos: memos.map((m: any) => ({ ...m, content: jsonField(m.content) })) };
    },
  },
  {
    method: "POST",
    re: /^\/api\/memos$/,
    handler: async ({ body }) => ({
      memo: jsonMemo((await client.models.PolicyMemo.create({ ...body, content: toAWSJSON(body.content) })).data),
    }),
  },
  // memos/live-data before memos/:id so the static path isn't shadowed.
  { method: "GET", re: /^\/api\/memos\/live-data$/, handler: async ({ query }) => memosLiveData(query) },
  {
    method: "GET",
    re: /^\/api\/memos\/(?<id>[^/]+)$/,
    handler: async ({ params }) => ({ memo: jsonMemo((await client.models.PolicyMemo.get({ id: params.id })).data) }),
  },
  {
    method: "PATCH",
    re: /^\/api\/memos\/(?<id>[^/]+)$/,
    handler: async ({ params, body }) => ({
      memo: jsonMemo(
        (await client.models.PolicyMemo.update({
          id: params.id,
          ...body,
          ...(body.content !== undefined ? { content: toAWSJSON(body.content) } : {}),
        })).data,
      ),
    }),
  },
  {
    method: "DELETE",
    re: /^\/api\/memos\/(?<id>[^/]+)$/,
    handler: async ({ params }) => {
      await client.models.PolicyMemo.delete({ id: params.id });
      return { ok: true };
    },
  },
  // AI memo generation → memo-generate Lambda (custom mutation).
  {
    method: "POST",
    re: /^\/api\/memos\/generate$/,
    handler: async ({ body }) => {
      const res: any = await client.mutations.generatePolicyMemo({
        memoType: body.memoType,
        year: body.year,
        month: body.month ?? null,
        title: body.title,
        category: body.category,
      });
      if (res?.errors?.length) throw new Error(res.errors[0]?.message ?? "memo generation failed");
      return { memo: unwrapJson(res.data) };
    },
  },

  // ── Classification rules (GlobalConfig key 'classification_rules') ──
  {
    method: "GET",
    re: /^\/api\/rules$/,
    handler: async () => {
      const cfg = (await listAll(client.models.GlobalConfig, { filter: { key: { eq: "classification_rules" } } }))[0];
      if (cfg?.value) {
        try {
          return JSON.parse(cfg.value);
        } catch {
          /* fall through */
        }
      }
      return DEFAULT_RULES;
    },
  },
  {
    method: "PUT",
    re: /^\/api\/rules$/,
    handler: async ({ body }) => {
      const rules = body?.rules ?? body;
      await upsertConfig("classification_rules", JSON.stringify(rules), "Classification Rules");
      return rules;
    },
  },
  {
    method: "DELETE",
    re: /^\/api\/rules$/,
    handler: async () => {
      await upsertConfig("classification_rules", JSON.stringify(DEFAULT_RULES), "Classification Rules");
      return DEFAULT_RULES;
    },
  },

  // ── Jira integration ──
  // Data-only (GlobalConfig read/write) run client-side here; the credential-
  // bearing actions (test/fields/sync/sync-users) can't run in the browser
  // (CORS to *.atlassian.net) so they delegate to the jira-proxy Lambda.
  { method: "GET", re: /^\/api\/integrations\/jira-config$/, handler: async () => getJiraConfig() },
  {
    method: "POST",
    re: /^\/api\/integrations\/jira-config$/,
    handler: async ({ query, body }) => {
      const action = query.get("action");
      if (action === "test" || action === "fields") return jiraProxy(action);
      return saveJiraConfig(body);
    },
  },
  { method: "GET", re: /^\/api\/integrations\/jira-sync$/, handler: async () => getJiraLastSync() },
  {
    method: "POST",
    re: /^\/api\/integrations\/jira-sync$/,
    handler: async () => {
      // Browser-orchestrated chunk loop — one Lambda call per few Jira pages.
      const r = await jiraSyncFull();
      // A framework-level failure comes back as { ok:false, error } — re-throw so
      // the page shows it as a sync error (red) rather than a green "success".
      // The Lambda's own "not configured" result carries { configRequired } and
      // is passed through untouched (the page handles it).
      if (r && r.ok === false) throw new Error(r.error || r.message || "Jira sync failed");
      return r;
    },
  },
  { method: "POST", re: /^\/api\/integrations\/jira\/sync-users$/, handler: async () => jiraProxy("sync-users") },
  // Period import: preview (query Jira, bucket tickets — no writes) then import
  // (persist selected tickets + snapshot costs). Both ORCHESTRATED in the
  // browser (jiraPreviewFull/jiraImportFull loop small Lambda chunks) so the
  // full universe / any import size works despite AppSync's 30s resolver cap.
  // The Lambda signals a user-facing failure with { __error, __status }; convert
  // that to a non-200 JSON body { error } so the page's `if (!res.ok)` triggers.
  {
    method: "POST",
    re: /^\/api\/integrations\/jira\/preview$/,
    handler: async ({ body }) => {
      const r = await jiraPreviewFull(body);
      if (r && r.__error) return { __status: r.__status || 500, error: r.__error };
      if (r && r.ok === false) return { __status: 500, error: r.error || r.message || "Jira preview failed" };
      return r;
    },
  },
  {
    method: "POST",
    re: /^\/api\/integrations\/jira\/import$/,
    handler: async ({ body }) => {
      const r = await jiraImportFull(body);
      if (r && r.__error) return { __status: r.__status || 500, error: r.__error };
      if (r && r.ok === false) return { __status: 500, error: r.error || r.message || "Jira import failed" };
      return r;
    },
  },
  // Single-ticket live detail for the JiraTicketSlideOver audit view.
  {
    method: "GET",
    re: /^\/api\/integrations\/jira\/ticket\/(?<key>[^/]+)$/,
    handler: async ({ params }) => {
      const r = await jiraProxy("ticket", { key: params.key });
      if (r && r.__error) return { __status: r.__status || 500, error: r.__error };
      if (r && r.ok === false) return { __status: 500, error: r.error || r.message || "Jira ticket fetch failed" };
      return r;
    },
  },

  // ── GitHub integration (events/repos data; sync → github-sync Lambda) ──
  { method: "GET", re: /^\/api\/integrations\/github\/events$/, handler: async ({ query }) => githubEvents(query) },
  { method: "GET", re: /^\/api\/integrations\/github\/repos$/, handler: async () => githubRepos() },
  { method: "POST", re: /^\/api\/integrations\/github\/repos$/, handler: async ({ body }) => addGithubRepo(body) },
  { method: "DELETE", re: /^\/api\/integrations\/github\/repos$/, handler: async ({ body }) => deleteGithubRepo(body) },
  { method: "PATCH", re: /^\/api\/integrations\/github\/repos$/, handler: async ({ body }) => patchGithubRepo(body) },
  { method: "GET", re: /^\/api\/integrations\/github\/sync$/, handler: async () => githubSyncStatus() },
  {
    method: "POST",
    re: /^\/api\/integrations\/github\/sync$/,
    handler: async () => {
      const r: any = await client.mutations.githubSync({});
      if (r?.errors?.length) throw new Error(r.errors[0]?.message ?? "GitHub sync failed");
      return unwrapJson(r.data);
    },
  },

  // ── R&D contract research entries ──
  {
    method: "GET",
    re: /^\/api\/rd-credit\/contractors$/,
    handler: async ({ query }) => {
      const year = query.get("year");
      const all = await listAll(client.models.ContractResearch);
      const entries = all
        .filter((e) => (year ? e.year === Number(year) : true))
        .sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || String(a.period).localeCompare(String(b.period)));
      return { entries };
    },
  },
  {
    method: "POST",
    re: /^\/api\/rd-credit\/contractors$/,
    handler: async ({ body }) => ({ entry: (await client.models.ContractResearch.create(body)).data }),
  },
  {
    method: "PATCH",
    re: /^\/api\/rd-credit\/contractors\/(?<id>[^/]+)$/,
    handler: async ({ params, body }) => ({
      entry: (await client.models.ContractResearch.update({ id: params.id, ...body })).data,
    }),
  },
  {
    method: "DELETE",
    re: /^\/api\/rd-credit\/contractors\/(?<id>[^/]+)$/,
    handler: async ({ params }) => {
      await client.models.ContractResearch.delete({ id: params.id });
      return { ok: true };
    },
  },

  // ── Fiscal-year config + period bounds ──
  {
    method: "GET",
    re: /^\/api\/config\/fiscal-year$/,
    handler: async () => {
      const [cfg, periods] = await Promise.all([
        listAll(client.models.GlobalConfig, { filter: { key: { eq: "FISCAL_YEAR_START_MONTH" } } }),
        listAll(client.models.AccountingPeriod),
      ]);
      const fiscalYearStartMonth = cfg[0]?.value ? parseInt(cfg[0].value, 10) || 1 : 1;
      let periodBounds: { oldestMonth: number; oldestYear: number; newestMonth: number; newestYear: number } | null =
        null;
      if (periods.length) {
        const sorted = [...periods].sort((a, b) => a.year - b.year || a.month - b.month);
        const oldest = sorted[0];
        const newest = sorted[sorted.length - 1];
        periodBounds = {
          oldestMonth: oldest.month,
          oldestYear: oldest.year,
          newestMonth: newest.month,
          newestYear: newest.year,
        };
      }
      return { fiscalYearStartMonth, periodBounds };
    },
  },

  // ── Misc: logo, global search, SBC register ──
  { method: "GET", re: /^\/api\/config\/logo$/, handler: async () => getLogo() },
  { method: "GET", re: /^\/api\/search$/, handler: async ({ query }) => search(query) },
  { method: "GET", re: /^\/api\/sbc-register$/, handler: async () => sbcRegister() },

  // ── Admin LLM config + model list ──
  { method: "GET", re: /^\/api\/admin\/llm-config$/, handler: async () => getLlmConfig() },
  { method: "POST", re: /^\/api\/admin\/llm-config$/, handler: async ({ body }) => postLlmConfig(body) },
  { method: "DELETE", re: /^\/api\/admin\/llm-config$/, handler: async () => deleteLlmConfig() },
  { method: "POST", re: /^\/api\/admin\/llm-models$/, handler: async ({ body }) => llmModels(body) },

  // ── Admin: User registry + roles + GlobalConfig (provisioning) ──
  { method: "GET", re: /^\/api\/admin$/, handler: async () => getAdmin() },
  { method: "PUT", re: /^\/api\/admin$/, handler: async ({ body }) => putAdmin(body) },
  // Logic Flow page's node editor PUTs here with {type:'config', key, value,
  // label} — same shape putAdmin's config branch handles. (The source app had
  // no such route; the editor silently failed there.)
  { method: "PUT", re: /^\/api\/admin\/config$/, handler: async ({ body }) => putAdmin(body) },
  { method: "POST", re: /^\/api\/admin$/, handler: async ({ body }) => postAdmin(body) },

  // ── Dashboard aggregation (client-side, ported from /api/dashboard) ──
  {
    method: "GET",
    re: /^\/api\/dashboard$/,
    handler: async ({ query }) => dashboardHandler(query),
  },

  // ── Engineering health ──
  { method: "GET", re: /^\/api\/engineering-health$/, handler: async ({ query }) => engineeringHealth(query) },

  // ── Audit & Compliance (data views; export + AI commentary are follow-ups) ──
  { method: "GET", re: /^\/api\/audit\/anomalies$/, handler: async () => auditAnomalies() },
  { method: "GET", re: /^\/api\/audit\/pack$/, handler: async ({ query }) => auditPack(query) },
  { method: "GET", re: /^\/api\/audit\/commentary$/, handler: async ({ query }) => auditCommentary(query) },
  { method: "GET", re: /^\/api\/audit\/asu-report$/, handler: async () => asuReport() },
  { method: "GET", re: /^\/api\/logic-flow$/, handler: async () => logicFlow() },
  { method: "GET", re: /^\/api\/audit\/export$/, handler: async ({ query }) => auditExport(query) },
  { method: "GET", re: /^\/api\/auditor\/package$/, handler: async ({ query }) => auditorPackage(query) },

  // ── AI flux/variance analysis → flux-analysis Lambda ──
  {
    method: "POST",
    re: /^\/api\/reports\/flux-analysis$/,
    handler: async ({ body }) => {
      const res: any = await client.mutations.fluxAnalysis({ comparisonData: JSON.stringify(body.comparisonData), prompt: body.prompt, labelA: body.labelA, labelB: body.labelB });
      if (res?.errors?.length) throw new Error(res.errors[0]?.message ?? "flux analysis failed");
      return unwrapJson(res.data);
    },
  },

  // ── Cost allocation + ticket matrix ──
  { method: "GET", re: /^\/api\/cost-allocation\/ticket-matrix$/, handler: async () => ticketMatrix() },
  { method: "GET", re: /^\/api\/cost-allocation$/, handler: async () => costAllocation() },

  // ── Wizard period projects + R&D Form 6765 ──
  { method: "GET", re: /^\/api\/wizard\/period-projects$/, handler: async ({ query }) => periodProjects(query) },
  { method: "GET", re: /^\/api\/rd-credit\/form6765$/, handler: async ({ query }) => form6765(query) },
  { method: "GET", re: /^\/api\/rd-credit\/section174$/, handler: async ({ query }) => section174(query) },

  // ── Reports (static report paths before the :slug dispatcher) ──
  { method: "GET", re: /^\/api\/reports\/portfolio$/, handler: async ({ query }) => portfolio(query) },
  { method: "GET", re: /^\/api\/reports\/forecast$/, handler: async () => forecast() },
  { method: "GET", re: /^\/api\/reports\/amort-forecast$/, handler: async () => amortForecast() },
  { method: "GET", re: /^\/api\/reports\/amortization-schedule$/, handler: async ({ query }) => amortizationSchedule(query) },
  { method: "GET", re: /^\/api\/reports\/budget-vs-actuals$/, handler: async () => budgetVsActuals() },
  { method: "PATCH", re: /^\/api\/reports\/budget-vs-actuals$/, handler: async ({ body }) => patchBudgetTarget(body) },
  { method: "GET", re: /^\/api\/reports\/period-comparison$/, handler: async ({ query }) => periodComparison(query) },
  { method: "GET", re: /^\/api\/reports\/(?<slug>[^/]+)$/, handler: async ({ params }) => slugReport(params.slug) },

  // ── Developers (list w/ stats, detail, CRUD) ──
  { method: "GET", re: /^\/api\/developers$/, handler: async ({ query }) => listDevelopers(query) },
  {
    method: "POST",
    re: /^\/api\/developers$/,
    handler: async ({ body }) => {
      const jiraUserId = String(body.jiraUserId || "").trim();
      return (
        await client.models.Developer.create({
          name: String(body.name).trim(),
          email: String(body.email).trim().toLowerCase(),
          // GSI key — only set when non-empty (sparse index); DynamoDB rejects "".
          ...(jiraUserId ? { jiraUserId } : {}),
          role: body.role,
          monthlySalary: Number(body.monthlySalary) || 0,
          fringeBenefitRate: Number(body.fringeBenefitRate) || 0.25,
          stockCompAllocation: Number(body.stockCompAllocation) || 0,
          isActive: true,
        })
      ).data;
    },
  },
  {
    method: "PUT",
    re: /^\/api\/developers$/,
    handler: async ({ body }) => (await client.models.Developer.update(body)).data,
  },
  {
    method: "POST",
    re: /^\/api\/developers\/bulk-create$/,
    handler: async ({ body }) => {
      const rows: any[] = Array.isArray(body) ? body : body?.developers ?? [];
      let created = 0, skipped = 0;
      const errors: string[] = [];
      // Skip rows whose email already exists — a retried "Add & Import" used to
      // create the same developers twice (DynamoDB enforces no uniqueness).
      const existingEmails = new Set(
        (await listAll(client.models.Developer)).map((d: any) => String(d.email).trim().toLowerCase()),
      );
      const seen = new Set<string>();
      const toCreate = rows.filter((r) => {
        const email = String(r?.email || "").trim().toLowerCase();
        if (!email) { errors.push("Skipped a row with no email"); return false; }
        if (existingEmails.has(email) || seen.has(email)) { skipped++; return false; }
        seen.add(email);
        return true;
      });
      // Parallel chunks — one serial round-trip per row made big rosters crawl.
      for (let i = 0; i < toCreate.length; i += 25) {
        await Promise.all(toCreate.slice(i, i + 25).map(async (r) => {
          const email = String(r?.email || "").trim().toLowerCase();
          // Developer requires name/email/role — the modal only sends name+email,
          // so fill role with a default. jiraUserId is a GSI key, so only set it
          // when non-empty (sparse index); DynamoDB rejects "" for index keys.
          const jiraUserId = String(r?.jiraUserId || "").trim();
          const res: any = await client.models.Developer.create({
            name: String(r?.name || email.split("@")[0]).trim(),
            email,
            ...(jiraUserId ? { jiraUserId } : {}),
            role: String(r?.role || "ENG").toUpperCase(),
            monthlySalary: Number(r?.monthlySalary) || 0,
            fringeBenefitRate: Number(r?.fringeBenefitRate) || 0.25,
            stockCompAllocation: Number(r?.stockCompAllocation) || 0,
            isActive: true,
          });
          if (res?.errors?.length) {
            errors.push(`${email}: ${res.errors.map((e: any) => e?.message).filter(Boolean).join("; ")}`);
          } else if (res?.data) {
            created++;
          }
        }));
      }
      return { created, skipped, errors };
    },
  },
  { method: "GET", re: /^\/api\/developers\/(?<id>[^/]+)$/, handler: async ({ params }) => getDeveloper(params.id) },
  {
    method: "PATCH",
    re: /^\/api\/developers\/(?<id>[^/]+)$/,
    handler: async ({ params, body }) => (await client.models.Developer.update({ id: params.id, ...body })).data,
  },

  // ── Projects (list w/ posted-JE rollups, cost-by-type, CRUD) ──
  { method: "GET", re: /^\/api\/projects$/, handler: async () => listProjects() },
  { method: "GET", re: /^\/api\/projects\/cost-by-type$/, handler: async ({ query }) => costByType(query) },
  {
    method: "POST",
    re: /^\/api\/projects$/,
    handler: async ({ body }) => {
      const epicKey = body.epicKey || `LEGACY-${String(Math.floor(performance.now())).slice(-5)}`;
      // Logic Matrix: when the form doesn't specify a life, use the configured
      // default rather than the model's hard-coded 36.
      const defaultAmortLife = body.amortizationMonths == null
        ? parseInt((await findGlobalConfig("DEFAULT_AMORTIZATION_LIFE"))?.value ?? "36", 10) || 36
        : null;
      const project = (
        await client.models.Project.create({
          name: body.name,
          description: body.description || null,
          epicKey,
          status: body.status,
          isCapitalizable: body.isCapitalizable,
          amortizationMonths: body.amortizationMonths ?? defaultAmortLife,
          startDate: body.startDate ? new Date(body.startDate).toISOString() : null,
          launchDate: body.launchDate ? new Date(body.launchDate).toISOString() : null,
          startingBalance: body.startingBalance,
          startingAmortization: body.startingAmortization,
          ...(body.parentProjectId && { parentProjectId: body.parentProjectId }),
        })
      ).data;
      if (Array.isArray(body.amortizationSchedule) && body.amortizationSchedule.length && project) {
        for (const row of body.amortizationSchedule)
          await client.models.AmortizationOverride.create({ projectId: project.id, month: row.month, year: row.year, charge: row.charge });
      }
      return project;
    },
  },
  {
    method: "PUT",
    re: /^\/api\/projects$/,
    handler: async ({ body }) => {
      const data: any = { id: body.id };
      for (const k of ["name", "description", "status", "isCapitalizable", "overrideReason", "startingBalance", "startingAmortization", "amortizationMonths", "mgmtAuthorized", "probableToComplete", "isQRE"])
        if (body[k] !== undefined) data[k] = body[k];
      if (body.startDate !== undefined) data.startDate = body.startDate ? new Date(body.startDate).toISOString() : null;
      if (body.launchDate !== undefined) data.launchDate = body.launchDate ? new Date(body.launchDate).toISOString() : null;
      return (await client.models.Project.update(data)).data;
    },
  },
  // Project detail sub-routes (after cost-by-type so the static path isn't shadowed by :id).
  { method: "GET", re: /^\/api\/projects\/(?<id>[^/]+)\/tickets$/, handler: async ({ params }) => getProjectTickets(params.id) },
  { method: "GET", re: /^\/api\/projects\/(?<id>[^/]+)\/amortization$/, handler: async ({ params }) => getProjectAmortization(params.id) },
  { method: "PUT", re: /^\/api\/projects\/(?<id>[^/]+)\/amortization$/, handler: async ({ params, body }) => putProjectAmortization(params.id, body) },
  { method: "GET", re: /^\/api\/projects\/(?<id>[^/]+)\/audit-trail$/, handler: async ({ params }) => getProjectAuditTrail(params.id) },
  { method: "GET", re: /^\/api\/projects\/(?<id>[^/]+)$/, handler: async ({ params }) => getProject(params.id) },

  // ── Tickets (list w/ amort + audit cost, detail w/ schedule) ──
  { method: "GET", re: /^\/api\/tickets$/, handler: async ({ query }) => listTickets(query) },
  { method: "GET", re: /^\/api\/tickets\/(?<id>[^/]+)$/, handler: async ({ params }) => getTicket(params.id) },

  // ── Team view ──
  { method: "GET", re: /^\/api\/teams$/, handler: async ({ query }) => teamView(query) },

  // ── Accounting view endpoints (specific paths before :id so they aren't shadowed) ──
  { method: "GET", re: /^\/api\/accounting\/periods$/, handler: async () => listPeriods() },
  { method: "GET", re: /^\/api\/accounting\/roll-forward$/, handler: async ({ query }) => rollForward(query) },
  { method: "GET", re: /^\/api\/accounting\/financial-report$/, handler: async ({ query }) => financialReport(query) },
  { method: "GET", re: /^\/api\/accounting\/quarterly-pl$/, handler: async ({ query }) => quarterlyPl(query) },
  { method: "GET", re: /^\/api\/accounting\/payroll-audit$/, handler: async ({ query }) => payrollAudit(query) },
  { method: "GET", re: /^\/api\/accounting\/export$/, handler: async ({ query }) => accountingExport(query) },
  { method: "GET", re: /^\/api\/accounting\/checklist$/, handler: async ({ query }) => accountingChecklist(query) },
  { method: "POST", re: /^\/api\/accounting\/control$/, handler: async ({ body }) => periodControlAction(body) },
  { method: "GET", re: /^\/api\/accounting\/intacct-export$/, handler: async ({ query }) => intacctExport(query) },
  { method: "GET", re: /^\/api\/integrations\/intacct-config$/, handler: async () => getIntacctConfig() },
  { method: "POST", re: /^\/api\/integrations\/intacct-config$/, handler: async ({ body }) => saveIntacctConfig(body) },
  { method: "GET", re: /^\/api\/accounting\/(?<id>[^/]+)\/entries$/, handler: async ({ params }) => getPeriodEntries(params.id) },
  { method: "GET", re: /^\/api\/accounting\/(?<id>[^/]+)$/, handler: async ({ params }) => getJournalEntry(params.id) },

  // ── Payroll register ──
  { method: "GET", re: /^\/api\/payroll-register\/periods$/, handler: async () => payrollPeriods() },
  { method: "GET", re: /^\/api\/payroll-register\/period$/, handler: async ({ query }) => payrollPeriod(query.get("id") ?? "") },
  { method: "GET", re: /^\/api\/payroll-register$/, handler: async () => payrollRegister() },
  { method: "POST", re: /^\/api\/payroll-register\/import$/, handler: async ({ body }) => payrollRegisterImport(body) },

  // ── CSV imports (roster + payroll developer updates) ──
  { method: "POST", re: /^\/api\/integrations\/roster-csv$/, handler: async ({ body }) => rosterCsv(body as FormData) },

  // ── Accounting: period summary (GET), status (PATCH), close (POST → Lambda) ──
  { method: "GET", re: /^\/api\/accounting$/, handler: async () => accountingSummary() },
  { method: "PATCH", re: /^\/api\/accounting$/, handler: async ({ body }) => updatePeriodStatus(body) },
  {
    method: "POST",
    re: /^\/api\/accounting$/,
    handler: async ({ body }) => {
      const res: any = await client.mutations.closePeriod({ month: body.month, year: body.year });
      if (res?.errors?.length) throw new Error(res.errors[0]?.message ?? "period close failed");
      return unwrapJson(res.data);
    },
  },
];

/**
 * Custom mutations/queries declared `.returns(a.json())` map to AppSync's
 * AWSJSON scalar, which can arrive as a raw JSON *string* rather than a parsed
 * object (version-dependent in aws-amplify). Callers that read fields off the
 * result (`.ok`, `.message`, …) get `undefined` from a string — the root cause
 * of the detail-less Jira "Test Connection" error. Normalize defensively.
 */
function unwrapJson(data: unknown): unknown {
  if (typeof data === "string") {
    try {
      return JSON.parse(data);
    } catch {
      return data;
    }
  }
  return data;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// ── GET response cache + in-flight dedup ──
// Route handlers assemble responses from full-table reads, and pages
// re-request the same endpoints on every navigation (often several components
// requesting the same endpoint concurrently). Cache successful GET payloads
// briefly and coalesce identical in-flight requests. Every /api mutation
// clears this cache AND the GlobalConfig cache — both before the handler runs
// (so the mutation reads fresh rows) and after it completes (so subsequent
// GETs recompute).
const GET_CACHE_TTL_MS = 30_000;
// Never cache: integration proxies + sync-status polling, exports, search.
const UNCACHEABLE_GET = /^\/api\/(integrations\/|search$|auditor\/package$)|\/export$/;
const getCache = new Map<string, { ts: number; payload: unknown }>();
const inflightGets = new Map<string, Promise<unknown>>();
// Bumped on every invalidation; a GET that was already in flight when a
// mutation landed must not write its (pre-mutation) payload into the cache.
let cacheGeneration = 0;

function invalidateApiCaches(): void {
  cacheGeneration++;
  getCache.clear();
  inflightGets.clear();
  invalidateConfigCache();
}

let installed = false;

export function installApiAdapter() {
  if (installed) return;
  installed = true;
  const orig = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let u: URL;
    try {
      u = new URL(url, window.location.origin);
    } catch {
      return orig(input, init);
    }
    if (!u.pathname.startsWith("/api/")) return orig(input, init);

    const method = (init?.method ?? "GET").toUpperCase();
    let body: any = undefined;
    if (init?.body instanceof FormData) {
      body = init.body; // multipart (file uploads) — handlers read fields off the FormData
    } else if (init?.body && typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = undefined;
      }
    }

    const cacheable = method === "GET" && !UNCACHEABLE_GET.test(u.pathname);
    const cacheKey = u.pathname + u.search;
    if (cacheable) {
      const hit = getCache.get(cacheKey);
      if (hit && Date.now() - hit.ts < GET_CACHE_TTL_MS) return jsonResponse(hit.payload, 200);
    }

    for (const route of routes) {
      if (route.method !== method) continue;
      const m = route.re.exec(u.pathname);
      if (!m) continue;
      if (method !== "GET") invalidateApiCaches();
      const startedGeneration = cacheGeneration;
      try {
        let exec = cacheable ? inflightGets.get(cacheKey) : undefined;
        if (!exec) {
          exec = route.handler({
            params: (m.groups as Record<string, string>) ?? {},
            query: u.searchParams,
            body,
            method,
          });
          if (cacheable) {
            inflightGets.set(cacheKey, exec);
            exec.finally(() => inflightGets.delete(cacheKey)).catch(() => {});
          }
        }
        const payload = await exec;
        // Handlers may return a raw text body (e.g. a CSV download).
        if (payload && typeof payload === "object" && "__csv" in payload) {
          const p = payload as { __csv: string; __filename?: string };
          return new Response(p.__csv, {
            status: 200,
            headers: { "content-type": "text/csv; charset=utf-8", ...(p.__filename ? { "content-disposition": `attachment; filename="${p.__filename}"` } : {}) },
          });
        }
        // Handlers may set __status to override the default status code.
        if (payload && typeof payload === "object" && "__status" in payload) {
          const { __status, ...rest } = payload as Record<string, unknown>;
          return jsonResponse(rest, Number(__status));
        }
        if (cacheable && startedGeneration === cacheGeneration) getCache.set(cacheKey, { ts: Date.now(), payload });
        return jsonResponse(payload, method === "POST" ? 201 : 200);
      } catch (e) {
        return jsonResponse({ error: (e as Error).message || "Adapter error" }, 500);
      } finally {
        if (method !== "GET") invalidateApiCaches();
      }
    }

    // Not yet ported — surface clearly instead of a confusing network 404.
    console.warn(`[api-adapter] unmapped ${method} ${u.pathname}`);
    return jsonResponse({ error: `Not implemented in adapter: ${method} ${u.pathname}` }, 501);
  };
}
