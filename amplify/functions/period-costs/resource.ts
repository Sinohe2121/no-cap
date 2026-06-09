import { defineFunction } from "@aws-amplify/backend";

/**
 * period-costs — the central cost-allocation engine, ported from the
 * pre-workbench src/lib/calculations.ts. Reads Developers, Payroll, Tickets,
 * Projects and GlobalConfig from Amplify Data and returns the per-developer
 * cost breakdown for a period. Exposed as the `calculatePeriodCosts` custom
 * query (see amplify/data/resource.ts). This is the canonical pattern every
 * other compute Lambda in the port follows.
 */
export const periodCosts = defineFunction({
  name: "period-costs",
  timeoutSeconds: 120,
  memoryMB: 1024,
});
