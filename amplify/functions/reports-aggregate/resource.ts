import { defineFunction } from "@aws-amplify/backend";

/**
 * reports-aggregate — the heavy report aggregations (asset portfolio,
 * cost-allocation matrix, ticket matrix), moved server-side. Same rationale
 * as dashboard-summary: these views pulled five-plus full tables into the
 * browser per uncached load and joined them in-page. One Lambda multiplexes
 * the three read-only actions (the jiraProxy pattern), exposed as the
 * `reportsAggregate` custom query.
 */
export const reportsAggregate = defineFunction({
  name: "reports-aggregate",
  timeoutSeconds: 60,
  memoryMB: 1024,
});
