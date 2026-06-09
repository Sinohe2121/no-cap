import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Amplify } from "aws-amplify";
import { Hub } from "aws-amplify/utils";
import {
  fetchAuthSession,
  fetchUserAttributes,
  getCurrentUser,
  signInWithRedirect,
  signOut,
  type AuthUser,
} from "aws-amplify/auth";
import outputs from "../amplify_outputs.json";
import App from "./App";
import { installApiAdapter } from "@/lib/apiAdapter";
import { resolveAccess } from "@/lib/access";

// referenceAuth snapshots Cognito CallbackURLs at pipeline-deploy time and freezes
// them in amplify_outputs.json (amplify-backend#2488). Per-app URLs registered at
// runtime by .github/scripts/register-cognito-callback.sh don't appear here until
// the next backend redeploy. Override with the current origin so the OAuth flow
// works no matter which URL the app is loaded from (Amplify default or custom domain).
const origin = window.location.origin;
outputs.auth.oauth.redirect_sign_in_uri = [origin];
outputs.auth.oauth.redirect_sign_out_uri = [origin];

Amplify.configure(outputs);

// Route the app's legacy fetch('/api/...') calls to Amplify Data / Lambdas so
// the ported pages work unchanged. Must run after Amplify.configure.
installApiAdapter();

// Resolve a human-friendly name for the signed-in user. Federated Okta users
// otherwise surface only as an opaque "Okta_<id>" Cognito username. Prefer
// stored attributes, then fall back to the ID-token claims (where Okta
// federation reliably places name/email even when attributes aren't populated).
async function resolveDisplayName(): Promise<string | null> {
  try {
    const a = await fetchUserAttributes();
    const full = [a.given_name, a.family_name].filter(Boolean).join(" ");
    const fromAttrs = a.name || full || a.email;
    if (fromAttrs) return fromAttrs;
  } catch (err) {
    console.warn("fetchUserAttributes failed", err);
  }
  try {
    const claims = (await fetchAuthSession()).tokens?.idToken?.payload;
    if (claims) {
      const name = typeof claims.name === "string" ? claims.name : "";
      const given = typeof claims.given_name === "string" ? claims.given_name : "";
      const family = typeof claims.family_name === "string" ? claims.family_name : "";
      const email = typeof claims.email === "string" ? claims.email : "";
      const resolved = name || [given, family].filter(Boolean).join(" ") || email;
      if (resolved) return resolved;
    }
  } catch (err) {
    console.warn("fetchAuthSession failed", err);
  }
  return null;
}

function AuthGate() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [displayName, setDisplayName] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "redirecting" | "ready">("loading");
  const [access, setAccess] = useState<{ authorized: boolean; email: string } | null>(null);

  const hydrate = async () => {
    const u = await getCurrentUser();
    setUser(u);
    setDisplayName(await resolveDisplayName());
    // Okta says who you are; the User registry says whether you may use no-cap.
    const info = await resolveAccess();
    setAccess({ authorized: info.authorized, email: info.email });
    setStatus("ready");
  };

  useEffect(() => {
    hydrate().catch((err) => {
      console.warn("getCurrentUser failed, redirecting to SSO", err);
      setStatus("redirecting");
      signInWithRedirect({ provider: { custom: "Okta" } });
    });

    const unsub = Hub.listen("auth", ({ payload }) => {
      if (payload.event === "signedIn") {
        hydrate().catch((err) => {
          console.warn("hydrate after signedIn failed", err);
        });
      }
      if (payload.event === "signedOut") {
        setUser(null);
        setDisplayName(null);
        setStatus("redirecting");
        signInWithRedirect({ provider: { custom: "Okta" } });
      }
    });
    return unsub;
  }, []);

  if (status !== "ready" || !user) {
    return <p>{status === "redirecting" ? "Redirecting to Envoy SSO…" : "Loading…"}</p>;
  }

  // Authenticated via Okta but not provisioned in the User registry → no access.
  if (access && !access.authorized) {
    return (
      <main style={{ fontFamily: "system-ui", maxWidth: 520, margin: "5rem auto", textAlign: "center" }}>
        <h1 style={{ fontSize: 22 }}>Access not provisioned</h1>
        <p style={{ color: "#555", lineHeight: 1.5 }}>
          You're signed in as <strong>{access.email}</strong>, but this account hasn't been granted access to No Cap.
          Ask a No Cap administrator to add you under Admin Portal → Users.
        </p>
        <button onClick={() => signOut()} style={{ marginTop: 16 }}>
          Sign out
        </button>
      </main>
    );
  }

  // The app ships its own chrome (Sidebar/header), so render it directly rather
  // than the template's demo header. Display name + sign-out are exposed to the
  // app through the next-auth/react shim (useSession/signOut).
  void displayName;
  return <App />;
}

// Routes under /public/* render without auth. Document in README so app authors
// know to name public routes accordingly.
function Root() {
  const path = window.location.pathname;
  if (path === "/public" || path.startsWith("/public/")) {
    return <App />;
  }
  return <AuthGate />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>
);
