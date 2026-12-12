// Proxy choice, the stream stall watchdog, the TLS client's log line and direct path, the stream
// readiness wait on a long first line, a textual tool call on the Responses passthrough, and a
// long line on the SSE stream.
// Fake data only; every address is on this machine and every listener takes a free port from
// the system.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-utils2.mts
import net from "node:net";

const realLog = console.log;
const logLines: string[] = [];
for (const level of ["log", "info", "debug", "warn", "error"] as const) {
  console[level] = (...args: unknown[]) => {
    logLines.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };
}

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const name of [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
]) {
  delete process.env[name];
}
delete process.env.NO_PROXY;
delete process.env.no_proxy;

const { resolveProxyForRequest, runWithProxyContext } =
  await import("../../open-sse/utils/proxyFetch.ts");
const { createStreamController, pipeWithDisconnect } =
  await import("../../open-sse/utils/streamHandler.ts");

// ── A pinned proxy is skipped only for local addresses, not for names that start like one ──
const proxyServer = net.createServer((socket) => socket.destroy());
await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
const proxyPort = (proxyServer.address() as net.AddressInfo).port;
const pinned = { type: "http", host: "127.0.0.1", port: proxyPort };

const sources = await runWithProxyContext(pinned, async () => {
  const out: Record<string, string> = {};
  for (const url of [
    "https://api.example.com/v1/chat/completions",
    "https://10.example.com/v1/chat/completions",
    "https://127.example.com/v1",
    "https://192.168.example.com/v1",
    "https://169.254.example.com/v1",
    "https://172.16.example.com/v1",
    "https://100.64.example.com/v1",
    "http://10.1.2.3:8080/v1",
    "http://127.0.0.1:9/v1",
    "http://192.168.1.5/v1",
    "http://169.254.169.254/latest",
    "http://172.20.0.4/v1",
    "http://100.100.1.1/v1",
    "http://localhost:11434/v1",
    "http://[::1]:8080/v1",
    "http://[fd00::1]/v1",
    "https://shop.internal/v1",
    "https://alpha.local/v1",
  ]) {
    out[url] = resolveProxyForRequest(url).source;
  }
  return out;
});
proxyServer.close();

check(
  "a public name goes through the pinned proxy",
  sources["https://api.example.com/v1/chat/completions"] === "context",
  sources["https://api.example.com/v1/chat/completions"]
);
for (const url of [
  "https://10.example.com/v1/chat/completions",
  "https://127.example.com/v1",
  "https://192.168.example.com/v1",
  "https://169.254.example.com/v1",
  "https://172.16.example.com/v1",
  "https://100.64.example.com/v1",
]) {
  check(
    `a name that starts like a private address keeps the pinned proxy: ${url}`,
    sources[url] === "context",
    sources[url]
  );
}
for (const url of [
  "http://10.1.2.3:8080/v1",
  "http://127.0.0.1:9/v1",
  "http://192.168.1.5/v1",
  "http://169.254.169.254/latest",
  "http://172.20.0.4/v1",
  "http://100.100.1.1/v1",
  "http://localhost:11434/v1",
  "http://[::1]:8080/v1",
  "http://[fd00::1]/v1",
  "https://shop.internal/v1",
  "https://alpha.local/v1",
]) {
  check(`a local address still goes direct: ${url}`, sources[url] === "direct", sources[url]);
}

// ── The stall watchdog ends with the stream: a client abort clears it ──
function upstreamUntilAbort(signal: AbortSignal, firstChunk?: string) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (firstChunk) controller.enqueue(new TextEncoder().encode(firstChunk));
        signal.addEventListener("abort", () => {
          controller.error(
            Object.assign(new Error("This operation was aborted"), { name: "AbortError" })
          );
        });
      },
    })
  );
}

async function readToEnd(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    text += `[read error ${(error as Error)?.message}]`;
  }
  return text;
}

