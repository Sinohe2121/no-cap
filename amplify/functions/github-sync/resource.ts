import { defineFunction, secret } from "@aws-amplify/backend";

/**
 * github-sync — pulls closed PRs from the GitHub REST API for connected repos
 * and upserts GitHubEvent rows. Ported from src/app/api/integrations/github/sync.
 * Needs a server-side GITHUB_TOKEN (from APP_SECRETS) + can't run in the browser
 * (CORS/token), so it's a Lambda. Exposed as the `githubSync` custom mutation.
 */
export const githubSync = defineFunction({
  name: "github-sync",
  timeoutSeconds: 120,
  memoryMB: 1024,
  environment: { GITHUB_TOKEN: secret("GITHUB_TOKEN") },
});
