/**
 * Shim for `next/navigation` → react-router. Covers the surface the app uses:
 * useRouter (push/replace/back/forward/refresh/prefetch), usePathname,
 * useSearchParams, useParams, redirect.
 */
import {
  useNavigate,
  useLocation,
  useParams as useRouterParams,
  useSearchParams as useRouterSearchParams,
} from "react-router-dom";

export function useRouter() {
  const navigate = useNavigate();
  return {
    push: (href: string) => navigate(href),
    replace: (href: string) => navigate(href, { replace: true }),
    back: () => navigate(-1),
    forward: () => navigate(1),
    refresh: () => {
      /* no-op in the SPA; data is re-fetched by component effects */
    },
    prefetch: () => {
      /* no-op */
    },
  };
}

export function usePathname(): string {
  return useLocation().pathname;
}

export function useSearchParams(): URLSearchParams {
  const [params] = useRouterSearchParams();
  return params;
}

export function useParams<T extends Record<string, string | string[]> = Record<string, string>>(): T {
  return useRouterParams() as unknown as T;
}

/** Next's redirect() interrupts render; in the SPA we do a hard navigation. */
export function redirect(href: string): never {
  window.location.assign(href);
  // Satisfy the `never` contract — execution does not continue past assign.
  throw new Error(`Redirecting to ${href}`);
}

export function notFound(): never {
  throw new Error("Not found");
}
