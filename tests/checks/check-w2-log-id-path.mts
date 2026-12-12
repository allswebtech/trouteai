// The request log page and the timeline open the request named by ?id= in the address. That id
// goes into the address of the detail request, so it must stay one path segment: an id such as
// "../oauth/kiro/auto-import" in a link would otherwise make the signed-in page call another
// API route. This runs the real components with stand-in React hooks (effects run at once) and a
// stand-in fetch that only records the address. No browser, no server, no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-log-id-path.mts
import { registerHooks } from "node:module";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const reactUrl = new URL("../../node_modules/react/index.js", import.meta.url).href;
const stubs: Record<string, string> = {
  react: `
import real from ${JSON.stringify(reactUrl)};
export const createElement = real.createElement;
export const Fragment = real.Fragment;
export const cloneElement = real.cloneElement;
export const isValidElement = real.isValidElement;
export function useState(init) { return [typeof init === "function" ? init() : init, () => {}]; }
export function useRef(init) { return { current: init }; }
export function useCallback(fn) { return fn; }
export function useMemo(fn) { return fn(); }
export function useEffect(fn) {
  try { fn(); } catch (error) { globalThis.__effectErrors.push(error); }
}
export function useImperativeHandle() {}
export function forwardRef(render) { return { render }; }
export function useId() { return "id"; }
export function useSyncExternalStore(subscribe, get) { return get(); }
export default real;
`,
  "next/navigation": `
export function useRouter() { return { replace() {}, push() {} }; }
export function usePathname() { return "/dashboard/logs"; }
export function useSearchParams() { return new URLSearchParams(); }
`,
  "next-intl": `
export function useTranslations() {
  const t = (key) => key;
  t.has = () => true;
  t.rich = (key) => key;
  return t;
}
export function useLocale() { return "en"; }
`,
  store: `export default function useEmailPrivacyStore() { return { emailsVisible: false }; }`,
};
const toUrl = (source: string) => "data:text/javascript," + encodeURIComponent(source);
const fromPage = (parentURL: unknown) =>
  /\/components\/(RequestTimeline|RequestLoggerV2)\.tsx|\/shared\/hooks\//.test(String(parentURL || ""));
registerHooks({
  resolve(specifier, context, next) {
    if (fromPage(context.parentURL)) {
      if (specifier in stubs && specifier !== "store") {
        return { url: toUrl(stubs[specifier]), shortCircuit: true };
      }
      if (specifier.includes("emailPrivacyStore")) {
        return { url: toUrl(stubs.store), shortCircuit: true };
      }
    }
    return next(specifier, context);
  },
});

const g = globalThis as Record<string, any>;
g.__effectErrors = [];
const noop = () => {};
g.window = { addEventListener: noop, removeEventListener: noop };
g.document = { addEventListener: noop, removeEventListener: noop, visibilityState: "visible" };

const { default: RequestTimeline } =
  await import("../../src/shared/components/RequestTimeline.tsx");
const { default: RequestLoggerV2 } =
  await import("../../src/shared/components/RequestLoggerV2.tsx");

// The stand-in fetch is installed after the imports: it only records, nothing leaves the process.
const calls: string[] = [];
g.fetch = async (url: unknown) => {
  calls.push(String(url));
  return new Response(null, { status: 404 });
};

async function detailCalls(open: () => unknown): Promise<string[]> {
  calls.length = 0;
  const realSetInterval = g.setInterval;
  const realFrame = g.requestAnimationFrame;
  g.setInterval = () => 0;
  g.requestAnimationFrame = () => 0;
  try {
    open();
  } finally {
    g.setInterval = realSetInterval;
    g.requestAnimationFrame = realFrame;
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  return calls.filter((url) => !url.startsWith("/api/usage/") && !url.startsWith("/api/provider-"));
}

const crafted = "../oauth/kiro/auto-import";
const normal = "1733450000000-ab12cd";
const pathOf = (url: string) => new URL(url, "http://localhost").pathname;

const pages: [string, (id: string) => unknown][] = [
  ["timeline", (id) => (RequestTimeline as (p: unknown) => unknown)({ initialSelectedId: id })],
  [
    "request log",
    (id) =>
      (RequestLoggerV2 as unknown as { render: (p: unknown, r: unknown) => unknown }).render(
        { initialSelectedId: id },
        null
      ),
  ],
];

for (const [name, open] of pages) {
  const plain = (await detailCalls(() => open(normal))).filter((u) => u.startsWith("/api/logs/"));
  check(
    `${name}: a normal id is fetched as before`,
    plain.includes(`/api/logs/${normal}`),
    plain.join(", ") || "no detail request"
  );

  const fromLink = await detailCalls(() => open(crafted));
  const paths = fromLink.map(pathOf);
  check(
    `${name}: an id from a link stays inside /api/logs`,
    paths.length > 0 && paths.every((p) => p.startsWith("/api/logs/")),
    paths.join(", ") || "no request"
  );
}

check(
  "the page code ran without errors",
  g.__effectErrors.length === 0,
  g.__effectErrors.map(String).join("; ")
);

if (failed > 0) process.exitCode = 1;
