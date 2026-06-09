# Okta Auth

How auth works in a workbench app, how to opt out per route or strip it entirely, and the OAuth footgun to be aware of.

---

## The model

**Auth is on by default.** Every route is gated behind Envoy SSO (Okta -> shared workbench Cognito pool). Anyone in the `cognito-workbench-<pool>` Okta group can sign in.

The app consumes the shared Cognito pool via `referenceAuth()` in `amplify/auth/resource.ts`:

```ts
import { referenceAuth } from "@aws-amplify/backend";

export const auth = referenceAuth({
  userPoolId: process.env.COGNITO_POOL_ID!,
  userPoolClientId: process.env.COGNITO_CLIENT_ID!,
  identityPoolId: process.env.COGNITO_IDENTITY_POOL_ID!,
  authRoleArn: process.env.COGNITO_AUTH_ROLE_ARN!,
  unauthRoleArn: process.env.COGNITO_UNAUTH_ROLE_ARN!,
});
```

The `COGNITO_*` env vars are populated by the deploy workflow's "Read Cognito pool config from SSM" step (reads from `/amplify/shared/workbench/cognito-<pool>-*` and writes to `$GITHUB_ENV` before `pipeline-deploy`).

---

## The OAuth flow

Okta is **upstream** of Cognito (Okta is Cognito's OIDC identity provider). Okta itself doesn't register anything with Cognito at runtime — that's all configured once in terraform when the pool is set up.

```
Browser -> App (security-news-monitor.workbench.envoy.build)
            |
            | window.location = signInWithRedirect(...)
            v
       Cognito Hosted UI (xxx.auth.us-east-2.amazoncognito.com)
            |
            | Cognito sees Okta as IdP, redirects to Okta
            v
         Okta SSO
            |
            | User signs in. Okta redirects back to:
            |   xxx.auth.us-east-2.amazoncognito.com/oauth2/idpresponse
            v
       Cognito (NOT the app)
            |
            | Cognito creates a session, generates auth code,
            | redirects back to: https://<repo>.workbench.envoy.build
            v
         App
```

Two distinct callback URL lists, configured in different places:

| List | Who configures it | When | Where it lives |
|---|---|---|---|
| **Okta -> Cognito** redirect URI | Set once per Cognito pool when terraform creates the Okta OIDC IdP. Always `https://<cognito-domain>/oauth2/idpresponse`. Pool-wide; doesn't change per app. | Once, at pool creation in terraform | Okta OAuth app config (managed in `infra-iam-terraform`) |
| **Cognito -> App** callback URL | Updated per app at deploy time by `register-cognito-callback.sh` | Every first deploy of a new app | Cognito user pool client's `CallbackURLs` list |

So `register-cognito-callback.sh` updates the Cognito client's `CallbackURLs` (and `LogoutURLs`) so Cognito knows it's allowed to send the user back to our app's URL after auth. It has nothing to do with Okta.

---

## AuthGate and public routes

`src/main.tsx` wraps the app in `<AuthGate>`. The `Root` wrapper short-circuits to `<App />` (no AuthGate) when `window.location.pathname` equals `/public` or starts with `/public/`.

To make a route public, name it accordingly:

```tsx
<Route path="/public/about" element={<AboutPage />} />     // no auth required
<Route path="/dashboard"    element={<Dashboard />} />     // requires Okta sign-in
```

That's the entire opt-out API. No config file, no per-route HOC, no env var.

---

## Pool selection

The `WORKBENCH_POOL` GitHub repo variable picks which Cognito pool the app uses. Defaults to `envoy`. Set with:

```bash
gh variable set WORKBENCH_POOL --body "<pool>"
```

Each pool's IDs are published to SSM at `/amplify/shared/workbench/cognito-<pool>-*` by `infra-iam-terraform`. Available pools live in [`terraform/cognito.yaml`](https://github.com/envoy/infra-iam-terraform/blob/main/terraform/cognito.yaml). Switching pools is a single repo variable change; no source edits.

Pools exist to enable audience boundaries (e.g. `finance` apps gated to a finance Okta group), not per-app isolation within a pool — within a pool, apps share an SSO session by design.

---

## The OAuth footgun (why `main.tsx` overrides the origin)

`referenceAuth()` uses a CDK custom resource (`reference_auth_initializer`) that snapshots Cognito's `CallbackURLs` at synth time and writes them into `amplify_outputs.json`. URLs added at runtime via `register-cognito-callback.sh` don't appear there until the next backend redeploy.

Tracking: [amplify-backend#2488](https://github.com/aws-amplify/amplify-backend/issues/2488).

Without the override, OAuth throws `InvalidOriginException` when the app loads from a URL not in the snapshot (e.g. the custom domain on a fresh repo, before the next backend redeploy). Fixed at runtime in `src/main.tsx`:

```ts
const origin = window.location.origin;
outputs.auth.oauth.redirect_sign_in_uri = [origin];
outputs.auth.oauth.redirect_sign_out_uri = [origin];
Amplify.configure(outputs);
```

Cognito's `CallbackURLs` list (the one Cognito actually validates against during the OAuth handshake) is kept in sync independently by `register-cognito-callback.sh`. The override just makes the JS SDK present the right origin instead of the stale snapshot.

**Do not "clean up" the override.** Looks like dead code; isn't.

---

## Removing auth entirely (making the app fully public)

For mixed apps (some routes public, some authenticated), use the `/public/*` pattern above. The recipe below is for apps that should have **no auth at all**.

### What stays (don't strip these)

- `associate-custom-domain.sh` + the custom domain step — a public app still uses its configured subdomain, or the Amplify default URL
- `amplify-workbench-gha` IAM role assumption — still needed for Amplify deploy
- `aws-amplify` in `package.json` — keep if any frontend code still uses Amplify (e.g. function URL calls); remove if truly unused

### Auth removals

1. **Delete** `amplify/auth/resource.ts` -- truly remove the file, don't blank it or comment out its contents. The deploy workflow gates auth steps on file presence; an empty file passes the check and then crashes `src/main.tsx` at runtime when `outputs.auth.oauth` is undefined.
2. **Edit** `amplify/backend.ts` — remove `import { auth } from "./auth/resource"` and remove `auth` from `defineBackend({})`
3. **Replace** `src/main.tsx` with the minimal version:
   ```tsx
   import { StrictMode } from "react";
   import { createRoot } from "react-dom/client";
   import App from "./App";

   createRoot(document.getElementById("root")!).render(
     <StrictMode>
       <App />
     </StrictMode>
   );
   ```
4. **Optional cleanup** (no functional effect): delete `.github/scripts/register-cognito-callback.sh` — now dead code

That's it. The deploy workflow auto-detects the absence of `amplify/auth/resource.ts` via the `has_auth` flag in its `Detect project shape` step and skips the `Register Cognito callback URLs` and `Read Cognito pool config from SSM` steps automatically. No `deploy.yml` edit required.

Commit and push. The shared workbench Cognito pool is unaffected — you're just disassociating this one app from it.
