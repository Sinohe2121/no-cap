import { getAmplifyDataClientConfig } from "@aws-amplify/backend/function/runtime";
import { env } from "$amplify/env/dashboard-summary";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../data/resource";

// Configure the Amplify Data client for this Lambda from the generated env
// (reads the schema/endpoint the function was granted via allow.resource).
const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

// Imported after configure so the aggregation receives a ready client.
import { dashboardAggregate } from "./aggregate";

export const handler: Schema["dashboardSummary"]["functionHandler"] = async (event) => {
  const { start, end } = event.arguments;
  // Defensive: bad dates fall back to the handler's defaults (Jan 1 → now)
  // rather than NaN-poisoning the aggregation.
  const valid = (s: string | null | undefined) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
  const result = await dashboardAggregate(client, valid(start), valid(end));
  // Returned as JSON (the custom query declares `.returns(a.json())`).
  return result as unknown as ReturnType<typeof JSON.parse>;
};
