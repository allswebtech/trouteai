export * from "./sidebarVisibility/types";
export { SIDEBAR_SECTIONS, LEGACY_PAGE_SECTIONS, ALL_PAGE_SECTIONS } from "./sidebarVisibility/sections";

import { HIDEABLE_SIDEBAR_ITEM_IDS } from "./sidebarVisibility/types";
import type {
  HideableSidebarItemId,
  SidebarSectionId,
  SidebarItemDefinition,
  SidebarSectionChild,
  SidebarSectionDefinition,
} from "./sidebarVisibility/types";

export function getSectionItems(
  section: SidebarSectionDefinition | { children: readonly SidebarSectionChild[] }
): readonly SidebarItemDefinition[] {
  return section.children.flatMap((child) =>
    "type" in child && child.type === "group" ? child.items : [child as SidebarItemDefinition]
  );
}

// ─── Ordering & setting keys ──────────────────────────────────────────────────

export const HIDDEN_SIDEBAR_ITEMS_SETTING_KEY = "hiddenSidebarItems";
export const SIDEBAR_SECTION_ORDER_KEY = "sidebarSectionOrder";
export const SIDEBAR_ITEM_ORDER_KEY = "sidebarItemOrder";
export const SIDEBAR_SETTINGS_UPDATED_EVENT = "trouteai:settings-updated";

/** Set to true by the Menu page whenever a person saves a menu choice there. */
export const SIDEBAR_CHOICE_MADE_KEY = "sidebarChoiceMade";

// What versions 1.0.12 and 1.0.13 stored as the default of a fresh install: every page of the old
// menu but six hidden. It is no choice of a person (see isUntouchedMinimalMenu).
const LEGACY_MINIMAL_HIDDEN: readonly string[] = [
  "endpoints", "combos-live", "quota", "costs-quota-share", "analytics-combo-health",
  "analytics-utilization", "cache", "provider-stats", "activity", "logs", "logs-proxy",
  "logs-console", "logs-timeline", "health", "runtime", "costs", "costs-pricing", "costs-budget",
  "audit", "playground", "settings-general", "settings-appearance", "settings-ai",
  "settings-routing", "settings-resilience", "settings-advanced", "settings-security",
  "settings-feature-flags", "settings-cache", "settings-sidebar",
];

/**
 * True for a saved hidden list that is exactly the minimal list of 1.0.12 and 1.0.13 and was not
 * made on the Menu page of this version: it counts as no choice and every item is shown.
 */
export function isUntouchedMinimalMenu(hidden: unknown, choiceMade: unknown): boolean {
  if (choiceMade === true || !Array.isArray(hidden)) return false;
  return (
    hidden.length === LEGACY_MINIMAL_HIDDEN.length &&
    LEGACY_MINIMAL_HIDDEN.every((id) => hidden.includes(id))
  );
}

// ─── Ordering utilities ───────────────────────────────────────────────────────

export function applySectionOrder(
  sections: readonly SidebarSectionDefinition[],
  order: SidebarSectionId[]
): SidebarSectionDefinition[] {
  if (order.length === 0) return [...sections];
  const knownIds = new Set(sections.map((s) => s.id));
  const validOrder = order.filter((id) => knownIds.has(id));
  const orderMap = new Map(validOrder.map((id, i) => [id, i]));
  return [...sections].sort((a, b) => {
    const ai = orderMap.get(a.id) ?? validOrder.length + sections.indexOf(a);
    const bi = orderMap.get(b.id) ?? validOrder.length + sections.indexOf(b);
    return ai - bi;
  });
}

export function applyItemOrder(
  children: readonly SidebarSectionChild[],
  order: string[]
): SidebarSectionChild[] {
  if (order.length === 0) return [...children];
  const getChildId = (c: SidebarSectionChild): string =>
    "type" in c && c.type === "group" ? c.id : (c as SidebarItemDefinition).id;
  const knownIds = new Set(children.map(getChildId));
  const validOrder = order.filter((id) => knownIds.has(id));
  const orderMap = new Map(validOrder.map((id, i) => [id, i]));
  return [...children].sort((a, b) => {
    const aId = getChildId(a);
    const bId = getChildId(b);
    const ai = orderMap.get(aId) ?? validOrder.length + children.indexOf(a);
    const bi = orderMap.get(bId) ?? validOrder.length + children.indexOf(b);
    return ai - bi;
  });
}

// ─── Settings helpers ─────────────────────────────────────────────────────────

export function normalizeHiddenSidebarItems(value: unknown): HideableSidebarItemId[] {
  if (!Array.isArray(value)) return [];

  const hiddenItems = new Set<HideableSidebarItemId>();

  for (const item of value) {
    if (
      typeof item === "string" &&
      HIDEABLE_SIDEBAR_ITEM_IDS.includes(item as HideableSidebarItemId)
    ) {
      hiddenItems.add(item as HideableSidebarItemId);
    }
  }

  return HIDEABLE_SIDEBAR_ITEM_IDS.filter((item) => hiddenItems.has(item));
}
