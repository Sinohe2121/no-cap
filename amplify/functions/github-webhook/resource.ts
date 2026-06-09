import { defineFunction, secret } from "@aws-amplify/backend";

/**
 * github-webhook — receiver for GitHub pull_request events, ported from
 * src/app/api/webhooks/github/route.ts. Canonical machine-callable pattern:
 * exposed via a Lambda function URL (no Okta in front), with the HMAC-SHA256
 * signature check as the security control. The webhook secret is injected from
 * APP_SECRETS via secret(). The function URL is wired in amplify/backend.ts and
 * published as a custom output. The frontend never calls this — GitHub does.
 */
export const githubWebhook = defineFunction({
  name: "github-webhook",
  timeoutSeconds: 30,
  memoryMB: 512,
  environment: {
    GITHUB_WEBHOOK_SECRET: secret("GITHUB_WEBHOOK_SECRET"),
  },
});
