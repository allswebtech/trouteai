"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import useThemeStore from "@/store/themeStore";
import { applyThemeColor } from "@/shared/utils/themeColorMeta";

export function ThemeProvider({ children }) {
  const { initTheme } = useThemeStore();
  const pathname = usePathname();

  useEffect(() => {
    initTheme();
  }, [initTheme]);

  // A client navigation can re-mount the viewport `theme-color` tags with their server
  // content; point them back at the stored mode after each route change.
  useEffect(() => {
    applyThemeColor(useThemeStore.getState().theme);
  }, [pathname]);

  return <>{children}</>;
}
