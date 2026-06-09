# Envoy Workbench App

How to work in this project. Deep-dives in [`docs/`](docs/):
- [`docs/architecture.md`](docs/architecture.md) — pipeline, cross-repo deps
- [`docs/backend.md`](docs/backend.md) — building data/functions/endpoints + the gotchas
- [`docs/okta-auth.md`](docs/okta-auth.md) — auth model, OAuth flow, ripping it out
- [`docs/secrets.md`](docs/secrets.md) — secrets flow, rotation, the deploy step

---

## The model

Push to `main` -> app updates within a few minutes.

**Staging previews.** Push to a `staging` branch to deploy an isolated preview at `https://staging.<app-id>.amplifyapp.com` before merging to `main`. See [Common operations](#common-operations) and [`docs/architecture.md`](docs/architecture.md).

**Auth is on by default.** Every route is gated behind Envoy SSO (Okta -> a shared workbench Cognito pool). Anyone in the `cognito-workbench-envoy` Okta group can sign in. Routes under `/public/*` opt out -- the `AuthGate` in `src/main.tsx` short-circuits them.

**Live URL** -- apps deploy to the AWS Amplify default URL until they claim a custom subdomain. Set `subdomain:` in `.workbench.yml` to claim `<name>.workbench.envoy.build` (see Common operations). The current URL appears in each deploy run's summary.

**Things provisioned outside this repo** (in `infra-iam-terraform`, invisible from here):
- The shared Cognito pool + 5 SSM params at `/amplify/shared/workbench/cognito-<pool>-*` that `referenceAuth` reads at deploy time
- The `amplify-workbench-gha` IAM role assumed by the deploy workflow
- The `workbench.envoy.build` Route 53 hosted zone

If something seems missing from this repo, it's probably terraform.

---

## What Claude does on a change request

1. Make the change
2. Update `README.md` if it affects what the app does
3. Commit + push:
   ```bash
   git add -A && git commit -m "describe what changed" && git push
   ```
4. Share the deploy URL:
   ```bash
   gh run list --workflow=deploy.yml --limit 1 --json url,conclusion --jq '.[0]'
   ```
   "Deploying here: `<url>`. Live app: `<live-url>`, updates in a few minutes."

---

## Skills

- `/workbench:setup` -- create a new app from this template
- `/workbench:secrets` -- sync secrets

---

## Common operations

**Add a secret** (full flow: [`docs/secrets.md`](docs/secrets.md))
1. `KEY=value` in `.env` (gitignored), `KEY=` in `.env.example` (committed)
2. ```bash
   gh secret set APP_SECRETS --repo $(gh repo view --json nameWithOwner --jq '.nameWithOwner') < .env
   ```
3. In a Lambda's `resource.ts`: `environment: { KEY: secret("KEY") }`. Reference at runtime via `process.env.KEY`.

**Add a backend endpoint** (none ships by default)
The template is auth + frontend only. To add data, functions, or an endpoint -- and the
workbench-specific gotchas (GSI grants, secret deploy-timing, base64 bodies, what needs infra
vs not) -- follow [`docs/backend.md`](docs/backend.md).

**Switch the app to a different Cognito pool** (default `envoy`; full details: [`docs/okta-auth.md`](docs/okta-auth.md))
```bash
gh variable set WORKBENCH_POOL --body "<pool>"
```
Available pools are defined in `infra-iam-terraform`. Next deploy picks it up.

**Claim a custom subdomain** (`.workbench.yml`)
Set the `subdomain` key in `.workbench.yml` at the repo root:
```yaml
subdomain: my-app   # -> my-app.workbench.envoy.build
```
Claimed on the next deploy. Claim-once: the first non-empty value is claimed; changing it later does not rename the live subdomain (the deploy logs a warning). Renaming or dropping a subdomain is a manual infra request.

**Trigger / watch deploys**
```bash
gh workflow run deploy.yml    # manual trigger
gh run watch                  # watch the latest run
```

**Preview a change on staging**
Push to a `staging` branch -- the deploy serves it at `https://staging.<app-id>.amplifyapp.com` with its own backend + data, behind the same Okta SSO.
```bash
git checkout -b staging && git push -u origin staging
```
Create `staging` only after `main`'s first deploy has finished. Staging shares `main`'s secrets, so staging code runs against the same external services (real API keys) -- take care with write-capable credentials. Deleting the branch does not tear down its resources; see [`docs/architecture.md`](docs/architecture.md).

**Add a public route**
Name the path `/public/<anything>`.

**Make the entire app public (no Okta at all)**
Full recipe including "what stays vs strips": [`docs/okta-auth.md#removing-auth-entirely`](docs/okta-auth.md). Short version:

1. Delete `amplify/auth/resource.ts`
2. In `amplify/backend.ts`: remove `import { auth }` and `auth` from `defineBackend({})`
3. Replace `src/main.tsx` with the minimal version from `docs/okta-auth.md`

The deploy workflow auto-detects the missing auth resource and skips the Cognito-related steps. The custom domain step stays — it's not Okta-coupled.

---

## Non-obvious things

- **OAuth origin override in `main.tsx`** -- the `outputs.auth.oauth.redirect_*_uri = [origin]` assignment looks like it could be cleaned up. **Don't remove it.** Background: [`docs/okta-auth.md#the-oauth-footgun`](docs/okta-auth.md).
- **The `Register Cognito callback URLs` deploy step has no auth import** -- removing auth from `src/` + `amplify/` leaves this step orphaned. Drop it from `deploy.yml` too if going fully public.
- **`amplify_outputs.json` is gitignored** -- CI regenerates it every deploy. The frontend imports it; the validate workflow stubs it with placeholder structure.
- **Data schema changes are migrations** -- the template ships no `amplify/data/` model, but if you add one (`amplify/data/resource.ts`), editing it mutates live DynamoDB on the next deploy. Adding a field is safe; removing or renaming drops data. Warn before destructive schema changes.
- **If you add a Lambda behind a function URL**, the handler must decode `event.isBase64Encoded` before `JSON.parse` -- function URLs base64-encode non-text request bodies, so a naive `JSON.parse(event.body)` returns HTTP 502. Keep a decode + try/catch. (Learned the hard way; see Obsidian workbench learnings L-7.)

---

## Hard rules

- **Never run `npm install` locally** -- pulls `node_modules` + transitive deps. Bump deps via `npm install --package-lock-only` (lockfile-only, no install scripts). Commit `package.json` + `package-lock.json` together. CI runs `npm ci` strict.
- **Never edit `amplify_outputs.json`** -- auto-generated.
- **Never hardcode secrets, account IDs, or regions** -- use the secrets recipe above.
- **Pin dependency versions exactly** -- no `^` or `~` in `package.json` or `amplify/package.json`. Supply-chain hardening: caret/tilde ranges let a compromised upstream publish a malicious minor/patch that CI picks up on the next deploy.
- **Never install packages globally** -- no `npm install -g`, no `brew install`, no global package managers. Python: always venv.
- **Always use Amplify Gen 2 patterns** (`defineAuth`, `defineData`, `defineFunction` from `@aws-amplify/backend`). Never Gen 1 (`amplify add auth`, `amplify.yml` CLI, `aws-exports.js`).
