import { getAmplifyDataClientConfig } from "@aws-amplify/backend/function/runtime";
import { env } from "$amplify/env/reports-aggregate";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../data/resource";

// Configure the Amplify Data client for this Lambda from the generated env
// (reads the schema/endpoint the function was granted via allow.resource).
const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

// Imported after configure so the aggregations receive a ready client.
import { portfolio, costAllocation, ticketMatrix } from "./aggregate";

export const handler: Schema["reportsAggregate"]["functionHandler"] = async (event) => {
  const { action, start, end } = event.arguments;
  // Defensive: bad dates fall back to the aggregation defaults (Jan 1 → now)
  // rather than NaN-poisoning the math.
  const valid = (s: string | null | undefined) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
  let result: unknown;
  switch (action) {
    case "portfolio":
      result = await portfolio(client, valid(start), valid(end));
      break;
    case "cost-allocation":
      result = await costAllocation(client);
      break;
    case "ticket-matrix":
      result = await ticketMatrix(client);
      break;
    default:
      throw new Error(`Unknown reports action: ${action}`);
  }
  // Returned as JSON (the custom query declares `.returns(a.json())`).
  return result as ReturnType<typeof JSON.parse>;
};
