import { getAmplifyDataClientConfig } from "@aws-amplify/backend/function/runtime";
import { env } from "$amplify/env/period-close";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../data/resource";

const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

import { closePeriod } from "./close";

export const handler: Schema["closePeriod"]["functionHandler"] = async (event) => {
  const { month, year } = event.arguments;
  if (!month || !year) throw new Error("month and year are required");
  // month=13 would silently roll into January of the next year via new Date().
  if (!Number.isInteger(month) || month < 1 || month > 12) throw new Error(`month must be 1-12 (got ${month})`);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new Error(`year must be a 4-digit year (got ${year})`);
  const result = await closePeriod(client, month, year);
  return result as unknown as ReturnType<typeof JSON.parse>;
};
