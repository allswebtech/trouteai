"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useNeedsStore } from "@/store/needsStore";
import BrandMark from "./layouts/BrandMark";
import RestartButton from "./layouts/RestartButton";
import { getActiveSidebarHref } from "@/shared/utils/sidebarRouteMatch";
import { APP_CONFIG } from "@/shared/constants/appConfig";
import BrandCredit from "@/shared/components/BrandCredit";
import { useTranslations } from "next-intl";
import {
  HIDDEN_SIDEBAR_GROUP_LABELS_SETTING_KEY,
  normalizeHiddenSidebarGroupLabels,
} from "@/shared/constants/sidebarGroupVisibility";
import {
  HIDDEN_SIDEBAR_ITEMS_SETTING_KEY,
  SIDEBAR_SETTINGS_UPDATED_EVENT,
  SIDEBAR_SECTION_ORDER_KEY,
  SIDEBAR_ITEM_ORDER_KEY,
  SIDEBAR_SECTIONS,
  ALL_PAGE_SECTIONS,
  getSectionItems,
  normalizeHiddenSidebarItems,
  applySectionOrder,
  applyItemOrder,
  type SidebarSectionId,
  type SidebarItemDefinition,
  type SidebarItemGroup,
  type SidebarItemOrder,
} from "@/shared/constants/sidebarVisibility";

/** The wide menu: the ten items of the gateway, in groups that are always open. On a phone the bar and
    the More page take its place (see BottomBar and the More page). */
