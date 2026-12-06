// The fast web-chat path (httpBackedChat) refuses an answer above 10 MB. It looked only at the
// content-length header, so an answer sent in chunks without that header was read whole into
// memory, at any size. The body is now read with the same 10 MB limit. In-process: the TLS
// client is a stub, nothing leaves the machine.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-backed-chat-size.mts
process.on("warning", () => {});

const { default: tlsClient } = await import("../../open-sse/utils/tlsClient.ts");
const { httpBackedChat } = await import("../../open-sse/services/browserBackedChat.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const MB = 1024 * 1024;
let pulled = 0;
let answer: () => Response = () => new Response("");
Object.defineProperty(tlsClient, "available", { get: () => true, configurable: true });
(tlsClient as { fetch: unknown }).fetch = async () => answer();

function chunked(totalMb: number): Response {
  pulled = 0;
  const chunk = new Uint8Array(MB).fill(0x61);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= totalMb) return controller.close();
      pulled++;
      controller.enqueue(chunk);
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const request = {
  poolKey: "duckduckgo-web",
  chatUrl: "https://duckduckgo.com/duckchat/v1/chat",
  chatPageUrl: "https://duckduckgo.com/",
  chatUrlMatchDomain: "duckduckgo.com",
  userMessage: "hello",
  inputSelector: "textarea",
};

answer = () => chunked(20);
const big = await httpBackedChat(request);
check(
  "a chunked answer above 10 MB is refused",
  big.status === 502 && big.body.toString().includes("Response too large"),
  `status ${big.status}, ${big.body.length} bytes`
);
check("reading stops near the limit", pulled <= 12, `${pulled} of 20 MB pulled`);

const text = 'data: {"message":"héllo"}\n\ndata: [DONE]\n\n';
answer = () =>
  new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
const small = await httpBackedChat(request);
check(
  "a small answer comes back byte for byte",
  small.status === 200 && small.body.equals(Buffer.from(text)),
  `status ${small.status}, ${small.body.length} bytes`
);

answer = () => new Response("{}", { status: 200, headers: { "content-length": String(11 * MB) } });
const declared = await httpBackedChat(request);
check(
  "a declared length above 10 MB is still refused",
  declared.status === 502,
  `${declared.status}`
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
