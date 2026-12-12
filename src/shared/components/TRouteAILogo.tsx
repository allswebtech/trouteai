"use client";

// Deep import of the brand module only: the package barrel pulls every kit file (Radix, charts…)
// into each importer of the logo — Sidebar, login, error pages.
import { BRAND_NAME, BrandLogo, BrandMark } from "@trouteai/ui-kit/brand";
import { cn } from "@/shared/utils/cn";

type TRouteAILogoProps = { size?: number; className?: string };

/** Our app icon (public/favicon.svg) as inline SVG, so it works under any basePath. */
export default function TRouteAILogo({ size = 20, className = "" }: TRouteAILogoProps) {
  return (
    <BrandMark
      variant="tile"
      width={size}
      height={size}
      // `.ci-brand-mark { width: 1em; height: 1em }` beats SVG presentation attributes; the
      // inline style is what sizes the mark in a browser.
      style={{ width: size, height: size }}
      className={cn(className)}
    />
  );
}

interface TRouteAILockupProps {
  name?: string | null;
  logoSrc?: string | null;
  className?: string;
}

/** The mark and the name; white-label operators get their own name and logo instead. */
export function TRouteAILockup({ name, logoSrc, className }: TRouteAILockupProps) {
  if (name || logoSrc) {
    return (
      <span
        role="img"
        aria-label={name || BRAND_NAME}
        className={cn("inline-flex items-center gap-2", className)}
      >
        {logoSrc ? (
          // eslint-disable-next-line @next/next/no-img-element -- operator-supplied white-label logo (data: or remote URL), not a static/known asset
          <img src={logoSrc} alt="" className="size-6 object-contain" />
        ) : (
          <TRouteAILogo size={24} />
        )}
        {name && (
          <span aria-hidden="true" className="truncate font-semibold">
            {name}
          </span>
        )}
      </span>
    );
  }
  return <BrandLogo className={className} />;
}
