// The proxy log detail shows the proxy an event went through. A proxy saved with a sign-in has its
// username and password redacted everywhere else in the dashboard, so the detail must not print
// them either. This saves a proxy with a sign-in as the global proxy, resolves it the way a chat
// request does, logs the event, and renders the detail of that entry. In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-proxy-log-secret.mts
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import messages from "../../src/i18n/messages/en.json" with { type: "json" };

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { createProxyAndAssign } = await import("../../src/lib/db/proxies.ts");
const { resolveProxyForConnection } = await import("../../src/lib/db/settings.ts");
const { logProxyEvent, getProxyLogs } = await import("../../src/lib/proxyLogger.ts");
const { default: ProxyLogDetail } = await import("../../src/shared/components/ProxyLogDetail.tsx");

const user = ["alpha", "user"].join("-");
const pass = ["made", "up", "pass"].join("-");
await createProxyAndAssign(
  {
    name: "shop proxy",
    type: "http",
    host: "proxy.example",
    port: 8080,
    username: user,
    password: pass,
  },
  { scope: "global", scopeId: null }
);

const resolved = (await resolveProxyForConnection("conn-example")) as {
  proxy?: Record<string, unknown> | null;
  level?: string;
};
check(
  "the global proxy resolves with its sign-in (the stand-in is real)",
  resolved?.proxy?.host === "proxy.example" && resolved?.proxy?.password === pass,
  `level ${resolved?.level}`
);

logProxyEvent({
  status: "success",
  proxy: resolved?.proxy as never,
  level: resolved?.level || "global",
  provider: "openai",
  targetUrl: "openai/example-model",
  latencyMs: 12,
});
const entry = getProxyLogs({ limit: 1 })[0];
check("the event is in the proxy log", entry?.proxy?.host === "proxy.example");

// The detail reads its labels with useTranslations, as on the dashboard. Its dialog draws through
// a portal, which markup made on the server leaves empty, so the body is rendered in its place:
// the detail runs as part of a wrapper (its hooks with it) and the wrapper renders what the
// dialog would show.
type DetailLog = Parameters<typeof ProxyLogDetail>[0]["log"];
function DetailBody({ log }: { log: DetailLog }) {
  const dialog = ProxyLogDetail({ log, onClose: () => {} }) as {
    props: { children?: unknown };
  };
  return dialog.props.children as never;
}
const render = (log: DetailLog) =>
  renderToStaticMarkup(
    createElement(
      NextIntlClientProvider,
      { locale: "en", messages, timeZone: "UTC" },
      createElement(DetailBody, { log })
    )
  );

const html = render(entry);
check(
  "the detail shows the proxy host and port",
  html.includes("proxy.example") && html.includes("8080")
);
check("the detail does not show the proxy password", !html.includes(pass));
check("the detail does not show the proxy username", !html.includes(user));

// A relay proxy carries its sign-in as relayAuth; that stays hidden too.
const relayAuth = ["relay", "made", "up"].join("-");
const relayHtml = render({
  ...entry,
  proxy: { type: "http", host: "relay.example", port: 443, relayAuth },
});
check(
  "the detail does not show a relay sign-in",
  relayHtml.includes("relay.example") && !relayHtml.includes(relayAuth)
);

// An entry read back from the database has only type, host and port; it shows as before.
const stored = { ...entry, proxy: { type: "http", host: "proxy.example", port: 8080 } };
const storedHtml = render(stored);
check(
  "a stored entry shows its type, host and port",
  storedHtml.includes(
    JSON.stringify({ type: "http", host: "proxy.example", port: 8080 }, null, 2).replace(
      /"/g,
      "&quot;"
    )
  )
);

if (failed > 0) process.exitCode = 1;
