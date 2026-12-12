import type { HTMLAttributes, ReactNode, SVGProps } from "react";
import { cn } from "./lib/utils";
import {
  BRAND_GLYPH_COLOR,
  BRAND_GLYPH_VIEWBOX,
  BRAND_MARK_PATH,
  BRAND_NAME,
  BRAND_TILE_COLOR,
  BRAND_TILE_GLYPH_TRANSFORM,
  BRAND_TILE_RADIUS,
} from "./brand-vectors";

export {
  BRAND_GLYPH_COLOR,
  BRAND_GLYPH_VIEWBOX,
  BRAND_MARK_PATH,
  BRAND_NAME,
  BRAND_TILE_COLOR,
  BRAND_TILE_GLYPH_TRANSFORM,
  BRAND_TILE_RADIUS,
} from "./brand-vectors";

/** `tile`: the app icon as in public/favicon.svg. `glyph`: the route glyph alone, in currentColor. */
export type BrandMarkVariant = "tile" | "glyph";

export interface BrandMarkProps extends SVGProps<SVGSVGElement> {
  label?: string;
  variant?: BrandMarkVariant;
}

export function BrandMark({ label, variant = "glyph", className, ...props }: BrandMarkProps) {
  const tile = variant === "tile";
  return <svg viewBox={tile ? "0 0 512 512" : BRAND_GLYPH_VIEWBOX} className={cn("ci-brand-mark", className)}
    data-variant={variant} role={label ? "img" : undefined} aria-label={label}
    aria-hidden={label ? undefined : true} focusable="false" {...props}>
    {label && <title>{label}</title>}
    {tile && <rect width="512" height="512" rx={BRAND_TILE_RADIUS} fill={BRAND_TILE_COLOR} />}
    <path d={BRAND_MARK_PATH} fill={tile ? BRAND_GLYPH_COLOR : "currentColor"}
      transform={tile ? BRAND_TILE_GLYPH_TRANSFORM : undefined} />
  </svg>;
}

export interface BrandLogoProps extends HTMLAttributes<HTMLSpanElement> {
  /** The name shown and announced. Defaults to the product name. */
  label?: string;
  showMark?: boolean;
}

/** The tile and the name side by side. */
export function BrandLogo({ label = BRAND_NAME, showMark = true, className, ...props }: BrandLogoProps) {
  return <span role="img" aria-label={label} className={cn("ci-brand-logo", className)} {...props}>
    {showMark && <BrandMark variant="tile" />}
    <span className="ci-brand-name" aria-hidden="true">{label}</span>
  </span>;
}

export interface EditorialSectionProps extends HTMLAttributes<HTMLElement> {
  index: string; label: string; children?: ReactNode;
}
export function EditorialSection({ index, label, children, className, ...props }: EditorialSectionProps) {
  return <section className={cn("ci-editorial-section", className)} {...props}>
    <div className="ci-editorial-label"><span>{index}</span><span>{label}</span></div>{children}
  </section>;
}

export interface EditorialCardProps extends HTMLAttributes<HTMLElement> {
  eyebrow: string; title: string; description?: string; href: string; linkLabel?: string;
}
export function EditorialCard({ eyebrow, title, description, href, linkLabel = "Read more", className, ...props }: EditorialCardProps) {
  return <article className={cn("ci-editorial-card", className)} {...props}>
    <span className="ci-editorial-card-eyebrow">{eyebrow}</span>
    <h3><a href={href}>{title}</a></h3>{description && <p>{description}</p>}
    <a className="ci-editorial-card-link" href={href} aria-label={`${linkLabel}: ${title}`}>{linkLabel}<span aria-hidden="true">↗</span></a>
  </article>;
}
