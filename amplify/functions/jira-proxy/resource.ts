import { defineFunction } from "@aws-amplify/backend";

/**
 * jira-proxy — server-side proxy for the external Jira Cloud REST API, ported
 * from src/app/api/integrations/jira-{config,sync}/* and jira/sync-users.
 *
 * Why a Lambda (and not the client-side apiAdapter like the data-only routes):
 * the browser cannot call `*.atlassian.net` directly (no CORS for the Jira REST
 * API + Basic-auth), so the credential-bearing calls must run server-side.
 * Credentials are NOT secrets here — they're stored in the GlobalConfig Data
 * model (jira_host / jira_user_email / jira_api_token) and read at runtime, so
 * no secret()/APP_SECRETS wiring is needed (unlike memo-generate).
 *
 * Exposed as the `jiraProxy(action)` custom mutation (see amplify/data/
 * resource.ts). Dispatches: "test" | "fields" | "sync" | "sync-users".
 * Uses only aws-amplify + global fetch/Buffer (Node 20) — no new deps.
 */
export const jiraProxy = defineFunction({
  name: "jira-proxy",
  timeoutSeconds: 120, // paginated full-project sync can be slow
  memoryMB: 1024,
});
