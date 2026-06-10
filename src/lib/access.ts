/**
 * App access + role resolution.
 *
 * Authentication is Okta (any cognito-workbench-envoy member can reach the app).
 * Authorization is the User registry: a person can use no-cap only if their
 * Okta email has a User row, and that row's `role` (ADMIN | VIEWER) drives the
 * in-app permission matrix. Admins manage the registry at /admin/users.
 *
 * First-run bootstrap: if the registry is empty, the first person to sign in is
 * auto-provisioned as ADMIN — otherwise nobody could ever get in to add users.
 *
 * NOTE: this gates the UI. The Amplify data models are allow.authenticated(),
 * so hard data-layer enforcement for sensitive data still needs Cognito groups /
 * a dedicated pool (infra follow-up).
 */
import { fetchUserAttributes, fetchAuthSession } from "aws-amplify/auth";
import { client } from "@/client";
import { listAll } from "@/lib/api/_shared";

export interface AccessInfo {
  email: string;
  name: string;
  authorized: boolean;
  role: string;
}

let cached: Promise<AccessInfo> | null = null;

async function currentIdentity(): Promise<{ email: string; name: string }> {
  try {
    const a = await fetchUserAttributes();
    const name = a.name || [a.given_name, a.family_name].filter(Boolean).join(" ") || a.email || "";
    if (a.email) return { email: a.email.toLowerCase(), name };
  } catch {
    /* fall through to token claims */
  }
  try {
    const claims = (await fetchAuthSession()).tokens?.idToken?.payload;
    const email = typeof claims?.email === "string" ? claims.email.toLowerCase() : "";
    const name = typeof claims?.name === "string" ? claims.name : email;
    if (email) return { email, name };
  } catch {
    /* ignore */
  }
  return { email: "", name: "" };
}

export function resolveAccess(): Promise<AccessInfo> {
  if (!cached) {
    cached = (async (): Promise<AccessInfo> => {
      const { email, name } = await currentIdentity();
      if (!email) return { email: "", name, authorized: false, role: "VIEWER" };

      // Already provisioned? Paginated filtered scan — `filter` + `limit: 1`
      // only filters the first row scanned (see _shared.findGlobalConfig).
      const existing = (await listAll(client.models.User, { filter: { email: { eq: email } } }))[0];
      if (existing) return { email, name, authorized: true, role: existing.role || "VIEWER" };

      // First-run bootstrap: empty registry → first signer becomes ADMIN.
      const probe = await client.models.User.list({ limit: 1 });
      if (!probe.data || probe.data.length === 0) {
        await client.models.User.create({ email, name: name || email, role: "ADMIN" });
        return { email, name, authorized: true, role: "ADMIN" };
      }

      // Registry populated but this email isn't in it → not authorized.
      return { email, name, authorized: false, role: "VIEWER" };
    })();
  }
  return cached;
}

export function clearAccessCache() {
  cached = null;
}
