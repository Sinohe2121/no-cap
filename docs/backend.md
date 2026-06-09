# Building a backend

The template ships **frontend + auth only** -- no data models, no functions, no API. This
doc is how to add backend capability the workbench way, including the non-obvious sharp
edges that are easy to get wrong.

For the pipeline and cross-repo dependencies see [`architecture.md`](architecture.md); for
secrets see [`secrets.md`](secrets.md); for auth see [`okta-auth.md`](okta-auth.md).

---

## You can add backend resources freely

Anything you declare in `amplify/` -- a `defineData` model, a `defineFunction`, an SQS queue,
a DynamoDB table, IAM grants between your own resources -- is provisioned automatically by the
deploy (`ampx pipeline-deploy`). You do **not** need to change infrastructure, ask another
team, or get new permissions to add a data model or a function. Just build it and push.

---

## Add a data model (DynamoDB + AppSync, via Amplify Data)

There is no `amplify/data/` by default. Create it and register it:

```ts
// amplify/data/resource.ts
import { type ClientSchema, a, defineData } from "@aws-amplify/backend";

const schema = a.schema({
  Thing: a
    .model({
      name: a.string().required(),
      count: a.integer().default(0),
    })
    .authorization((allow) => [allow.owner()]),   // see auth modes below
});

export type Schema = ClientSchema<typeof schema>;
export const data = defineData({
  schema,
  authorizationModes: { defaultAuthorizationMode: "userPool" },
});
```

```ts
// amplify/backend.ts -- add `data`
import { data } from "./data/resource";
defineBackend({ auth, data });
```

Read/write from the frontend with the generated client:

```ts
// src/client.ts
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../amplify/data/resource";
export const client = generateClient<Schema>();   // uses the userPool auth by default
// client.models.Thing.create({ name: "x" }) / list() / update() / delete()
```

**Authorization modes** (pick per model):
- `allow.authenticated()` -- any signed-in (Okta) user. Simple shared data.
- `allow.owner().identityClaim("sub")` -- each user sees only their own rows. **Pin
  `identityClaim("sub")`** if a function also writes rows directly (so the function-written
  `owner` value matches the filter); the default owner format can otherwise be
  `sub::username` and rows silently won't match.
- `allow.group("admins")` -- a Cognito group. Layer it on `allow.owner()` for admin access.
- Field-level: `a.string().authorization(allow => [...])` overrides the model rule for one
  field (e.g. deny client read of a secret column). A field rule does NOT inherit the model
  rule -- it replaces it for that field.

**Secondary indexes (query by a non-PK field):**

```ts
Thing: a.model({ ownerId: a.string(), ... })
  .secondaryIndexes((index) => [index("ownerId").name("thingsByOwner")])
```

**Migrations are real.** Editing a deployed schema mutates live DynamoDB on the next deploy.
Adding a field or model is safe. **Renaming or removing a field/model drops that data.**
Warn before any destructive schema change. Adding a GSI to an existing (populated) table is
one-index-per-deploy and triggers a backfill.

**Consistency.** GSI queries are eventually consistent (a just-written row may not appear for
a beat). A base-table `GetItem` by primary key can be strongly consistent (`ConsistentRead:
true`). Choose the PK/index shape around the read you need to be immediate.

---

## Add a function (`defineFunction`)

```ts
// amplify/functions/worker/resource.ts
import { defineFunction, secret } from "@aws-amplify/backend";
export const worker = defineFunction({
  name: "worker",
  timeoutSeconds: 25,
  memoryMB: 512,
  environment: { SOME_KEY: secret("SOME_KEY") },   // optional; see Secrets
});
```

```ts
// amplify/backend.ts
import { worker } from "./functions/worker/resource";
defineBackend({ auth, worker });
```

**`secret()` resolves at DEPLOY time.** The value is read from SSM during `ampx
pipeline-deploy` and baked into the Lambda's environment. So the secret must exist in
`APP_SECRETS` **before** the deploy that references it, or the deploy fails. Rotating a
secret requires a **backend redeploy** to take effect (the running Lambda does not re-read
SSM). See [`secrets.md`](secrets.md).

**Give a function access to a data table** (escape hatch, in `backend.ts` after
`defineBackend`):

```ts
import * as iam from "aws-cdk-lib/aws-lambda";   // (and aws-cdk-lib/aws-iam for PolicyStatement)
const backend = defineBackend({ auth, data, worker });
const table = backend.data.resources.tables["Thing"];

// Least-privilege: grant only the actions you use.
backend.worker.resources.lambda.addToRolePolicy(new iam.PolicyStatement({
  actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem"],
  resources: [table.tableArn],
}));

// GOTCHA: grantReadData / grantReadWriteData and a table-ARN grant do NOT cover GSIs.
// If you Query a secondary index, grant it explicitly (scoped to the named index):
backend.worker.resources.lambda.addToRolePolicy(new iam.PolicyStatement({
  actions: ["dynamodb:Query"],
  resources: [`${table.tableArn}/index/thingsByOwner`],
}));

// Pass the generated table name to the function:
backend.worker.addEnvironment("THING_TABLE", table.tableName);
```

