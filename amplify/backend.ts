import { defineBackend } from "@aws-amplify/backend";
import { FunctionUrlAuthType } from "aws-cdk-lib/aws-lambda";
import { auth } from "./auth/resource";
import { data } from "./data/resource";
import { periodCosts } from "./functions/period-costs/resource";
import { memoGenerate } from "./functions/memo-generate/resource";
import { githubWebhook } from "./functions/github-webhook/resource";

// no-cap backend: Okta-federated auth + the ported Amplify Data schema (21 models,
// DynamoDB-backed) + compute (period-costs), AI (memo-generate) and the public
// machine-callable github-webhook Lambdas.
const backend = defineBackend({ auth, data, periodCosts, memoGenerate, githubWebhook });

// Blast-radius caps on the Lambdas (DoS/cost guard).
backend.periodCosts.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 10;
backend.memoGenerate.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 5;
backend.githubWebhook.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 5;

// Public function URL for the GitHub webhook. No IAM auth in front — the
// in-handler HMAC-SHA256 check is the security control. Configure this URL in
// GitHub → repo Settings → Webhooks (content-type application/json).
const webhookUrl = backend.githubWebhook.resources.lambda.addFunctionUrl({
  authType: FunctionUrlAuthType.NONE,
});
backend.addOutput({ custom: { githubWebhookUrl: webhookUrl.url } });
