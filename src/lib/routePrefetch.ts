/**
 * Route-chunk prefetch. Every page is lazy-loaded (App.tsx), so the first
 * visit to a route pays a network round trip for its JS chunk *after* the
 * click. Prefetching the chunk on nav-link hover/focus (and idle-prefetching
 * the most-visited routes after boot) means the code is usually already in
 * the browser's module cache by the time the user lands.
 *
 * Import specifiers must match App.tsx exactly — Vite dedupes dynamic imports
 * of the same module into one chunk, so these warm the same files the router
 * loads. Covers the sidebar destinations; deeper routes load on demand.
 */
const ROUTE_IMPORTS: Record<string, () => Promise<unknown>> = {
  "/dashboard": () => import("@/app/dashboard/page"),
  "/projects": () => import("@/app/projects/page"),
  "/developers": () => import("@/app/developers/page"),
  "/engineering-health": () => import("@/app/engineering-health/page"),
  "/team-view": () => import("@/app/team-view/page"),
  "/accounting": () => import("@/app/accounting/page"),
  "/reports": () => import("@/app/reports/page"),
  "/admin": () => import("@/app/admin/page"),
};

const prefetched = new Set<string>();

/** Warm a route's JS chunk; safe to call repeatedly (no-ops after the first). */
export function prefetchRoute(href: string): void {
  const load = ROUTE_IMPORTS[href];
  if (!load || prefetched.has(href)) return;
  prefetched.add(href);
  load().catch(() => prefetched.delete(href)); // retry on next hover if it failed
}

/** After boot, warm the most-visited routes while the browser is idle. */
export function idlePrefetchRoutes(hrefs: string[]): void {
  const run = () => hrefs.forEach(prefetchRoute);
  if ("requestIdleCallback" in window) {
    (window as any).requestIdleCallback(run, { timeout: 5000 });
  } else {
    setTimeout(run, 2000);
  }
}
