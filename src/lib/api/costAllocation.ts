/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/cost-allocation[...] — thin wrappers over the `reportsAggregate`
 * custom query. The matrix aggregations used to run here in the browser
 * (five-plus full-table reads per uncached load); they now run server-side in
 * the reports-aggregate Lambda (amplify/functions/reports-aggregate). The
 * fetch adapter's 30s GET cache sits on top of these calls.
 */
import { client, jsonField } from "./_shared";

async function reportsQuery(action: string): Promise<any> {
  const res: any = await (client as any).queries.reportsAggregate({ action });
  if (res?.errors?.length) throw new Error(res.errors[0]?.message ?? `${action} aggregation failed`);
  // a.json() returns can arrive as a JSON string depending on client version.
  return jsonField(res.data);
}

export async function ticketMatrix(): Promise<any> {
  return reportsQuery("ticket-matrix");
}

export async function costAllocation(): Promise<any> {
  return reportsQuery("cost-allocation");
}
