// ChatGPT Web images: the ChatGPT session cookie and access token go only to chatgpt.com.
// The image download address comes from ChatGPT's answer (download_url); before, the cookie and
// the bearer token were sent to whatever host it named. A chatgpt.com download address still
// gets them, and the image still comes back as a cached image link.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-cgpt-image-cookie.mts
const { ChatGptWebExecutor, __resetChatGptWebCachesForTesting } =
  await import("../../open-sse/executors/chatgpt-web.ts");
const { __setTlsFetchOverrideForTesting } =
  await import("../../open-sse/services/chatgptTlsClient.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const COOKIE = "made-up-" + "session-cookie";
const ACCESS = "made-up-" + "access-value";
const PNG_DATA_URL =
  "data:image/png;base64," +
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString("base64");

async function run(downloadUrl: string) {
  __resetChatGptWebCachesForTesting();
  const seen = new Map<string, Record<string, string>>();
  __setTlsFetchOverrideForTesting(async (url: string, options) => {
    seen.set(url, { ...(options?.headers || {}) });
    const reply = (status: number, text: string) => ({
      status,
      headers: new Headers(),
      text,
      body: null,
    });
    if (url.endsWith("/api/auth/session")) {
      return reply(
        200,
        JSON.stringify({
          accessToken: ACCESS,
          expires: new Date(Date.now() + 3_600_000).toISOString(),
          user: { id: "user-example" },
        })
      );
    }
    if (url.endsWith("/backend-api/f/conversation")) {
      const event = {
        message: {
          id: "m1",
          author: { role: "assistant" },
          content: {
            content_type: "multimodal_text",
            parts: [
              { content_type: "image_asset_pointer", asset_pointer: "file-service://file-abc" },
            ],
          },
          status: "finished_successfully",
        },
        conversation_id: "conv-example",
      };
      return reply(200, `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
    }
    if (url.endsWith("/backend-api/files/file-abc/download")) {
      return reply(200, JSON.stringify({ download_url: downloadUrl }));
    }
    if (url === downloadUrl) return reply(200, PNG_DATA_URL);
    if (url === "https://chatgpt.com/") return reply(200, "<html></html>");
    return reply(200, "{}");
  });
  const executor = new ChatGptWebExecutor();
  const { response } = await executor.execute({
    model: "gpt-5.5",
    body: { messages: [{ role: "user", content: "draw a cat" }] },
    stream: false,
    credentials: { apiKey: COOKIE },
    signal: new AbortController().signal,
    log: null,
    clientHeaders: {},
  } as never);
  const json = await response.json();
  __setTlsFetchOverrideForTesting(null);
  return { seen, content: String(json?.choices?.[0]?.message?.content ?? "") };
}

const hasCredential = (headers: Record<string, string> | undefined) =>
  !!headers &&
  Object.entries(headers).some(
    ([k, v]) =>
      (k.toLowerCase() === "cookie" && v.includes(COOKIE)) ||
      (k.toLowerCase() === "authorization" && v.includes(ACCESS)) ||
      k.toLowerCase() === "chatgpt-account-id"
  );

{
  const foreign = "https://images.example.net/x.png?sig=example";
  const { seen, content } = await run(foreign);
  check("another host: the download was requested", seen.has(foreign));
  check(
    "another host: no ChatGPT cookie, token or account id sent",
    !hasCredential(seen.get(foreign)),
    JSON.stringify(Object.keys(seen.get(foreign) || {}))
  );
  check("another host: the image still comes back", content.includes("/v1/chatgpt-web/image/"));
}

{
  const estuary = "https://chatgpt.com/backend-api/estuary/content?id=file-abc&sig=example";
  const { seen, content } = await run(estuary);
  const headers = seen.get(estuary) || {};
  check("chatgpt.com: the cookie is sent as before", (headers.Cookie || "").includes(COOKIE));
  check("chatgpt.com: the token is sent as before", headers.Authorization === `Bearer ${ACCESS}`);
  check("chatgpt.com: the image comes back", content.includes("/v1/chatgpt-web/image/"));
}

{
  const lookalike = "https://chatgpt.com.example.net/x.png";
  const { seen } = await run(lookalike);
  check("look-alike host: no credentials sent", !hasCredential(seen.get(lookalike)));
}

console.log(failed === 0 ? "cgpt image cookie: all passed" : `cgpt image cookie: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
