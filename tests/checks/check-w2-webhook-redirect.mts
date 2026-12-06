// Webhook deliveries must not follow a redirect. The webhook URL guard checks only the first
// address, so a receiver answering 307 could otherwise send the POST on to a cloud metadata
// address, which the guard says is never a valid webhook target.
// Every request goes to an undici MockAgent with network connections switched off: nothing
// leaves the process.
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

const { deliverWebhook, dispatchEvent } = await import("../../src/lib/webhookDispatcher");
const { createWebhook, deleteWebhook } = await import("../../src/lib/db/webhooks");

const payload = {
  event: "test.ping" as const,
  timestamp: new Date().toISOString(),
  data: { message: "made-up ping" },
};
const secret = "whsec_" + "made-up-value";

// 1. A normal delivery still arrives, signed, with its body.
const ok = await deliverWebhook("https://hooks.example.com/ok", payload, secret, 0);
check("a delivery to a receiver answering 200 succeeds", ok.success && ok.status === 200);
const got = received[0];
check(
  "the receiver gets the event body and the signature",
  !!got &&
    JSON.parse(got.body).event === "test.ping" &&
    /^sha256=[0-9a-f]{64}$/.test(got.headers["x-webhook-signature"] || "")
);

// 2. A custom webhook answering 307 is not followed to the metadata address.
metadataHits = 0;
const moved = await deliverWebhook("https://hooks.example.com/moved", payload, secret, 0);
check("a custom delivery does not follow a redirect", metadataHits === 0, `hits ${metadataHits}`);
check(
  "a redirected custom delivery is recorded as failed with its status",
  moved.success === false && moved.status === 307,
  JSON.stringify(moved)
);

// 3. The same for the Slack and Discord kinds, which use their own delivery path.
for (const kind of ["slack", "discord"] as const) {
  metadataHits = 0;
  const wh = createWebhook({ url: "https://hooks.example.com/moved", kind, events: ["*"] });
  await dispatchEvent("test.ping", { message: "made-up ping" });
  deleteWebhook(wh.id);
  check(
    `a ${kind} delivery does not follow a redirect`,
    metadataHits === 0,
    `hits ${metadataHits}`
  );
}

await agent.close();
process.exit(failed ? 1 : 0);
