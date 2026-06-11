/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * GET /api/dashboard — thin wrapper over the `dashboardSummary` custom query.
 * The KPI/chart aggregation used to run here in the browser (six full-table
 * reads over AppSync per uncached load); it now runs server-side in the
 * dashboard-summary Lambda (amplify/functions/dashboard-summary), which
 * returns only the shaped response. The fetch adapter's 30s GET cache sits
 * on top of this call.
 */
import { client, jsonField } from "./_shared";

export async function dashboardHandler(query: URLSearchParams): Promise<any> {
  const res: any = await (client as any).queries.dashboardSummary({
    start: query.get("start"),
    end: query.get("end"),
  });
  if (res?.errors?.length) throw new Error(res.errors[0]?.message ?? "dashboard aggregation failed");
  // a.json() returns can arrive as a JSON string depending on client version.
  return jsonField(res.data);
}
