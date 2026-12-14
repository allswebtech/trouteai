// A combo target's dispatch watches the target's abort signal, so that a target the combo's own
// time limit gives up on marks its account as stalled and the next target of the same request
// prefers another account (src/sse/handlers/chat/comboStalledConnections.ts). That watch is an
// abort listener on an AbortSignal.any() composite, and Node keeps such a signal, with what its
// listeners reach, while a listener is on it and a source of it is alive. After a dispatch that
// answered, the watch was never taken off. Now it ends once the combo's timer has decided on the
// target (the answer came, or its first output did), and a silent target still marks its account.
// Through the real request path (/v1/messages), only Kiro's fetch is a stand-in. Fake data only;
// no network.
//   sh tests/checks/run.sh check-combo-stall-watch-release.mts
import { getEventListeners } from "node:events";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

// Every composite the request path makes, so the check can look at what is left on them.
const composites: WeakRef<AbortSignal>[] = [];
const realAny = AbortSignal.any.bind(AbortSignal);
AbortSignal.any = ((signals: AbortSignal[]) => {
  const signal = realAny(signals);
  composites.push(new WeakRef(signal));
  return signal;
}) as typeof AbortSignal.any;

for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const print = (line: string) => process.stdout.write(line + "\n");
const { POST: messagesPost } = await import("../../src/app/api/v1/messages/route.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const CLIENT_KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  print(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const enc = new TextEncoder();
function frame(eventType: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of [
    [":event-type", eventType],
    [":message-type", "event"],
    [":content-type", "application/json"],
  ]) {
    const n = enc.encode(name);
    const v = enc.encode(value);
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const body = enc.encode(JSON.stringify(payload));
  const total = 12 + headerBytes.length + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, crc32(out.slice(0, 8)));
  out.set(headerBytes, 12);
  out.set(body, 12 + headerBytes.length);
  view.setUint32(total - 4, crc32(out.slice(0, total - 4)));
  return out;
}
const EVENTSTREAM = { "content-type": "application/vnd.amazon.eventstream" };

// The fake Kiro: answers at once, except the first call of a conversation named "stall", which
// opens its stream and sends nothing until it is cut off.
const calls: Array<{ account: string; tag: string }> = [];
const NAMES = ["alpha", "bravo"];
globalThis.fetch = (async (
  input: unknown,
  init: { headers?: any; body?: string; signal?: AbortSignal } = {}
) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!/generateAssistantResponse/.test(url)) return new Response("{}", { status: 404 });
  const auth = new Headers(init.headers || {}).get("authorization") || "";
  const account = NAMES.find((n) => auth.includes(`token-${n}`)) ?? "?";
  let tag = "";
  try {
    const body = JSON.parse(String(init.body || "{}"));
    tag = String(body?.conversationState?.currentMessage?.userInputMessage?.content ?? "");
  } catch {}
  tag = tag.match(/([a-z]+\d*) please/)?.[1] ?? "";
  const first = !calls.some((c) => c.tag === tag);
  calls.push({ account, tag });
  if (tag === "stall" && first) {
    const signal = init.signal;
    return new Response(
      new ReadableStream({
        start(c) {
          signal?.addEventListener(
            "abort",
            () => c.error(new DOMException("aborted", "AbortError")),
            { once: true }
          );
        },
      }),
      { status: 200, headers: EVENTSTREAM }
    );
  }
  const frames = [
    frame("assistantResponseEvent", { content: "ok, booked" }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  ];
  return new Response(
    new ReadableStream({
      start(c) {
        for (const f of frames) c.enqueue(f);
        c.close();
      },
    }),
    { status: 200, headers: EVENTSTREAM }
  );
}) as never;

for (const [i, name] of NAMES.entries()) {
  await createProviderConnection({
    provider: "kiro",
    authType: "oauth",
    name,
    priority: i + 1,
    accessToken: `fake-token-${name}`,
    refreshToken: `fake-refresh-${name}`,
    isActive: true,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    providerSpecificData: {
      profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST",
      authMethod: "builder-id",
    },
  } as never);
}
await createCombo({
  name: "two-steps",
  strategy: "priority",
  models: [
    { kind: "model", model: "kiro/claude-sonnet-5", providerId: "kiro" },
    { kind: "model", model: "kiro/claude-opus-5.5", providerId: "kiro" },
  ],
  config: { maxRetries: 0, targetTimeoutMs: 1500, comboTargetTimeoutMs: 1500, timeoutMs: 1500 },
} as never);

async function send(tag: string, stream: boolean) {
  const request = new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      authorization: `Bearer ${CLIENT_KEY}`,
    },
    body: JSON.stringify({
      model: "two-steps",
      max_tokens: 64,
      stream,
      messages: [{ role: "user", content: `${tag} please` }],
    }),
  });
  const response = await messagesPost(request, {});
  const text = await response.text();
  await new Promise((r) => setTimeout(r, 100));
  return { status: response.status, text };
}

/** Stall-watch listeners (`record` in comboStalledConnections.ts) still on a live composite. */
function watchesLeft(from: number): number {
  let n = 0;
  for (const ref of composites.slice(from)) {
    const signal = ref.deref();
    if (signal) n += getEventListeners(signal, "abort").filter((f) => f.name === "record").length;
  }
  return n;
}

// 1. A non-streamed combo answer: no stall watch is left.
{
  const from = composites.length;
  const r = await send("plain", false);
  check(
    "1. a non-streamed combo call is answered",
    r.status === 200 && /booked/.test(r.text),
    `${r.status} ${r.text.slice(0, 80)}`
  );
  check(
    "1. the target gets a composite signal",
    composites.length > from,
    `${composites.length - from}`
  );
  check(
    "1. no stall watch is left on a target signal",
    watchesLeft(from) === 0,
    `${watchesLeft(from)} left`
  );
}

// 2. A streamed combo answer: none left once it has streamed.
{
  const from = composites.length;
  const r = await send("streamed", true);
  check(
    "2. a streamed combo call streams its answer",
    r.status === 200 && /booked/.test(r.text),
    `${r.status} ${r.text.length} chars`
  );
  check(
    "2. no stall watch is left on a target signal",
    watchesLeft(from) === 0,
    `${watchesLeft(from)} left`
  );
}

// 3. The watch still does its work: a stream that opens and stays silent past the combo's limit
// marks its account, and the next step goes to the other account.
{
  const r = await send("stall", true);
  const accounts = calls.filter((c) => c.tag === "stall").map((c) => c.account);
  check(
    "3. the silent target is given up and the next step answers",
    r.status === 200 && /booked/.test(r.text),
    `${r.status} ${r.text.length} chars`
  );
  check(
    "3. the next step goes to another account than the silent one",
    accounts.length >= 2 && accounts[1] !== accounts[0],
    accounts.join(" > ")
  );
}

// 4. The memory itself: after many answered combo calls, their target signals are collected.
{
  const from = composites.length;
  for (let i = 0; i < 20; i++) await send(`many${i}`, i % 2 === 0);
  for (let i = 0; i < 8; i++) {
    gc();
    await new Promise((r) => setTimeout(r, 25));
  }
  const alive = composites.slice(from).filter((ref) => ref.deref()).length;
  const kept = watchesLeft(from);
  print(
    `OBS   after 20 calls and a gc: ${alive} of ${composites.length - from} composites alive, ${kept} with a stall watch (node ${process.version})`
  );
  check("4. no target signal of a finished call keeps a stall watch", kept === 0, `${kept} kept`);
}

process.exit(failed > 0 ? 1 : 0);