{
  logLines.length = 0;
  const client = new AbortController();
  const errors: string[] = [];
  const controller = createStreamController({
    clientAbortSignal: client.signal,
    clientResponseFormat: "openai",
    onError: (event) => {
      errors.push(event.message);
    },
  });
  const out = pipeWithDisconnect(
    upstreamUntilAbort(controller.signal, 'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'),
    new TransformStream<Uint8Array, Uint8Array>(),
    controller,
    { stallTimeoutMs: 400 }
  );
  setTimeout(() => client.abort("client_closed"), 60);
  await readToEnd(out);
  await sleep(700);
  const late = logLines.filter((line) => line.includes("post-abort"));
  check(
    "after a client abort the stall timer does not fire later",
    late.length === 0,
    late.join(" / ") || "no late line"
  );
  check("a client abort is no provider error", errors.length === 0, errors.join(" / "));
}

{
  // The watchdog still ends a stream whose upstream goes silent.
  logLines.length = 0;
  const errors: string[] = [];
  const controller = createStreamController({
    clientResponseFormat: "openai",
    onError: (event) => {
      errors.push(event.message);
    },
  });
  const started = Date.now();
  const out = pipeWithDisconnect(
    upstreamUntilAbort(controller.signal, 'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'),
    new TransformStream<Uint8Array, Uint8Array>(),
    controller,
    { stallTimeoutMs: 300 }
  );
  const text = await readToEnd(out);
  const took = Date.now() - started;
  check(
    "a silent upstream still ends on the stall timeout",
    errors.join() === "stream stall timeout",
    errors.join(" / ")
  );
  check(
    "the client gets the stall as an error chunk and [DONE]",
    text.includes('"finish_reason":"error"') && text.includes("data: [DONE]"),
    text.slice(-160)
  );
  check("it ends near the stall budget", took >= 250 && took < 2000, `${took} ms`);
}

{
  // A normal stream ends clean and leaves no stall line behind.
  logLines.length = 0;
  const errors: string[] = [];
  const controller = createStreamController({
    clientResponseFormat: "openai",
    onError: (event) => {
      errors.push(event.message);
    },
  });
  const body = new Response(
    'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  );
  const text = await readToEnd(
    pipeWithDisconnect(body, new TransformStream<Uint8Array, Uint8Array>(), controller, {
      stallTimeoutMs: 300,
    })
  );
  await sleep(450);
  check(
    "a finished stream passes unchanged",
    text.endsWith("data: [DONE]\n\n") && text.includes("Hello"),
    text.slice(-60)
  );
  check(
    "a finished stream has no error and no stall",
    errors.length === 0 && !logLines.some((l) => l.includes("stall")),
    errors.join(" / ")
  );
}

// ── The TLS client names its environment proxy without the password ──
{
  const secret = "pw-" + "made-up-value";
  process.env.HTTPS_PROXY = "http://" + "alice:" + secret + "@127.0.0.1:9";
  const tlsClient = (await import("../../open-sse/utils/tlsClient.ts")).default;
  logLines.length = 0;
  let sessionMade = false;
  try {
    // The default session: the environment proxy, the default scope (both private helpers).
    const proxy = tlsClient["resolveProxy"](undefined);
    sessionMade = !!(await tlsClient["getSession"](proxy, tlsClient["getDefaultSessionKey"]()));
  } catch (error) {
    logLines.push(`getSession threw ${(error as Error)?.message}`);
  }
  const proxyLines = logLines.filter((line) => line.includes("Using proxy"));
  check("the TLS client session was made", sessionMade, logLines.join(" / ").slice(0, 200));
  check(
    "the proxy line names the proxy",
    proxyLines.some((l) => l.includes("127.0.0.1:9")),
    proxyLines.join(" / ")
  );
  check(
    "the proxy line holds no user name or password",
    proxyLines.length > 0 && !proxyLines.some((l) => l.includes(secret) || l.includes("alice")),
    proxyLines.join(" / ").replaceAll(secret, "<password>")
  );
  await tlsClient.exit();
  delete process.env.HTTPS_PROXY;
}

// ── The readiness wait: a long first line costs time in its length, not in its square ──
{
  const { ensureStreamReadiness } = await import("../../open-sse/utils/streamReadiness.ts");
  const enc = new TextEncoder();
  const readinessOf = async (parts: string[]) => {
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < parts.length) controller.enqueue(enc.encode(parts[i++]));
        else controller.close();
      },
    });
    const result = await ensureStreamReadiness(new Response(body), { timeoutMs: 30_000 });
    const text = result.ok ? await result.response.text() : "";
    return { ok: result.ok, code: result.ok ? "" : result.code, text };
  };

  const parts = ['data: {"choices":[{"delta":{"content":"'];
  for (let n = 0; n < 4 * 1024 * 1024; n += 1024) parts.push("a".repeat(1024));
  parts.push('"}}]}\n\n');
  const started = Date.now();
  const long = await readinessOf(parts);
  const took = Date.now() - started;
  check(
    "a 4 MB first line in 1 KB pieces is ready and passed whole",
    long.ok && long.text === parts.join(""),
    `ok=${long.ok} ${long.code}`
  );
  check("the 4 MB first line is ready in under 2 s", took < 2000, `${took} ms`);

  const shapes: Array<[string, string[], string]> = [
    [
      "a data line split before its CRLF end",
      ['data: {"choices":[{"delta":{"content":"Hi"}}]}\r', "\n\r\n"],
      "",
    ],
    [
      "a ping, then content",
      [
        'event: ping\ndata: {"type":"ping"}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"x"}}\n\n',
      ],
      "",
    ],
    ["pings only, then the end", ['event: ping\ndata: {"type":"ping"}\n\n'], "STREAM_EARLY_EOF"],
    ["a last line without a line end", ['data: {"choices":[{"delta":{"content":"Hi"}}]}'], ""],
    ["an error-only frame", ['data: {"error":{"message":"x"}}\n\n'], "STREAM_EARLY_EOF"],
    [
      "a comment and a data line cut anywhere",
      [": keep", "alive\n\n", "da", 'ta: {"choices"', ':[{"delta":{"content":"y"}}]}\n\n'],
      "",
    ],
    [
      "a field name cut from its value",
      [
        "event: content_block_delta",
        '\ndata: {"type":"content_block_delta","delta":{"text":"z"}}',
        "\n\n",
      ],
      "",
    ],
  ];
  for (const [name, pieces, code] of shapes) {
    const got = await readinessOf(pieces);
    const ok = code ? !got.ok && got.code === code : got.ok && got.text === pieces.join("");
    check(`readiness unchanged: ${name}`, ok, `ok=${got.ok} ${got.code}`);
  }
}

