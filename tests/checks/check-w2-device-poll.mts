// The device-code poll of GitHub Copilot and GitHub Enterprise Copilot
// (src/lib/oauth/providers/github.ts, ghe-copilot.ts). A JSON answer is read as before; an answer
// that is not JSON (an HTML error page of a proxy or of the server) comes back as
// "invalid_response" instead of a thrown "body already used" error. In-process: fetch is
// replaced, no network. The Enterprise host goes through the outbound guard, which looks the name
// up first: the check answers its made-up host with a documentation address.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-device-poll.mts
import dns from "node:dns";

const GHE_HOST = "ghe.example.test";
const originalPromisesLookup = dns.promises.lookup;
(dns.promises as { lookup: unknown }).lookup = async (host: string, options?: unknown) =>
  host === GHE_HOST
    ? [{ address: "203.0.113.20", family: 4 }]
    : (originalPromisesLookup as (h: string, o?: unknown) => Promise<unknown>)(host, options);

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { github } = await import("../../src/lib/oauth/providers/github.ts");
const { gheCopilot } = await import("../../src/lib/oauth/providers/ghe-copilot.ts");

let nextAnswer: () => Response = () => new Response("{}");
const seen: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  seen.push(String(input instanceof Request ? input.url : input));
  return nextAnswer();
}) as typeof fetch;

const html = () =>
  new Response("<html><body>502 Bad Gateway</body></html>", {
    status: 502,
    headers: { "content-type": "text/html" },
  });
const pending = () =>
  new Response(JSON.stringify({ error: "authorization_pending" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

async function poll(label: string, run: () => Promise<{ ok: boolean; data: any }>) {
  try {
    return { result: await run(), thrown: null as string | null };
  } catch (error) {
    return { result: null, thrown: `${label} threw: ${(error as Error)?.message}` };
  }
}

const githubConfig = { ...github.config, clientId: "made-up-client" };
const gheConfig = { clientId: "made-up-client", gheUrl: "https://ghe.example.test" };

for (const [label, run] of [
  ["GitHub", () => github.pollToken(githubConfig, "made-up-device-code")],
  ["GitHub Enterprise", () => gheCopilot.pollToken(gheConfig as any, "made-up-device-code")],
] as const) {
  nextAnswer = pending;
  const a = await poll(label, run as () => Promise<{ ok: boolean; data: any }>);
  check(
    `${label}: a JSON answer is read as before`,
    a.result?.ok === true && a.result?.data?.error === "authorization_pending",
    a.thrown ?? JSON.stringify(a.result)
  );

  nextAnswer = html;
  const b = await poll(label, run as () => Promise<{ ok: boolean; data: any }>);
  check(
    `${label}: an answer that is not JSON comes back as invalid_response`,
    b.result?.ok === false && b.result?.data?.error === "invalid_response",
    b.thrown ?? JSON.stringify(b.result)
  );
}

check(
  "the Enterprise poll goes to the configured host",
  seen.some((url) => url === "https://ghe.example.test/login/oauth/access_token")
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
