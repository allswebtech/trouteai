import type { MetadataRoute } from "next";
import { PWA_THEME_COLORS } from "@/shared/constants/pwaThemeColors";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "TRouteAI",
    short_name: "TRouteAI",
    description:
      "Self-hosted AI gateway to route, manage, and optimize multiple LLM providers through a single API.",
    start_url: "/dashboard",
    scope: "/",
    display: "standalone",
    orientation: "any",
    // The manifest holds one colour: the light page background. It is fetched once per install,
    // so it can't follow the mode; the live viewport theme-color in layout.tsx does.
    background_color: PWA_THEME_COLORS.light,
    theme_color: PWA_THEME_COLORS.light,
    categories: ["developer-tools", "productivity", "utilities"],
    lang: "en",
    dir: "ltr",
    prefer_related_applications: false,
    icons: [
      {
        src: "/icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
      {
        src: "/apple-touch-icon.png",
        sizes: "180x180",
        type: "image/png",
      },
    ],
  };
}
