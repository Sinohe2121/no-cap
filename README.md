# Workbench Template

[![Deploy](https://github.com/envoy/REPO_NAME/actions/workflows/deploy.yml/badge.svg)](https://github.com/envoy/REPO_NAME/actions/workflows/deploy.yml)

Get an app running on AWS in a few minutes. No infra setup or AWS console access required.

## Quick start

Open Claude Code and type:

```
/workbench
```

Describe what you want to build. Claude scaffolds the code, deploys it, and returns a live URL.

## What you get

- A live URL with automatic deploys on every push -- the AWS Amplify default URL to start; set `subdomain:` in `.workbench.yml` to claim `<name>.workbench.envoy.build`
- **Envoy SSO on by default** -- every route gated behind Okta. `/public/*` routes opt out (see below).
- Optional: database, Lambda functions, scheduled jobs
- Pre-configured secret scanning on every commit

## Architecture

```
.workbench.yml                    App config -- custom subdomain (see docs/architecture.md)
index.html                        Vite entry point
src/
  main.tsx                        React root + AuthGate (Okta SSO + /public/* opt-out)
  App.tsx                         Static UI starting point
amplify/
  backend.ts                      Registers backend resources (auth)
  auth/resource.ts                Consumes shared workbench Cognito pool (referenceAuth)
  package.json                    Amplify backend dependencies
amplify_outputs.json              Auto-generated config (connects frontend to auth)
.github/workflows/
  deploy.yml                      Bootstrap + deploy in a single sequential job
.github/scripts/
  associate-custom-domain.sh      Claims the .workbench.yml subdomain (if set)
  register-cognito-callback.sh    Adds the app's URLs to the shared Cognito client
```

**Frontend**: React + Vite. Builds to `dist/`, deployed as static files to AWS Amplify Hosting.

**Backend**: auth only by default -- **no API endpoint**. Most apps don't need a backend API, and a public function URL is attack surface, so the template ships none. Add one when you actually need it (a Lambda + function URL, or a token-managed `/api`), rather than carrying an unused public endpoint on every app.

**Auth**: Shared workbench Cognito pool federated to Envoy Okta SSO. The app uses `referenceAuth` -- pool IDs come from SSM at `/amplify/shared/workbench/cognito-<pool>-*`. Switch pools by setting the `WORKBENCH_POOL` repo variable (default: `envoy`).

**Public routes**: Any path under `/public/*` renders without auth. Use this for landing pages, share links, anything reachable without an Okta login:

```tsx
// In src/App.tsx, use react-router or your router of choice:
<Route path="/public/about" element={<AboutPage />} />     // no auth required
<Route path="/dashboard"    element={<Dashboard />} />     // requires Okta sign-in
```

**Secrets**: Stored in GitHub as `APP_SECRETS`, synced to SSM Parameter Store at `/amplify/shared/<APP_ID>/KEY` during deploy. Access in Lambda via `secret()` from `@aws-amplify/backend` and `process.env`.

**Deploy flow**: Push to main -> bootstrap Amplify app + custom domain + Cognito callback -> install deps -> sync secrets -> read Cognito pool from SSM -> deploy backend (`ampx pipeline-deploy`) -> regenerate `amplify_outputs.json` -> build frontend -> upload to Amplify. Pushing to a `staging` branch runs the same flow as an isolated preview at `https://staging.<app-id>.amplifyapp.com` (custom domain skipped) -- see [`docs/architecture.md`](docs/architecture.md).

Deeper docs in [`docs/`](docs/):
- [`docs/architecture.md`](docs/architecture.md) — pipeline, cross-repo deps
- [`docs/backend.md`](docs/backend.md) — adding data/functions/endpoints + the gotchas
- [`docs/okta-auth.md`](docs/okta-auth.md) — auth model, OAuth flow, how to rip it out
- [`docs/secrets.md`](docs/secrets.md) — secrets flow, rotation, the deploy step
