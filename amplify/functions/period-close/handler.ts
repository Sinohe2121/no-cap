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
  const result = await closePeriod(client, month, year);
  return result as unknown as ReturnType<typeof JSON.parse>;
};