// ── TLS fingerprint on and an environment proxy set: a request sent direct stays direct ──
{
  const http = await import("node:http");
  const seen = { target: 0, proxy: 0 };
  const target = http.createServer((_req, res) => {
    seen.target++;
    res.end("target");
  });
  const fakeProxy = net.createServer((socket) => {
    seen.proxy++;
    socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 5\r\n\r\nproxy");
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => fakeProxy.listen(0, "127.0.0.1", r));
  const targetPort = (target.address() as net.AddressInfo).port;
  const fakeProxyPort = (fakeProxy.address() as net.AddressInfo).port;
  const { proxyFetch } = await import("../../open-sse/utils/proxyFetch.ts");
  const tlsClient = (await import("../../open-sse/utils/tlsClient.ts")).default;

  process.env.ENABLE_TLS_FINGERPRINT = "true";
  process.env.HTTP_PROXY = `http://127.0.0.1:${fakeProxyPort}`;
  process.env.HTTPS_PROXY = `http://127.0.0.1:${fakeProxyPort}`;
  const url = `http://127.0.0.1:${targetPort}/v1/models`;
  check("a local target resolves to direct", resolveProxyForRequest(url).source === "direct");
  let answer = "";
  try {
    const res = await proxyFetch(url, { signal: AbortSignal.timeout(10_000) });
    answer = `${res.status} ${await res.text()}`;
  } catch (error) {
    answer = `threw ${(error as Error)?.message}`;
  }
  check(
    "with the TLS fingerprint on, a direct request reaches its target, not the proxy",
    answer === "200 target" && seen.target === 1 && seen.proxy === 0,
    `${answer} target=${seen.target} proxy=${seen.proxy}`
  );

  // No environment proxy: the TLS client still carries direct requests as before.
  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  await tlsClient.exit();
  const { runWithTlsTracking } = await import("../../open-sse/utils/proxyFetch.ts");
  const tracked = await runWithTlsTracking(async () => {
    const res = await proxyFetch(url, { signal: AbortSignal.timeout(10_000) });
    return `${res.status} ${await res.text()}`;
  });
  check(
    "without an environment proxy the TLS client still carries the direct request",
    tracked.result === "200 target" && tracked.tlsFingerprintUsed === true,
    `${tracked.result} tls=${tracked.tlsFingerprintUsed}`
  );
  await tlsClient.exit();
  delete process.env.ENABLE_TLS_FINGERPRINT;
  target.close();
  fakeProxy.close();
}

// ── A textual tool call on the Responses passthrough: the log counts every event the client got ──
{
  const { createPassthroughStreamWithLogger } = await import("../../open-sse/utils/stream.ts");
  const tools = [{ type: "function", name: "get_weather", parameters: { type: "object" } }];
  const body = { model: "alpha-model", stream: true, tools, input: "Weather in Paris?" };
  const events = [
    { type: "response.created", response: { id: "resp_alpha", status: "in_progress", output: [] } },
    {
      type: "response.output_text.delta",
      item_id: "msg_1",
      output_index: 0,
      delta: '[Tool call: get_weather]\nArguments: {"city":"Paris"}',
    },
    { type: "response.completed", response: { id: "resp_alpha", status: "completed", output: [] } },
  ];
  const upstreamText = events
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
  let completed: Record<string, unknown> | null = null;
  const out = await new Response(
    new Response(upstreamText).body!.pipeThrough(
      createPassthroughStreamWithLogger(
        "alpha",
        null,
        null,
        "alpha-model",
        null,
        body,
        (payload: unknown) => {
          completed = payload as Record<string, unknown>;
        },
        null,
        null,
        "openai-responses"
      ) as never
    )
  ).text();
  const clientEvents = out
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)) as { type?: string });
  const callEvents = clientEvents.filter((e) => e.type === "response.function_call_arguments.done");
  check(
    "the client gets the textual tool call as a function call",
    callEvents.length === 1,
    clientEvents.map((e) => e.type).join(",")
  );
  const clientPayload = (completed as { clientPayload?: { _eventCount?: number } } | null)
    ?.clientPayload;
  check(
    "the client log counts every event the client got",
    clientPayload?._eventCount === clientEvents.length,
    `logged ${clientPayload?._eventCount} sent ${clientEvents.length}`
  );
}

