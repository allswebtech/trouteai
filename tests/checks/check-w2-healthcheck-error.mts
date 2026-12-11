// Settings, Proxy, Global config: the proxy healthcheck shows a refused target address as text.
// The route answers a target that is not a URL (a typo such as "api.example.com/v1" without
// https://) with 400 and an error object; React cannot show an object, so the whole page stopped.
// The real route makes the answer (it refuses before any request leaves); the tab runs on
// page-hooks.mts. In-process, no server, no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-healthcheck-error.mts
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { findAll, mount, settle, stubFetch, textOf } from "./page-hooks.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Json = any;

const { updateSettings } = await import("../../src/lib/db/settings.ts");
await updateSettings({ requireLogin: false });
const route = await import("../../src/app/api/proxy-fallback/test/route.ts");
const { default: GlobalConfigTab } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/proxy/GlobalConfigTab.tsx");

// What the route answers for a target without a scheme.
const typo = "api.example.com/v1/models";
const res = await route.POST(
  new Request("http://localhost/api/proxy-fallback/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ targetUrl: typo }),
  })
);
const answer = { status: res.status, body: (await res.json()) as Json };
check(
  "the route refuses a target without a scheme with an error object",
  answer.status === 400 && typeof answer.body?.error === "object",
  `${answer.status} ${JSON.stringify(answer.body).slice(0, 90)}`
);

const renders = (node: unknown) => {
  try {
    return { html: renderToStaticMarkup(node as never), error: "" };
  } catch (e) {
    return { html: "", error: String((e as Error)?.message || e).slice(0, 70) };
  }
};

async function press(target: string, reply: { status: number; body: unknown }) {
  stubFetch((req) => {
    if (req.url.startsWith("/api/proxy-fallback/test")) return reply;
    if (req.url.startsWith("/api/settings/proxy")) return { body: { proxy: null } };
    if (req.url === "/api/settings")
      return {
        body: {
          defaultNewConnectionProxyEnabled: false,
          perKeyProxyEnabled: false,
          settingsRevision: 1,
        },
      };
    return { body: {} };
  });
  const page = mount(GlobalConfigTab);
  let tree = page.render();
  await settle();
  tree = page.render();
  // The target field (the kit's Input, type url) and the button with the play icon.
  const field = findAll(
    tree,
    (el) => el.props.type === "url" && typeof el.props.onChange === "function"
  )[0];
  field?.props.onChange({ target: { value: target } });
  tree = page.render();
  const run = findAll(
    tree,
    (el) => typeof el.props.onClick === "function" && el.props.icon === "play_arrow"
  )[0];
  await run?.props.onClick();
  await settle();
  tree = page.render();
  // The error box: the critical notice of the healthcheck card.
  const box = findAll(tree, (el) => el.props.variant === "critical")[0];
  return { found: !!field && !!run, box };
}

{
  const { found, box } = await press(typo, answer);
  check("the target field and the healthcheck button are on the tab", found);
  const shown = box ? renders(createElement("div", null, box.props.children)) : null;
  check(
    "the refused target shows as text and the tab keeps working",
    !!shown && !shown.error && shown.html.length > 0,
    shown ? shown.error || shown.html : "no error box"
  );
}
{
  // A string error stays the same text.
  const { box } = await press("https://example.com", {
    status: 400,
    body: { error: "Blocked private or local target URL" },
  });
  check(
    "a string error stays the same text",
    !!box && textOf(box) === "Blocked private or local target URL",
    box ? textOf(box) : "no error box"
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
