import { getAmplifyDataClientConfig } from "@aws-amplify/backend/function/runtime";
import { env } from "$amplify/env/bamboohr";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../data/resource";

const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

import { bambooHr } from "./bamboo";

export const handler: Schema["bambooHr"]["functionHandler"] = async (event) => {
  const { action, rows } = event.arguments as any;
  try {
    const parsedRows = typeof rows === "string" ? JSON.parse(rows) : rows ?? [];
    return (await bambooHr(client, action || "preview", parsedRows)) as unknown as ReturnType<typeof JSON.parse>;
  } catch (err) {
    return { error: err instanceof Error ? err.message : "BambooHR request failed" } as unknown as ReturnType<typeof JSON.parse>;
  }
};
