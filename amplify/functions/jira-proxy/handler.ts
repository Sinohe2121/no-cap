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
import { testConnection, fetchFields, syncTickets, syncUsers, previewImport, importTickets, importFinalize, fetchTicket, saveSecret } from "./jira";

export const handler: Schema["jiraProxy"]["functionHandler"] = async (event) => {
  const action = event.arguments.action;
  // `payload` is the AWSJSON arg carrying preview/import params. It may arrive
  // already-parsed (object) or as a raw JSON string depending on the client.
  const rawPayload = (event.arguments as any).payload;
  const payload = typeof rawPayload === "string"
    ? (() => { try { return JSON.parse(rawPayload); } catch { return {}; } })()
    : (rawPayload ?? {});
  let result: unknown;
  try {
    switch (action) {
      case "test":
        result = await testConnection(client);
        break;
      case "fields":
        result = await fetchFields(client);
        break;
      case "sync":
        // payload carries the chunk cursor ({ cursor: { keyIdx, pageToken } }).
        result = await syncTickets(client, payload);
        break;
      case "sync-users":
        result = await syncUsers(client);
        break;
      case "preview":
        result = await previewImport(client, payload);
        break;
      case "import":
        result = await importTickets(client, payload);
        break;
      case "import-finalize":
        result = await importFinalize(client, payload);
        break;
      case "ticket":
        result = await fetchTicket(client, payload);
        break;
      case "save-secret":
        // Secrets are upserted server-side into the write-only IntegrationSecret
        // model (clients can't read it back, so they can't upsert by key).
        result = await saveSecret(client, payload);
        break;
      default:
        throw new Error(`Unknown jira action: ${action}`);
    }
  } catch (err) {
    // Never let an unexpected error (e.g. a Data-client/loadConfig failure)
    // bubble up as an opaque AppSync resolver error — the frontend would then
    // render a blank red box. Return a readable, shape-compatible payload:
    //   `message` → Test Connection / Load Fields surfaces it
    //   `error`   → Sync / Sync-Users surfaces it
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`jira-proxy "${action}" failed:`, err);
    result = { ok: false, error: msg, message: `Jira ${action} failed: ${msg}` };
  }
  // Returned as JSON (the custom mutation declares `.returns(a.json())`).
  return result as unknown as ReturnType<typeof JSON.parse>;
};
