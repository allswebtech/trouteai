// A tooltip shows next to its trigger also on a page that is scrolled down. The tooltip is drawn
// with position: fixed, so its top and left are viewport coordinates, the same ones
// getBoundingClientRect gives for the trigger. This runs the real Tooltip component with
// stand-in React hooks (its layout effect runs at once on a stand-in trigger and tooltip), so
// no browser is needed. In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-w2-tooltip-place.mts
import { register, registerHooks } from "node:module";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The stand-in hooks: the tooltip is visible, refs come from the stage, a layout effect runs
// at once. Everything else is the real React.
const reactUrl = new URL("../../node_modules/react/index.js", import.meta.url).href;
const stubSource = `
import real from ${JSON.stringify(reactUrl)};
const stage = globalThis.__tooltipStage;
export const cloneElement = real.cloneElement;
export const isValidElement = real.isValidElement;
export const createElement = real.createElement;
export const Fragment = real.Fragment;
export function useState() { return [stage.visible, () => {}]; }
export function useRef(initial) { return stage.refs.shift() ?? { current: initial }; }
export function useId() { return "tip"; }
export function useCallback(fn) { return fn; }
export function useEffect() {}
export function useLayoutEffect(fn) { fn(); }
export default real;
`;
const stubUrl = "data:text/javascript," + encodeURIComponent(stubSource);
const fromTooltip = (parentURL: unknown) =>
  String(parentURL || "").includes("/components/Tooltip.tsx");
if (typeof registerHooks === "function") {
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "react" && fromTooltip(context.parentURL)) {
        return { url: stubUrl, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
} else {
  // Node lines without registerHooks: the same hook, registered the older way.
  const hooks = `
export async function resolve(specifier, context, next) {
  if (specifier === "react" && String(context.parentURL || "").includes("/components/Tooltip.tsx")) {
    return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true };
  }
  return next(specifier, context);
}
`;
  register("data:text/javascript," + encodeURIComponent(hooks));
}

type Stage = { visible: boolean; refs: { current: unknown }[] };
const stage: Stage = { visible: true, refs: [] };
const g = globalThis as Record<string, unknown>;
g.__tooltipStage = stage;
const win = { scrollX: 0, scrollY: 0, innerWidth: 1280 };
g.window = win;
g.document = { body: { nodeType: 1 } };

const { default: Tooltip } = await import("../../src/shared/components/Tooltip.tsx");

type Box = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
};
const TIP = { width: 80, height: 24 };

// Where the tooltip lands in the window, for a trigger at `trigger` (window coordinates).
function place(position: string, scrollY: number, trigger: Box) {
  win.scrollY = scrollY;
  const style: Record<string, string> = {};
  const tip = { style, getBoundingClientRect: () => TIP };
  const wrap = { getBoundingClientRect: () => trigger };
  stage.refs = [{ current: null }, { current: wrap }, { current: tip }];
  const out = (Tooltip as (p: Record<string, unknown>) => any)({
    children: "label",
    content: "Help text",
    position,
  });
  const portal = out?.props?.children?.[1];
  const className = String(portal?.children?.props?.className ?? "");
  const top = Number.parseFloat(style.top);
  const left = Number.parseFloat(style.left);
  // A fixed box is placed in the window; an absolute one in the page, which is scrolled.
  const fixed = /\bfixed\b/.test(className);
  return { top: fixed ? top : top - scrollY, left, className };
}

const trigger: Box = { top: 300, bottom: 320, left: 100, right: 140, width: 40, height: 20 };
const above = { top: 300 - TIP.height - 8, left: 100 + 20 - TIP.width / 2 };

const atTop = place("top", 0, trigger);
check(
  "the tooltip is drawn in a portal",
  atTop.className.includes("fixed") || atTop.className.includes("absolute"),
  atTop.className.slice(0, 40)
);
check(
  "at the top of the page a tooltip sits 8 px above its trigger",
  atTop.top === above.top && atTop.left === above.left,
  `top ${atTop.top}, left ${atTop.left}`
);

const scrolledAbove = place("top", 600, trigger);
check(
  "on a page scrolled 600 px a tooltip still sits 8 px above its trigger",
  scrolledAbove.top === above.top && scrolledAbove.left === above.left,
  `top ${scrolledAbove.top}, expected ${above.top}`
);

const scrolledBelow = place("bottom", 600, trigger);
check(
  "on a scrolled page a tooltip below sits 8 px below its trigger",
  scrolledBelow.top === 320 + 8,
  `top ${scrolledBelow.top}, expected ${320 + 8}`
);

const scrolledRight = place("right", 600, trigger);
check(
  "on a scrolled page a tooltip to the right sits beside its trigger",
  scrolledRight.left === 140 + 8 && scrolledRight.top === 300 + 10 - TIP.height / 2,
  `top ${scrolledRight.top}, left ${scrolledRight.left}`
);

const edge = place("top", 600, { ...trigger, left: 1250, right: 1290 });
check(
  "a tooltip near the right edge stays inside the window",
  edge.left === win.innerWidth - TIP.width - 8,
  `left ${edge.left}`
);

if (failed > 0) process.exitCode = 1;
