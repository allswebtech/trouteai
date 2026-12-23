// A web chat whose browser cookie refresh fails (the page cannot be opened, the context was
// closed under it) rejected a second promise nobody handled: the dedup cleanup's `.finally()`.
// The server's guard re-throws every unhandled rejection that is not an abort, so one failed
// refresh ended the gateway. Now the caller still gets the failure, nothing is left unhandled,
// the dedup entry is cleared (the next request refreshes again), and two requests at once still
// share one refresh. In-process: the browser work is the module's test override, nothing starts
// a browser or leaves the machine.
//   sh tests/checks/run.sh check-cookie-refresh-failure.mts
process.on("warning", () => {});

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const chat = await import("../../open-sse/services/browserBackedChat.ts");

let calls = 0;
chat.__setCookieRefreshOverrideForTesting(async () => {
  calls++;
  await new Promise((resolve) => setTimeout(resolve, 10));
  throw new Error("Target page, context or browser has been closed");
});

const domain = `refresh-check-${process.pid}.example`;
const refresh = () =>
  chat.__refreshCookiesViaBrowserForTesting("refresh-check", `https://${domain}/`, domain, null);

const first = refresh();
const second = refresh();
const outcomes = await Promise.allSettled([first, second]);
await settle();

check(
  "the caller gets the failed refresh",
  outcomes.every((o) => o.status === "rejected"),
  outcomes.map((o) => o.status).join(", ")
);
check("two requests at once share one refresh", calls === 1, `${calls} refreshes`);
check(
  "nothing is left unhandled",
  unhandled.length === 0,
  unhandled.map((r) => String((r as Error)?.message ?? r)).join("; ")
);

await refresh().catch(() => {});
await settle();
check("the next request refreshes again", calls === 2, `${calls} refreshes`);
check("still nothing unhandled after the second failure", unhandled.length === 0);

chat.__setCookieRefreshOverrideForTesting(null);
write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
