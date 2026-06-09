import { referenceAuth } from "@aws-amplify/backend";

// Consume a shared workbench Cognito pool federated to Okta SSO.
// Pool selected by the WORKBENCH_POOL repo variable (defaults to `envoy`).
// Pools are defined in infra-iam-terraform/terraform/cognito.yaml under
// `cognito.workbench`; each pool publishes all 5 IDs to SSM at
// /amplify/shared/workbench/cognito-<pool>-*. The deploy workflow reads
// them and exports the COGNITO_* env vars before `ampx pipeline-deploy`.
export const auth = referenceAuth({
  userPoolId: process.env.COGNITO_POOL_ID!,
  userPoolClientId: process.env.COGNITO_CLIENT_ID!,
  identityPoolId: process.env.COGNITO_IDENTITY_POOL_ID!,
  authRoleArn: process.env.COGNITO_AUTH_ROLE_ARN!,
  unauthRoleArn: process.env.COGNITO_UNAUTH_ROLE_ARN!,
});
