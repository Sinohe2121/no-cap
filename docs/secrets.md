# Secrets

How secrets flow from your `.env` to your Lambda's `process.env` at runtime.

---

## The model

Workbench apps store secrets in a single GitHub repo secret called `APP_SECRETS`. The payload is a standard `.env` style — one `KEY=value` per line. The deploy workflow parses it line by line and writes each key to SSM Parameter Store at `/amplify/shared/<APP_ID>/<KEY>` as a `SecureString`.

Amplify Gen 2's `secret()` helper (from `@aws-amplify/backend`) resolves to that SSM path at deploy time, and the value is injected into the Lambda's runtime environment as `process.env.<KEY>`.

```
.env (gitignored)
  |
  | gh secret set APP_SECRETS < .env
  v
GitHub repo secret APP_SECRETS
  |
  | deploy.yml decodes line by line
  v
SSM /amplify/shared/<APP_ID>/<KEY>  (SecureString)
  |
  | secret("KEY") in resource.ts -> ampx resolves to SSM at deploy
  v
Lambda env: process.env.KEY
```

---

## Secrets and backend functions

The base template ships no backend function, so a fresh app has no consumer for
secrets yet. Secrets become useful once you add a Lambda (e.g. via a backend
capability/module): set a `KEY` in `APP_SECRETS` (below), then reference it in that
function's `resource.ts` as `environment: { KEY: secret("KEY") }` and read it at runtime
via `process.env.KEY`. `secret()` resolves at deploy time, so the secret must be set in
`APP_SECRETS` BEFORE the deploy that references it, or `ampx pipeline-deploy` fails.

## Adding a secret

1. Add to `.env` (gitignored):
   ```
   STRIPE_API_KEY=sk_live_...
   OPENAI_API_KEY=sk-...
   ```

2. Mirror the keys (without values) to `.env.example` (committed):
   ```
   STRIPE_API_KEY=
   OPENAI_API_KEY=
   ```
   This documents what secrets the app expects.

3. Push the whole file to GitHub as `APP_SECRETS`:
   ```bash
   REPO_NAME=$(gh repo view --json nameWithOwner --jq '.nameWithOwner')
   gh secret set APP_SECRETS --repo "$REPO_NAME" < .env
   ```
   **Use stdin redirect (`<`), not pipe (`|`).** Pipe only stores the first line of stdin; redirect sends the whole file.

4. Reference in your Lambda's `resource.ts`:
   ```ts
   import { defineFunction, secret } from "@aws-amplify/backend";

   export const myFn = defineFunction({
     entry: "./handler.ts",
     environment: {
       STRIPE_API_KEY: secret("STRIPE_API_KEY"),
       OPENAI_API_KEY: secret("OPENAI_API_KEY"),
     },
   });
   ```

5. Access at runtime via `process.env.STRIPE_API_KEY` in `handler.ts`.

6. Deploy: `git push`. The deploy workflow handles the SSM sync.

---

## Rotating a secret

1. Update the value in `.env`
2. Re-run `gh secret set APP_SECRETS ... < .env` (overwrites)
3. Trigger a **backend** deploy. `secret()` resolves at deploy time, so the new value only reaches the Lambda when `pipeline-deploy` runs again. The "Sync secrets to SSM" step always updates SSM, but the backend-change gate skips `pipeline-deploy` when no `amplify/` files changed -- so a no-op commit updates SSM while the running Lambda keeps the old value. To force the redeploy, push a commit that touches any `amplify/` file (e.g. a comment in `resource.ts`).

---

## Removing a secret

1. Delete the line from `.env` and `.env.example`
2. Re-run `gh secret set APP_SECRETS < .env`
3. Remove the corresponding line from the Lambda's `resource.ts` `environment` block
4. The old SSM param lingers but is harmless -- nothing references it once it's out
   of `resource.ts`. Workbench apps have no AWS CLI access, so leave it; if you
   specifically need it purged, ask infra to delete
   `/amplify/shared/<APP_ID>/<KEY>`.

---

## The deploy step

`.github/workflows/deploy.yml` step "Sync secrets to SSM" parses `APP_SECRETS` like this:

```bash
while IFS= read -r line; do
  [[ -z "$line" || "$line" =~ ^# ]] && continue
  key="${line%%=*}"
  value="${line#*=}"
  [[ -z "$key" || -z "$value" ]] && continue
  aws ssm put-parameter \
    --name "/amplify/shared/${{ steps.app.outputs.app_id }}/$key" \
    --value "$value" \
    --type SecureString \
    --overwrite \
    --region us-east-2
done <<< "$APP_SECRETS"
```

Lines starting with `#` are treated as comments. Empty lines are skipped. Values are written as `SecureString` (KMS-encrypted).

---

## Why this design

- **One repo secret** (`APP_SECRETS`) instead of per-key GitHub secrets — easier to rotate atomically, easier to audit (one place to look)
- **Per-app SSM namespace** (`/amplify/shared/<APP_ID>/`) — apps can't accidentally read each other's secrets
- **SecureString** — encrypted at rest via the default SSM KMS key; access is IAM-controlled
- **`secret()` resolves at deploy** — `ampx` reads the SSM value at deploy time and bakes it into the Lambda's environment. The running Lambda does not re-read SSM, so rotating a secret requires a backend redeploy to take effect (see [Rotating a secret](#rotating-a-secret)).

---

## Hard rules

- **Never hardcode secrets in source files** — always go through `APP_SECRETS` and `secret()`
- **Never commit `.env`** — gitignored by default in this template
- **Use stdin redirect, not pipe** — `gh secret set ... < .env`, not `cat .env | gh secret set ...`
