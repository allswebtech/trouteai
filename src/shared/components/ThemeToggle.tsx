"use client";

import { useTranslations } from "next-intl";
import { useTheme } from "@/shared/hooks/useTheme";
import Button from "./Button";
import Icon from "./Icon";

export default function ThemeToggle({
  className,
  variant = "default",
}: {
  className?: string;
  variant?: "default" | "card";
}) {
  const { setTheme, isDark } = useTheme();
  const t = useTranslations("header");
  const label = isDark ? t("switchToLightMode") : t("switchToDarkMode");
  return (
    <Button
      variant={variant === "card" ? "outline" : "ghost"}
      size="icon"
      className={className}
      // The opposite of what shows: from the system choice on a dark system one press turns light.
      onClick={() => setTheme(isDark ? "light" : "dark")}
      aria-label={label}
      title={label}
    >
      <Icon name={isDark ? "light_mode" : "dark_mode"} size={20} />
    </Button>
  );
}
