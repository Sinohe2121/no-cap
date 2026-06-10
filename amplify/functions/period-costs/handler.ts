import { getAmplifyDataClientConfig } from "@aws-amplify/backend/function/runtime";
import { env } from "$amplify/env/period-costs";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../data/resource";

// Configure the Amplify Data client for this Lambda from the generated env
// (reads the schema/endpoint the function was granted via allow.resource).
const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

// Imported after configure so the engine receives a ready client.
import { calculatePeriodCosts } from "./calc";

export const handler: Schema["calculatePeriodCosts"]["functionHandler"] = async (event) => {
  const { month, year } = event.arguments;
  if (!month || !year) {
    throw new Error("month and year are required");
  }
  // month=13 would silently roll into January of the next year via new Date().
  if (!Number.isInteger(month) || month < 1 || month > 12) throw new Error(`month must be 1-12 (got ${month})`);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new Error(`year must be a 4-digit year (got ${year})`);
  const results = await calculatePeriodCosts(client, month, year);
  // Returned as JSON (the custom query declares `.returns(a.json())`).
  return results as unknown as ReturnType<typeof JSON.parse>;
};
