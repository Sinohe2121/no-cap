import { lazy, Suspense, type ReactNode } from "react";
import { BrowserRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import AppLayout from "@/AppLayout";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import "@/app/globals.css";

// All 42 pages, lazy-loaded. Paths mirror the old Next.js file-routing 1:1;
// [id]/[slug] dynamic segments become :id/:slug (param names preserved, so the
// pages' useParams() calls keep working through the next/navigation shim).
const Dashboard = lazy(() => import("@/app/dashboard/page"));
const Login = lazy(() => import("@/app/login/page"));

const Accounting = lazy(() => import("@/app/accounting/page"));
const AccountingJournal = lazy(() => import("@/app/accounting/journal-entries/page"));
const AccountingRollForward = lazy(() => import("@/app/accounting/roll-forward/page"));
const AccountingFinancialReporting = lazy(() => import("@/app/accounting/financial-reporting/page"));
const AccountingSettings = lazy(() => import("@/app/accounting/settings/page"));

const RdCredit = lazy(() => import("@/app/rd-credit/page"));
const EngineeringHealth = lazy(() => import("@/app/engineering-health/page"));
const Integrations = lazy(() => import("@/app/integrations/page"));
const Soc2 = lazy(() => import("@/app/soc2/page"));
const Audit = lazy(() => import("@/app/audit/page"));
const TeamView = lazy(() => import("@/app/team-view/page"));

const Tickets = lazy(() => import("@/app/tickets/page"));
const TicketDetail = lazy(() => import("@/app/tickets/[id]/page"));

const Memos = lazy(() => import("@/app/memos/page"));
const MemoDetail = lazy(() => import("@/app/memos/[id]/page"));

const Projects = lazy(() => import("@/app/projects/page"));
const ProjectsDetails = lazy(() => import("@/app/projects/details/page"));
const ProjectsList = lazy(() => import("@/app/projects/list/page"));
const ProjectsImport = lazy(() => import("@/app/projects/import/page"));
const ProjectDetail = lazy(() => import("@/app/projects/[id]/page"));
const ProjectTickets = lazy(() => import("@/app/projects/[id]/tickets/page"));

const Admin = lazy(() => import("@/app/admin/page"));
const AdminBranding = lazy(() => import("@/app/admin/branding/page"));
const AdminLlmConfig = lazy(() => import("@/app/admin/llm-config/page"));
const AdminFiscalYear = lazy(() => import("@/app/admin/fiscal-year/page"));
const AdminUsers = lazy(() => import("@/app/admin/users/page"));

const Reports = lazy(() => import("@/app/reports/page"));
const ReportsPeriodComparison = lazy(() => import("@/app/reports/period-comparison/page"));
const ReportsFluxAnalysis = lazy(() => import("@/app/reports/flux-analysis/page"));
const ReportSlug = lazy(() => import("@/app/reports/[slug]/page"));

const Developers = lazy(() => import("@/app/developers/page"));
const DevelopersRoster = lazy(() => import("@/app/developers/roster/page"));
const DevelopersCostAllocation = lazy(() => import("@/app/developers/cost-allocation/page"));
const DeveloperDetail = lazy(() => import("@/app/developers/[id]/page"));
const PayrollRegister = lazy(() => import("@/app/developers/payroll-register/page"));
const PayrollRegisterDetail = lazy(() => import("@/app/developers/payroll-register/[id]/page"));

const AuditPackage = lazy(() => import("@/app/audit-package/page"));
const AuditorPortal = lazy(() => import("@/app/auditor-portal/page"));
const AuditPackageLogicFlow = lazy(() => import("@/app/audit-package/logic-flow/page"));

// Catches render errors (notably lazy chunks that 404 after a deploy — the
// ErrorBoundary reloads once to pick up the new asset hashes) and clears the
// error state on navigation so one bad page doesn't wedge the whole app.
function RouteErrorBoundary({ children }: { children: ReactNode }) {
  const location = useLocation();
  return <ErrorBoundary resetKey={location.pathname}>{children}</ErrorBoundary>;
}

export default function App() {
  return (
    <BrowserRouter>
      <RouteErrorBoundary>
        <Suspense fallback={<div style={{ padding: "2rem" }}>Loading…</div>}>
          <Routes>
            {/* Login sits outside the app shell (normally unreachable — the
                AuthGate redirects to Okta before this renders). */}
            <Route path="/login" element={<Login />} />

            <Route element={<AppLayout />}>
              <Route path="/" element={<Navigate to="/dashboard" replace />} />
              <Route path="/dashboard" element={<Dashboard />} />

              <Route path="/accounting" element={<Accounting />} />
              <Route path="/accounting/journal-entries" element={<AccountingJournal />} />
              {/* Classification rules live inside Accounting Settings */}
              <Route path="/accounting/classification-rules" element={<Navigate to="/accounting/settings" replace />} />
              <Route path="/accounting/settings" element={<AccountingSettings />} />
              <Route path="/accounting/roll-forward" element={<AccountingRollForward />} />
              <Route path="/accounting/financial-reporting" element={<AccountingFinancialReporting />} />

              <Route path="/rd-credit" element={<RdCredit />} />
              <Route path="/engineering-health" element={<EngineeringHealth />} />
              <Route path="/integrations" element={<Integrations />} />
              <Route path="/soc2" element={<Soc2 />} />
              <Route path="/audit" element={<Audit />} />
              <Route path="/team-view" element={<TeamView />} />

              <Route path="/tickets" element={<Tickets />} />
              <Route path="/tickets/:id" element={<TicketDetail />} />

              <Route path="/memos" element={<Memos />} />
              <Route path="/memos/:id" element={<MemoDetail />} />

              <Route path="/projects" element={<Projects />} />
              <Route path="/projects/details" element={<ProjectsDetails />} />
              <Route path="/projects/list" element={<ProjectsList />} />
              <Route path="/projects/import" element={<ProjectsImport />} />
              <Route path="/projects/:id" element={<ProjectDetail />} />
              <Route path="/projects/:id/tickets" element={<ProjectTickets />} />

              <Route path="/admin" element={<Admin />} />
              <Route path="/admin/branding" element={<AdminBranding />} />
              {/* Accounting Settings moved out of the Admin Portal; keep old URL working */}
              <Route path="/admin/accounting-standard" element={<Navigate to="/accounting/settings" replace />} />
              <Route path="/admin/llm-config" element={<AdminLlmConfig />} />
              <Route path="/admin/fiscal-year" element={<AdminFiscalYear />} />
              <Route path="/admin/users" element={<AdminUsers />} />

              <Route path="/reports" element={<Reports />} />
              <Route path="/reports/period-comparison" element={<ReportsPeriodComparison />} />
              <Route path="/reports/flux-analysis" element={<ReportsFluxAnalysis />} />
              <Route path="/reports/:slug" element={<ReportSlug />} />

              <Route path="/developers" element={<Developers />} />
              <Route path="/developers/roster" element={<DevelopersRoster />} />
              <Route path="/developers/cost-allocation" element={<DevelopersCostAllocation />} />
              <Route path="/developers/:id" element={<DeveloperDetail />} />
              <Route path="/developers/payroll-register" element={<PayrollRegister />} />
              <Route path="/developers/payroll-register/:id" element={<PayrollRegisterDetail />} />

              <Route path="/audit-package" element={<AuditPackage />} />
              <Route path="/auditor-portal" element={<AuditorPortal />} />
              <Route path="/audit-package/logic-flow" element={<AuditPackageLogicFlow />} />

              <Route path="*" element={<Navigate to="/dashboard" replace />} />
            </Route>
          </Routes>
        </Suspense>
      </RouteErrorBoundary>
    </BrowserRouter>
  );
}