export default function Sidebar() {
  const pathname = usePathname();
  const t = useTranslations("sidebar");
  const [hiddenSidebarItems, setHiddenSidebarItems] = useState<string[]>([]);
  // Nav items render only after settings load, so the full menu never flashes before a saved
  // choice (hidden items, order) is applied.
  const [sidebarSettingsLoaded, setSidebarSettingsLoaded] = useState(false);
  const [hiddenSidebarGroupLabels, setHiddenSidebarGroupLabels] = useState<string[]>([]);
  const [sidebarSectionOrder, setSidebarSectionOrder] = useState<SidebarSectionId[]>([]);
  const [sidebarItemOrder, setSidebarItemOrder] = useState<SidebarItemOrder>({});
  const [customAppName, setCustomAppName] = useState<string | null>(null);
  const [customLogo, setCustomLogo] = useState<string | null>(null);
  const needs = useNeedsStore((state) => state.count);

  useEffect(() => {
    const applySettings = (data) => {
      setHiddenSidebarItems(normalizeHiddenSidebarItems(data?.[HIDDEN_SIDEBAR_ITEMS_SETTING_KEY]));
      setHiddenSidebarGroupLabels(
        normalizeHiddenSidebarGroupLabels(data?.[HIDDEN_SIDEBAR_GROUP_LABELS_SETTING_KEY])
      );
      setCustomAppName(data?.instanceName || null);
      setCustomLogo(data?.customLogoBase64 || data?.customLogoUrl || null);
    };

    fetch("/api/settings")
      .then((res) => res.json())
      .then((data) => {
        applySettings(data);
        if (Array.isArray(data?.[SIDEBAR_SECTION_ORDER_KEY])) {
          setSidebarSectionOrder(data[SIDEBAR_SECTION_ORDER_KEY] as SidebarSectionId[]);
        }
        if (data?.[SIDEBAR_ITEM_ORDER_KEY] && typeof data[SIDEBAR_ITEM_ORDER_KEY] === "object") {
          setSidebarItemOrder(data[SIDEBAR_ITEM_ORDER_KEY] as SidebarItemOrder);
        }
      })
      .catch(() => {})
      .finally(() => setSidebarSettingsLoaded(true));

    const handleSettingsUpdated = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail || {};
      if (HIDDEN_SIDEBAR_ITEMS_SETTING_KEY in detail) {
        setHiddenSidebarItems(
          normalizeHiddenSidebarItems(detail[HIDDEN_SIDEBAR_ITEMS_SETTING_KEY])
        );
      }
      if (HIDDEN_SIDEBAR_GROUP_LABELS_SETTING_KEY in detail) {
        setHiddenSidebarGroupLabels(
          normalizeHiddenSidebarGroupLabels(detail[HIDDEN_SIDEBAR_GROUP_LABELS_SETTING_KEY])
        );
      }
      if (SIDEBAR_SECTION_ORDER_KEY in detail && Array.isArray(detail[SIDEBAR_SECTION_ORDER_KEY])) {
        setSidebarSectionOrder(detail[SIDEBAR_SECTION_ORDER_KEY] as SidebarSectionId[]);
      }
      if (
        SIDEBAR_ITEM_ORDER_KEY in detail &&
        detail[SIDEBAR_ITEM_ORDER_KEY] &&
        typeof detail[SIDEBAR_ITEM_ORDER_KEY] === "object"
      ) {
        setSidebarItemOrder(detail[SIDEBAR_ITEM_ORDER_KEY] as SidebarItemOrder);
      }
      if ("instanceName" in detail) setCustomAppName((detail.instanceName as string) || null);
      if ("customLogoBase64" in detail) {
        setCustomLogo((detail.customLogoBase64 as string) || null);
      } else if ("customLogoUrl" in detail) {
        setCustomLogo((detail.customLogoUrl as string) || null);
      }
    };

    window.addEventListener(SIDEBAR_SETTINGS_UPDATED_EVENT, handleSettingsUpdated as EventListener);
    return () =>
      window.removeEventListener(
        SIDEBAR_SETTINGS_UPDATED_EVENT,
        handleSettingsUpdated as EventListener
      );
  }, []);

  const getSidebarLabel = (key: string, fallback: string) =>
    typeof t.has === "function" && t.has(key) ? t(key) : fallback;

  const resolveItem = (item: SidebarItemDefinition, hidden: Set<string>) => {
    if (hidden.has(item.id)) return null;
    const subtitle = item.subtitleKey
      ? getSidebarLabel(item.subtitleKey, item.subtitleFallback ?? "")
      : item.subtitleFallback;
    return {
      ...item,
      label: getSidebarLabel(item.i18nKey, item.labelFallback ?? item.id),
      subtitle: subtitle || undefined,
    };
  };

  const hiddenSidebarSet = new Set(hiddenSidebarItems);
  const hiddenSidebarGroupLabelsSet = new Set(hiddenSidebarGroupLabels);

  const orderedSections = applySectionOrder(
    SIDEBAR_SECTIONS,
    sidebarSectionOrder
  );

  const visibleSections = orderedSections
    .map((section) => {
      const orderedChildren = applyItemOrder(
        section.children,
        sidebarItemOrder[section.id as SidebarSectionId] ?? []
      );

      const children = orderedChildren
        .map((child) => {
          if ("type" in child && child.type === "group") {
            const items = child.items
              .map((item) => resolveItem(item, hiddenSidebarSet))
              .filter(Boolean) as (SidebarItemDefinition & { label: string })[];
            if (items.length === 0) return null;
            // Smart-grouping: single visible item → inline flat (no group header)
            if (items.length === 1) return items[0];
            return {
              ...child,
              title: getSidebarLabel(child.titleKey, child.titleFallback),
              separatorHidden: hiddenSidebarGroupLabelsSet.has(child.id),
              items,
            } as SidebarItemGroup & {
              title: string;
              separatorHidden: boolean;
              items: (SidebarItemDefinition & { label: string })[];
            };
          }
          return resolveItem(child as SidebarItemDefinition, hiddenSidebarSet);
        })
        .filter(Boolean);

      return {
        ...section,
        title: getSidebarLabel(section.titleKey, section.titleFallback),
        children,
      };
    })
    .filter((section) => {
      const allItems = section.children.flatMap((child: any) =>
        child.type === "group" ? child.items : [child]
      );
      return allItems.length > 0;
    });

  // A detail page lights the menu item it belongs to; every other page lights its own item.
  const activeHref = (() => {
    const pages = ALL_PAGE_SECTIONS.flatMap(getSectionItems);
    const own = pages.find((item) => item.href === getActiveSidebarHref(pathname, pages));
    const owner = own?.parent ? pages.find((item) => item.id === own.parent) : own;
    return owner?.href ?? null;
  })();

  const displaySections = visibleSections;

  const renderNavLink = (item) => {
    const active = !item.external && activeHref === item.href;
    const content = (
      <>
        <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
          {item.icon}
        </span>
        <span className="min-w-0 flex-1 truncate" title={item.subtitle || item.label}>
          {item.label}
        </span>
        {item.id === "home" && needs > 0 && <span className="nav-badge">{needs}</span>}
      </>
    );
    if (item.external) {
      return (
        <a
          key={item.href}
          href={item.href}
          target="_blank"
          rel="noopener noreferrer"
          data-easy="item"
        >
          {content}
        </a>
      );
    }
    return (
      <Link
        key={item.href}
        href={item.href}
        prefetch={false}
        data-easy="item"
        aria-current={active ? "page" : undefined}
      >
        {content}
      </Link>
    );
  };

  return (
    <>
      <aside
        data-easy="menu"
        className="sticky top-0 hidden h-dvh w-[232px] shrink-0 flex-col border-e border-border bg-sidebar px-3.5 pb-3.5 pt-[18px] wide:flex"
      >
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:m-2 focus:rounded-control focus:bg-primary focus:p-3 focus:text-sm focus:text-on-primary"
        >
          {t("skipToContent")}
        </a>

        <Link
          href="/home"
          prefetch={false}
          className="mb-[18px] flex min-w-0 items-center gap-2.5 rounded-control px-1"
        >
          <BrandMark size={36} logo={customLogo} name={customAppName || APP_CONFIG.name} />
          <span
            className="truncate text-[19px] font-bold tracking-[-0.01em] text-text-main"
            title={customAppName || APP_CONFIG.name}
          >
            {customAppName || APP_CONFIG.name}
          </span>
        </Link>

        <nav
          aria-label={t("mainNavigation")}
          className="min-h-0 flex-1 overflow-y-auto pb-3 custom-scrollbar"
        >
          {(sidebarSettingsLoaded ? displaySections : []).map((section, idx) => {
            const isFirst = idx === 0;
            const sectionItems = section.children.flatMap((child: any) =>
              child.type === "group" ? child.items : [child]
            );

            if (section.showTitle === false) {
              return (
                <div key={section.id} className={isFirst ? "flex flex-col gap-0.5" : "mt-3.5 flex flex-col gap-0.5"}>
                  {sectionItems.map(renderNavLink)}
                </div>
              );
            }

            // A group: a plain label (a link when it has its own page), always open
            return (
              <div key={section.id} className={isFirst ? "flex flex-col gap-0.5" : "mt-3.5 flex flex-col gap-0.5"}>
                {section.headingHref ? (
                  <Link
                    href={section.headingHref}
                    prefetch={false}
                    className="nav-group-title block hover:text-text-main"
                  >
                    {section.title}
                  </Link>
                ) : (
                  <div className="nav-group-title">{section.title}</div>
                )}
                {section.children.map((child: any) =>
                  child.type === "group" ? child.items.map(renderNavLink) : renderNavLink(child)
                )}
              </div>
            );
          })}
        </nav>

        <div className="flex shrink-0 flex-col gap-1 border-t border-border pt-3">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate px-1 text-xs tabular-nums text-text-muted">
              {APP_CONFIG.name} {APP_CONFIG.version}
            </span>
            <RestartButton />
          </div>
          <BrandCredit className="px-1" />
        </div>
      </aside>

    </>
  );
}
