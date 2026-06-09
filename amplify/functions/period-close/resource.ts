import { defineFunction } from "@aws-amplify/backend";

/**
 * period-close — generates a period's journal entries (the "Start Next Period"
 * workflow), ported from the POST in src/app/api/accounting/route.ts. Heavy
 * multi-table write; reuses the period-costs engine. No new deps / no secrets.
 * Exposed as the `closePeriod(month, year)` custom mutation.
 */
export const periodClose = defineFunction({
  name: "period-close",
  timeoutSeconds: 180,
  memoryMB: 1024,
});
