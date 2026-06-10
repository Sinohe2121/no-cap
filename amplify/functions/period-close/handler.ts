import { getAmplifyDataClientConfig } from "@aws-amplify/backend/function/runtime";
import { env } from "$amplify/env/period-close";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../data/resource";

const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

import { closePeriod, controlPeriod } from "./close";

// Serves BOTH the closePeriod mutation ({month, year}) and the periodControl
// mutation ({action, month, year}) — dispatch on the presence of `action`.
export const handler = async (event: {
  arguments: { month?: number | null; year?: number | null; action?: string | null };
  identity?: { claims?: Record<string, unknown>; username?: string } | null;
}) => {
  const { month, year } = event.arguments;
  if (!month || !year) throw new Error("month and year are required");
  // month=13 would silently roll into January of the next year via new Date().
  if (!Number.isInteger(month) || month < 1 || month > 12) throw new Error(`month must be 1-12 (got ${month})`);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new Error(`year must be a 4-digit year (got ${year})`);
  // Actor attribution: AppSync passes the caller's Cognito identity. Prefer the
  // email claim (human-readable in the ledger) over the opaque username.
  const identity = event.identity;
  const actor = String(identity?.claims?.email ?? identity?.username ?? "unknown");
  const result = event.arguments.action
    ? await controlPeriod(client, event.arguments.action, month, year, actor)
    : await closePeriod(client, month, year, actor);
  return result as unknown as ReturnType<typeof JSON.parse>;
};
