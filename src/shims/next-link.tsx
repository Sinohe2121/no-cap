/**
 * Shim for `next/link` → react-router Link. Aliased in vite.config.ts +
 * tsconfig so the 42 pages importing `next/link` resolve here unchanged.
 */
import { forwardRef, type AnchorHTMLAttributes, type ReactNode } from "react";
import { Link as RouterLink } from "react-router-dom";

type Href = string | { pathname?: string; query?: Record<string, string | number> };

function hrefToString(href: Href): string {
  if (typeof href === "string") return href;
  const base = href.pathname ?? "";
  if (!href.query) return base;
  const qs = new URLSearchParams(
    Object.entries(href.query).map(([k, v]) => [k, String(v)]),
  ).toString();
  return qs ? `${base}?${qs}` : base;
}

interface NextLinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  href: Href;
  children?: ReactNode;
  // Next-only props we accept and ignore:
  prefetch?: boolean;
  replace?: boolean;
  scroll?: boolean;
  shallow?: boolean;
  passHref?: boolean;
  legacyBehavior?: boolean;
}

const Link = forwardRef<HTMLAnchorElement, NextLinkProps>(function Link(
  { href, children, prefetch, replace, scroll, shallow, passHref, legacyBehavior, ...rest },
  ref,
) {
  void prefetch; void scroll; void shallow; void passHref; void legacyBehavior;
  const to = hrefToString(href);
  // External / anchor links fall back to a plain <a>.
  if (/^(https?:|mailto:|tel:|#)/.test(to)) {
    return (
      <a ref={ref} href={to} {...rest}>
        {children}
      </a>
    );
  }
  return (
    <RouterLink ref={ref} to={to} replace={replace} {...rest}>
      {children}
    </RouterLink>
  );
});

export default Link;
