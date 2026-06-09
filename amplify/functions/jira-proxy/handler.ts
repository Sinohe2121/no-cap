import { getAmplifyDataClientConfig } from "@aws-amplify/backend/function/runtime";
import { env } from "$amplify/env/jira-proxy";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../data/resource";

// Configure the Amplify Data client for this Lambda from the generated env
// (reads the schema/endpoint the function was granted via allow.resource).
const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

// Imported after configure so the operations receive a ready client.
import { testConnection, fetchFields, syncTickets, syncUsers } from "./jira";

export const handler: Schema["jiraProxy"]["functionHandler"] = async (event) => {
  const action = event.arguments.action;
  let result: unknown;
  switch (action) {
    case "test":
      result = await testConnection(client);
      break;
    case "fields":
      result = await fetchFields(client);
      break;
    case "sync":
      result = await syncTickets(client);
      break;
    case "sync-users":
      result = await syncUsers(client);
      break;
    default:
      throw new Error(`Unknown jira action: ${action}`);
  }
  // Returned as JSON (the custom mutation declares `.returns(a.json())`).
  return result as unknown as ReturnType<typeof JSON.parse>;
};
