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

  const hydrate = async () => {
    const u = await getCurrentUser();
    setUser(u);
    setStatus("ready");
    setDisplayName(await resolveDisplayName());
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
