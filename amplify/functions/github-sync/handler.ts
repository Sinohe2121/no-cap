import { getAmplifyDataClientConfig } from "@aws-amplify/backend/function/runtime";
import { env } from "$amplify/env/github-sync";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../data/resource";

const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

import { githubSync } from "./sync";

export const handler: Schema["githubSync"]["functionHandler"] = async () => {
  try {
    return (await githubSync(client)) as unknown as ReturnType<typeof JSON.parse>;
  } catch (err) {
    return { error: err instanceof Error ? err.message : "GitHub sync failed" } as unknown as ReturnType<typeof JSON.parse>;
  }
};
