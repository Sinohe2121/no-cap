import { defineBackend } from "@aws-amplify/backend";
import { FunctionUrlAuthType } from "aws-cdk-lib/aws-lambda";
import { auth } from "./auth/resource";
import { data } from "./data/resource";
import { periodCosts } from "./functions/period-costs/resource";
import { memoGenerate } from "./functions/memo-generate/resource";
import { githubWebhook } from "./functions/github-webhook/resource";
import { jiraProxy } from "./functions/jira-proxy/resource";
import { periodClose } from "./functions/period-close/resource";
import { fluxAnalysis } from "./functions/flux-analysis/resource";
import { githubSync } from "./functions/github-sync/resource";
import { dashboardSummary } from "./functions/dashboard-summary/resource";
import { reportsAggregate } from "./functions/reports-aggregate/resource";

// no-cap backend: Okta-federated auth + the ported Amplify Data schema (21 models,
// DynamoDB-backed) + compute (period-costs), AI (memo-generate), the public
// machine-callable github-webhook, the Jira REST proxy (jira-proxy), and the
// period-close journal-entry generator (period-close) Lambdas.
const backend = defineBackend({ auth, data, periodCosts, memoGenerate, githubWebhook, jiraProxy, periodClose, fluxAnalysis, githubSync, dashboardSummary, reportsAggregate });

// Blast-radius caps on the Lambdas (DoS/cost guard).
backend.periodCosts.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 10;
backend.memoGenerate.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 5;
backend.githubWebhook.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 5;
backend.jiraProxy.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 5;
backend.dashboardSummary.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 10;
backend.reportsAggregate.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 10;
// Hard concurrency cap of 1: period close is a destructive reverse-and-
// regenerate pass with no transactions — two concurrent closes double-book.
// The in-engine GENERATING status guard is the second layer.
backend.periodClose.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 1;
backend.fluxAnalysis.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 5;
backend.githubSync.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 3;

// Public function URL for the GitHub webhook. No IAM auth in front — the
// in-handler HMAC-SHA256 check is the security control. Configure this URL in
// GitHub → repo Settings → Webhooks (content-type application/json).
const webhookUrl = backend.githubWebhook.resources.lambda.addFunctionUrl({
  authType: FunctionUrlAuthType.NONE,
});
backend.addOutput({ custom: { githubWebhookUrl: webhookUrl.url } });
