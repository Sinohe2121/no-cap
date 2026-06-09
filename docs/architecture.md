# Architecture

End-to-end shape of a workbench app: what lives where, how the deploy pipeline runs, what's provisioned outside this repo.

For auth specifics see [`okta-auth.md`](okta-auth.md). For secrets see [`secrets.md`](secrets.md).

---

## What lives in this repo vs elsewhere

This repo:
- React frontend (`src/`) + `AuthGate` for SSO
- Amplify Gen 2 backend (`amplify/`) — functions, data, auth wiring
- Single deploy workflow (`.github/workflows/deploy.yml`)
- Bootstrap scripts (`.github/scripts/`) for custom domain, Cognito callbacks

Provisioned in [`infra-iam-terraform`](https://github.com/envoy/infra-iam-terraform/tree/main/terraform/workbench) (invisible from here, but the deploy reads them at runtime):
- `amplify-workbench-gha` IAM role assumed via OIDC
- Workbench Cognito user pool(s) federated to Okta SSO
- SSM tree at `/amplify/shared/workbench/*` exposing pool IDs
- Route 53 hosted zone for `workbench.envoy.build`

Provisioned in [`infra-cloudflare`](https://github.com/envoy/infra-cloudflare):
- NS delegation of `workbench.envoy.build` to the Route 53 zone

If something seems missing from this repo, it's probably in `infra-iam-terraform`.

---

## Deploy pipeline

`.github/workflows/deploy.yml` runs on every push to `main` (and to a `staging` branch, if one exists -- see [Staging branch](#staging-branch)). Single job, bootstrap and deploy in sequence (no separate bootstrap workflow — they used to race on Cognito state).

1. **Checkout** — shallow with `fetch-depth: 2` so backend-change detection can compare against the previous commit.
2. **AWS auth** — assumes `arn:aws:iam::533350584573:role/amplify-workbench-gha` via OIDC. Trust policy cross-validates the `Repository` session tag against the OIDC `sub` claim; older versions of `aws-actions/configure-aws-credentials` that don't auto-tag will fail to assume.
3. **Bootstrap (idempotent)**:
   - `aws amplify list-apps` -> create if missing, by repo name.
   - `aws amplify get-branch` / `create-branch` / `update-branch` for the current ref.
   - `aws amplify update-app` with the SPA rewrite rule so client-side routing works.
   - `bash .github/scripts/associate-custom-domain.sh` claims the `subdomain` from `.workbench.yml` as `<subdomain>.workbench.envoy.build`, if one is set and the app has no association yet (claim-once -- see below). Amplify writes the cert validation CNAME and the alias CNAME to Route 53 itself under the caller's session credentials (works because the workbench Route 53 zone lives in the same account).
   - `bash .github/scripts/register-cognito-callback.sh` adds the app's URL(s) -- the default Amplify URL, plus the custom URL if one is configured -- to the shared Cognito client's `CallbackURLs` and `LogoutURLs`. Append-only and idempotent (read-modify-write with unique merge).
4. **Detect project shape** — `has_backend` if `amplify/backend.ts` exists, `has_frontend` if `src/` exists, `has_auth` if `amplify/auth/resource.ts` exists. Subsequent steps gate on these. Auth-related steps (Cognito callback registration, SSM pool config read) self-skip when `has_auth` is false, so an app that doesn't use Okta auth doesn't accumulate dead Cognito state.
5. **Backend change detection** — diffs HEAD against the previous push. Skips `pipeline-deploy` if no `amplify/` files changed.
6. **Install deps** — `npm ci --prefer-offline --no-audit`. Strict: fails if `package-lock.json` is missing or out of sync. Caches `node_modules` keyed on the lockfile hash.
7. **Sync secrets** — decodes `APP_SECRETS` line by line into SSM at `/amplify/shared/<APP_ID>/<KEY>`. See [`secrets.md`](secrets.md).
8. **Read Cognito pool config from SSM** — writes `COGNITO_*` env vars into `$GITHUB_ENV`. `referenceAuth()` reads them at synth time. See [`okta-auth.md`](okta-auth.md).
9. **Backend deploy** — `npx --prefix amplify ampx pipeline-deploy --branch <ref> --app-id <id>` if backend exists and changed. Writes `amplify_outputs.json` to the runner FS.
10. **Generate `amplify_outputs.json`** — always runs (drops the prior `backend.changed != 'true'` guard) so the OAuth config snapshot stays fresh after callback registration.
11. **Build frontend** — `npm run build` (`tsc && vite build`).
12. **Deploy frontend** — `aws amplify create-deployment` -> `curl -T build.zip $ZIP_URL` -> `aws amplify start-deployment`.

---

## Staging branch

An app can preview changes before they reach `main` by pushing to a branch named
`staging`. The deploy workflow triggers on `[main, staging]`, so an app opts in
simply by creating the branch (`git push origin staging`); apps that never create
it are unaffected.

A staging push deploys to the Amplify branch URL
`https://staging.<app-id>.amplifyapp.com`, with its own backend: `ampx
pipeline-deploy --branch staging` creates a separate CloudFormation stack with
its own Lambdas, isolated from `main`. If you add an `amplify/data/` model, it is
also a safe place to test schema changes (its own DynamoDB tables) without
touching prod data.
Create the `staging` branch only after `main`'s first deploy has finished --
otherwise the two deploys can race to bootstrap the Amplify app.

**Secrets are not isolated.** SSM is keyed by `APP_ID`, so the staging backend
reads the same `APP_SECRETS` values as `main`, and a staging push re-publishes
them. Staging code runs against the same external services with the same
credentials -- a hazard for write-capable tokens.

**Custom domains are main-only.** `associate-custom-domain.sh` early-returns on
any non-`main` branch, so staging is served only at the Amplify branch URL. That
`main`-only rule lives in the script, so a future production-branch rename must
change both the `deploy.yml` trigger and the script.

**GitHub environment.** A staging deploy runs under a `staging` GitHub
environment (`main` uses `production`). This depends on the `amplify-workbench-gha`
OIDC trust policy in [`infra-iam-terraform`](https://github.com/envoy/infra-iam-terraform/tree/main/terraform/workbench)
whitelisting `repo:envoy/*:environment:staging` -- without that entry a staging
deploy cannot assume the IAM role.

**Cleanup is manual.** Deleting the `staging` git branch does not tear down the
Amplify branch, its backend CloudFormation stack + DynamoDB tables, or the
`staging` URL on the shared Cognito client:

```bash
APP_ID=<app-id>; REGION=us-east-2
STACK_ARN=$(aws amplify get-branch --app-id "$APP_ID" --branch-name staging \
  --region "$REGION" --query 'branch.backend.stackArn' --output text)
aws cloudformation delete-stack --stack-name "$STACK_ARN" --region "$REGION"
aws amplify delete-branch --app-id "$APP_ID" --branch-name staging --region "$REGION"
git push origin --delete staging
```

The shared Cognito client has a hard cap of 100 callback URLs; each
staging-enabled app adds one. Remove a stale staging URL manually only if
approaching that limit.

---

## Custom subdomain (`.workbench.yml`)

An app's public URL is controlled by the optional `subdomain:` key in `.workbench.yml` at the repo root:

- **Not set** (empty value, or no `.workbench.yml`): the app is served only at the AWS Amplify default URL, `https://main.<app-id>.amplifyapp.com`.
- **Set** (`subdomain: my-app`): the deploy claims `my-app.workbench.envoy.build`.

**Claim-once.** The subdomain is claimed on the first deploy after the key is set. Once an Amplify domain association exists, `associate-custom-domain.sh` uses it as-is and does not reconcile a later `.workbench.yml` change against it -- a changed value just logs a `::warning::`. Renaming or dropping a subdomain is a manual infra operation (dissociate via `aws amplify`), deliberately not automated.

The `subdomain` value is validated (RFC-1123 DNS label + a reserved-name denylist) at PR time by `validate.yml` and again in the deploy script. Parsing and validation live in `.github/scripts/lib-workbench-config.sh`.

---

## Backend API

**The base template ships no backend API** -- `backend.ts` registers `auth` only. Most apps don't need a machine-callable endpoint, and a public Lambda function URL is attack surface, so a fresh app has none. To add data/functions/endpoints (with the workbench-specific gotchas), see [`backend.md`](backend.md). In short, add one only when you need it:

- For a script/service-callable endpoint, add a Lambda + function URL and gate it with an in-handler token check (the function URL takes no WAF, so the handler IS the security control).
- For browser data, use an Amplify Data model (AppSync + native Cognito auth), not a function URL.
- A handler behind a function URL must **decode `event.isBase64Encoded` before `JSON.parse`** (function URLs base64-encode non-text bodies; a naive parse returns HTTP 502), and should cap reserved concurrency as a DoS blast-radius limit.

---

## WAF

**No WAF is attached to workbench apps right now**, and there is no operator-reachable way to add one (operators have no AWS console or CLI access). Auto-attach was removed as broken in #28 and not replaced. Two facts constrain any future work:

- A **backend** function URL, if an app adds one (see [Backend API](#backend-api)), cannot take a WAF at all -- AWS WAF does not support Lambda function URLs (nor API Gateway HTTP APIs); its only control is the in-handler token check.
- The **frontend** (Amplify Hosting) is a WAF-supported resource, so attaching an ACL there is possible in principle. Re-introducing it -- as a tested deploy step or an explicit infra request -- is pending; do not document a manual console/CLI step here until it's verified to work for the no-CLI/no-console operator.

---

## Validate workflow

`.github/workflows/validate.yml` runs on PRs. Type-checks and builds without doing any AWS work:

- Validates `.workbench.yml` -- the `subdomain` value, if set -- and hard-fails the PR on malformed YAML or an invalid subdomain.
- Generates a stub `amplify_outputs.json` with the `auth.oauth` shape (placeholder strings so TS infers `string[]` on the OAuth assignment in `main.tsx`).
- `npm ci` from `package-lock.json`.
- `npm run build` (`tsc && vite build`).
- `npx --prefix amplify tsc --noEmit -p amplify` to type-check the backend.

If validate fails, the deploy on merge will fail the same way. Fix in the PR.

---

## Key variables

| Variable | Where | Default | Purpose |
|---|---|---|---|
| `BUILD_OUTPUT_DIR` | repo variable | `dist` | Override if your build writes elsewhere |
| `WORKBENCH_POOL` | repo variable | `envoy` | Selects which Cognito pool the app uses ([`okta-auth.md`](okta-auth.md)) |
| `APP_SECRETS` | repo secret | (empty) | `.env`-style payload synced to SSM at deploy ([`secrets.md`](secrets.md)) |

---

## Related links

- [Workbench Platform Baseline design doc](https://docs.google.com/document/d/13p_EkD946vlrUzQaTQ6x2cfS78CKkYGGVO6RaYLn9FQ/edit)
- [`infra-iam-terraform/terraform/workbench`](https://github.com/envoy/infra-iam-terraform/tree/main/terraform/workbench)
- [`infra-cloudflare`](https://github.com/envoy/infra-cloudflare)
