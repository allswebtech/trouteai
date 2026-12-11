// Webhook deliveries must never reach a cloud metadata address, also not through a redirect. The
// transport (src/lib/webhooks/transport.ts) follows a redirect only after the next address passes
// the same check as the first one, so a receiver answering 307 to the metadata address fails.
// Every request goes to an undici MockAgent with network connections switched off, and every
// delivery gets a made-up resolver and that mock as its fetch: nothing leaves the process, and no
// name is looked up in DNS.
import { MockAgent, setGlobalDispatcher } from "undici";

delete process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS;

const agent = new MockAgent();
agent.disableNetConnect();
setGlobalDispatcher(agent);

let metadataHits = 0;
const received: Array<{ path: string; body: string; headers: Record<string, string> }> = [];

const hooks = agent.get("https://hooks.example.com");
hooks.intercept({ path: "/probe", method: "GET" }).reply(299, "mock").persist();
hooks
  .intercept({ path: "/moved", method: "POST" })
  .reply(307, "", { headers: { location: "http://169.254.169.254/latest/meta-data/" } })
  .persist();
hooks
  .intercept({ path: "/ok", method: "POST" })
  .reply((opts: any) => {
    received.push({
      path: String(opts.path),
      body: String(opts.body ?? ""),
      headers: Object.fromEntries(
        Object.entries((opts.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          String(v),
        ])
      ),
    });
    return { statusCode: 200, data: "ok" };
  })
  .persist();
agent
  .get("http://169.254.169.254")
  .intercept({ path: () => true, method: () => true })
  .reply(() => {
    metadataHits++;
    return { statusCode: 200, data: "made-up metadata" };
  })
  .persist();

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed = true;
}

// The mock must answer before any delivery runs, so no request can reach a real address.
const probe = await fetch("https://hooks.example.com/probe").catch(() => null);
if (!probe || probe.status !== 299) {
  console.log("FAIL the global fetch does not use the mock agent; no delivery was run");
  process.exit(1);
}

const { deliverWebhook, postWebhook } = await import("../../src/lib/webhooks/transport");
const { buildSlackPayload } = await import("../../src/lib/webhooks/integrations/slack");
const { buildDiscordPayload } = await import("../../src/lib/webhooks/integrations/discord");

// hooks.example.com stands for a public receiver (a documentation address, never connected to:
// the mock answers). An IP literal such as 169.254.169.254 is not looked up at all.
const lookup = async (hostname: string) => {
  if (hostname !== "hooks.example.com") throw new Error(`unexpected lookup ${hostname}`);
  return [{ address: "93.184.216.34", family: 4 }];
};
const options = { lookup, fetchImpl: globalThis.fetch };

const payload = {
  event: "test.ping" as const,
  timestamp: new Date().toISOString(),
  data: { message: "made-up ping" },
};
const secret = "whsec_" + "made-up-value";

// 1. A normal delivery still arrives, signed, with its body.
const ok = await deliverWebhook("https://hooks.example.com/ok", payload, secret, 0, options);
check("a delivery to a receiver answering 200 succeeds", ok.success && ok.status === 200);
const got = received[0];
check(
  "the receiver gets the event body and the signature",
  !!got &&
    JSON.parse(got.body).event === "test.ping" &&
    /^sha256=[0-9a-f]{64}$/.test(got.headers["x-webhook-signature"] || "")
);

// 2. A custom webhook answering 307 to the metadata address is not followed there.
metadataHits = 0;
const moved = await deliverWebhook("https://hooks.example.com/moved", payload, secret, 0, options);
check("a custom delivery does not follow a redirect to metadata", metadataHits === 0, `hits ${metadataHits}`);
check(
  "a redirected custom delivery is recorded as failed",
  moved.success === false && moved.status !== 200,
  JSON.stringify(moved)
);

// 3. The same for the Slack and Discord bodies, which the delivery queue posts through the same
// transport (postWebhook), and a refused redirect is not retried.
for (const [kind, body] of [
  ["slack", buildSlackPayload("test.ping", { message: "made-up ping" })],
  ["discord", buildDiscordPayload("test.ping", { message: "made-up ping" })],
] as const) {
  metadataHits = 0;
  const result = await postWebhook(
    "https://hooks.example.com/moved",
    JSON.stringify(body),
    {},
    options
  );
  check(
    `a ${kind} delivery does not follow a redirect to metadata`,
    metadataHits === 0 && result.success === false && result.retryable === false,
    JSON.stringify({ hits: metadataHits, ...result })
  );
}

// 4. A metadata address named directly is refused before any request.
metadataHits = 0;
const direct = await deliverWebhook("http://169.254.169.254/latest", payload, secret, 0, options);
check(
  "a delivery to the metadata address itself is refused",
  metadataHits === 0 && direct.success === false && direct.status === 0,
  JSON.stringify(direct)
);

await agent.close();
process.exit(failed ? 1 : 0);