**Cap reserved concurrency** as a DoS/cost blast-radius limit (works via the L1 escape
hatch; the account pool is 1000 with a 100-unreserved floor, so keep per-function values
modest):

```ts
backend.worker.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 10;
```

---

## Expose an endpoint

Pick by caller:

- **Browser reads/writes data** -> use an **Amplify Data model** (above). The generated
  client + AppSync + native Cognito auth already authorize per-user. No custom endpoint.
- **Browser triggers server logic** -> a **custom mutation/query** backed by a function:
  `a.mutation().arguments({...}).returns(...).handler(a.handler.function(fn))
  .authorization(allow => [allow.authenticated()])`. Runs behind Cognito.
- **A script/service calls you** (not the browser) -> a **Lambda function URL** with an
  in-handler token check:

```ts
import * as lambda from "aws-cdk-lib/aws-lambda";
const url = backend.worker.resources.lambda.addFunctionUrl({
  authType: lambda.FunctionUrlAuthType.NONE,   // the handler's token check is the lock
});
backend.addOutput({ custom: { worker_url: url.url } });
```
  - The public function URL has no auth in front of it -- the in-handler check IS the
    security control. Fail closed (reject on missing/invalid token and on any error).
  - **Decode the body before parsing.** Function URLs base64-encode non-text request bodies;
    a naive `JSON.parse(event.body)` returns HTTP 502. Decode per `event.isBase64Encoded`
    first, then `JSON.parse` in a try/catch:
    ```ts
    const raw = event.body
      ? event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body
      : "";
    ```
  - A single shared token (one secret, compared in the handler) is the simple case.
    Per-user, revocable tokens are a bigger pattern (a token store + hashing + revocation) --
    design that deliberately rather than bolting it on.

---

## How the deploy pipeline treats backend changes

- `deploy.yml` only runs `ampx pipeline-deploy` when files under `amplify/` changed (plus on
  a branch's first deploy). A commit that touches no `amplify/` file does not redeploy the
  backend -- relevant for secret rotation (the new value only reaches the Lambda on a backend
  redeploy).
- `amplify_outputs.json` is gitignored and regenerated every deploy. The frontend imports it;
  never edit it by hand.
- Staging: pushing a `staging` branch deploys an isolated backend stack (its own tables/
  Lambdas) -- a safe place to test schema changes without touching prod data. Secrets are
  shared with `main` (same SSM namespace). See [`architecture.md`](architecture.md).

---

## Limits

- **No AWS CLI or console for operators.** Everything happens through GitHub (push, repo
  secrets/variables) or a `/workbench:*` skill. Do not write docs or flows that assume a
  human runs `aws ...` or clicks in the console.
- **Frontend is static (Vite).** It deploys as a static bundle through the self-contained
  GitHub Actions flow. Next.js SSR (server compute) cannot deploy this way -- it needs the
  Amplify GitHub App managed build, a separate decision. Static export is fine.
- **Pin dependency versions exactly** (no `^`/`~`). Add deps with `npm install
  --package-lock-only` (never a plain `npm install`); commit `package.json` +
  `package-lock.json` together.
- **Always Amplify Gen 2** (`defineAuth`/`defineData`/`defineFunction`/`defineBackend`).
  Never Gen 1 (`amplify add`, `aws-exports.js`).

---

## Gotchas quick reference

| Symptom | Cause | Fix |
|---|---|---|
| HTTP 502 from a function URL on a POST | function URL base64-encodes the body | decode per `event.isBase64Encoded` before `JSON.parse` |
| `AccessDenied` querying a GSI from a function | `grantReadData` / table-ARN grant skips GSIs | grant `dynamodb:Query` on `${tableArn}/index/<name>` explicitly |
| Deploy fails referencing a `secret()` | secret not set before the deploy | set it in `APP_SECRETS` first; `secret()` resolves at deploy |
| Rotated a secret but the Lambda still uses the old value | secrets bake at deploy; no `amplify/` change = no redeploy | touch an `amplify/` file and redeploy |
| Function-written rows missing from an owner-scoped list | owner-claim format mismatch | `allow.owner().identityClaim("sub")` + write `event.identity.sub` |
| Revoked/changed data still served briefly | GSI eventual consistency | use a strongly-consistent base-table `GetItem` for must-be-immediate reads |
| Data disappeared after a schema edit | renaming/removing a field is a destructive migration | only add fields; treat renames/removes as data loss |
