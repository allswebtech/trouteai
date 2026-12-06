"use client";

import { APP_CONFIG } from "@/shared/constants/appConfig";

/** The logo mark: a custom logo when one is set under Appearance, else the accent tile. */
export default function BrandMark({
  size = 36,
  logo,
  name,
}: {
  size?: number;
  logo?: string | null;
  name?: string;
}) {
  return (
    <span
      className="flex shrink-0 items-center justify-center rounded-control bg-primary text-on-primary"
      style={{ width: size, height: size }}
    >
      {logo ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={logo} alt={name || APP_CONFIG.name} className="size-[60%] object-contain" />
      ) : (
        <span
          className="material-symbols-outlined"
          style={{ fontSize: Math.round(size * 0.58) }}
          aria-hidden="true"
        >
          alt_route
        </span>
      )}
    </span>
  );
}
