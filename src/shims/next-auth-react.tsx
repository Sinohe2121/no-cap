/**
 * Shim for `next-auth/react` → Amplify (Cognito/Okta). The app's pages call
 * useSession()/signIn()/signOut() and read session.user.role. Auth itself is
 * handled by the AuthGate in main.tsx; this just surfaces the signed-in user.
 *
 * NOTE: role is defaulted to "ADMIN" so the admin-gated pages remain usable for
 * any signed-in Okta user. Real role enforcement (Cognito groups) is a
 * follow-up — see PR body.
 */
import { useEffect, useState, type ReactNode } from "react";
import { fetchUserAttributes, signInWithRedirect, signOut as amplifySignOut } from "aws-amplify/auth";

export interface SessionUser {
  name?: string | null;
  email?: string | null;
  role?: string;
}
export interface Session {
  user: SessionUser;
}
type Status = "loading" | "authenticated" | "unauthenticated";

export function SessionProvider({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

export function useSession(): { data: Session | null; status: Status } {
  const [data, setData] = useState<Session | null>(null);
  const [status, setStatus] = useState<Status>("loading");

  useEffect(() => {
    let active = true;
    fetchUserAttributes()
      .then((attrs) => {
        if (!active) return;
        const name =
          attrs.name ||
          [attrs.given_name, attrs.family_name].filter(Boolean).join(" ") ||
          attrs.email ||
          null;
        setData({ user: { name, email: attrs.email ?? null, role: "ADMIN" } });
        setStatus("authenticated");
      })
      .catch(() => {
        if (!active) return;
        setData(null);
        setStatus("unauthenticated");
      });
    return () => {
      active = false;
    };
  }, []);

  return { data, status };
}

interface SignInResponse {
  error: string | null;
  ok: boolean;
  url: string | null;
}

// Accepts next-auth's (provider, options) signature but ignores them — auth is
// the Okta AuthGate. The legacy /login page is unreachable behind the gate;
// this just redirects to Okta. Returns a next-auth-shaped result so callers
// that read `.error`/`.ok` compile.
export async function signIn(
  _provider?: string,
  _options?: Record<string, unknown>,
): Promise<SignInResponse> {
  void _provider;
  void _options;
  try {
    await signInWithRedirect({ provider: { custom: "Okta" } });
  } catch {
    /* already redirecting */
  }
  return { error: null, ok: true, url: null };
}

export function signOut(_options?: Record<string, unknown>): Promise<void> {
  void _options;
  return amplifySignOut();
}
