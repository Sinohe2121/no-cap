/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Shared DynamoDB-via-Amplify-Data helpers for the backend Lambdas.
 * (Previously copy-pasted into period-costs/calc.ts, period-close/close.ts and
 * memo-generate/handler.ts with drifting implementations.)
 */

/** Paginate an Amplify model .list() to completion (lists page at ~1000 rows). */
export async function listAll(model: any, options: Record<string, any> = {}): Promise<any[]> {
  const out: any[] = [];
  let nextToken: string | null | undefined = undefined;
  do {
    const res: any = await model.list({ ...options, nextToken, limit: 1000 });
    if (res?.data) out.push(...res.data);
    nextToken = res?.nextToken;
  } while (nextToken);
  return out;
}

/** Paginate a filtered list until the first match (early exit — cheaper than
 *  listAll when one row is wanted). `limit: 1` + filter is broken on DynamoDB
 *  (limit caps rows scanned BEFORE the filter), which made these lookups miss
 *  existing rows. */
export async function findFirst(model: any, filter: Record<string, unknown>): Promise<any | null> {
  let nextToken: string | null | undefined = undefined;
  do {
    const res: any = await model.list({ filter, nextToken, limit: 1000 });
    if (res?.data?.length) return res.data[0];
    nextToken = res?.nextToken;
  } while (nextToken);
  return null;
}

/** Run fn over items in parallel chunks of `size`. Sequential per-row writes
 *  for 1000+-row sets blow AppSync's hard 30s resolver cap. */
export async function inChunks<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}

/**
 * One full read of GlobalConfig as a key→value map. Every per-key lookup used
 * to be its own paginated filtered scan of the whole table (`limit: 1` +
 * filter is broken on DynamoDB — limit caps rows SCANNED before the filter),
 * so handlers reading 5-7 keys re-scanned the table 5-7 times.
 */
export async function loadConfigMap(client: any): Promise<Map<string, string>> {
  const rows = await listAll(client.models.GlobalConfig);
  const map = new Map<string, string>();
  for (const row of rows) if (row?.key != null && row.value != null) map.set(row.key, row.value);
  return map;
}