// ── The SSE stream: a long line costs time in its length, not in its square ──
{
  const { createPassthroughStreamWithLogger } = await import("../../open-sse/utils/stream.ts");
  const enc = new TextEncoder();
  const content = "b".repeat(4 * 1024 * 1024);
  const chunkOf = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-alpha",
      object: "chat.completion.chunk",
      model: "alpha-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}`;
  const line = chunkOf({ content }, null);
  const pieces: string[] = [];
  for (let n = 0; n < line.length; n += 1024) pieces.push(line.slice(n, n + 1024));
  pieces.push("\n\n", `${chunkOf({}, "stop")}\n\n`, "data: [DONE]\n\n");
  let i = 0;
  const upstream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < pieces.length) controller.enqueue(enc.encode(pieces[i++]));
      else controller.close();
    },
  });
  const body = { model: "alpha-model", stream: true, messages: [{ role: "user", content: "Hi" }] };
  const started = Date.now();
  const out = await new Response(
    upstream.pipeThrough(
      createPassthroughStreamWithLogger("alpha", null, null, "alpha-model", null, body) as never
    )
  ).text();
  const took = Date.now() - started;
  const contents = out
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> })
    .map((c) => c.choices?.[0]?.delta?.content)
    .filter((c) => typeof c === "string");
  check(
    "a 4 MB SSE line in 1 KB pieces reaches the client whole, once",
    contents.length === 1 && contents[0] === content && out.trimEnd().endsWith("data: [DONE]"),
    `${contents.length} content chunks, ${out.length} chars`
  );
  check("the 4 MB SSE line passes in under 2 s", took < 2000, `${took} ms`);
}

realLog(failed === 0 ? "all checks passed" : `${failed} checks failed`);
process.exit(failed === 0 ? 0 : 1);
