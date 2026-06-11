import { defineFunction } from "@aws-amplify/backend";

/**
 * dashboard-summary — the dashboard KPI/chart aggregation, moved server-side.
 * The browser adapter used to pull six full tables (projects, developers,
 * payroll imports + entries, tickets, periods) over AppSync and aggregate
 * in-page; this Lambda does the same math next to the data and returns only
 * the shaped response. Exposed as the `dashboardSummary` custom query.
 */
export const dashboardSummary = defineFunction({
  name: "dashboard-summary",
  timeoutSeconds: 60,
  memoryMB: 1024,
});
