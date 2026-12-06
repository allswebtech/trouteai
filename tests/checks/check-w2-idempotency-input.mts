// Idempotency replay: the stored answer is replayed only for the same request. The key digest
// read only body.messages, so two Responses requests (body.input) or two Gemini requests
// (body.contents) with one Idempotency-Key and model but different text shared one key, and the
// second got the first one's answer. A chat request keeps its key, and a true retry still replays.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-idempotency-input.mts
process.on("warning", () => {});

const { checkIdempotencyCache, composeIdempotencyKey } =
  await import("../../open-sse/handlers/chatCore/idempotency.ts");
const { saveIdempotency, clearIdempotency } = await import("../../src/lib/idempotencyLayer.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const lookup = (rawKey: string, body: unknown) =>
  checkIdempotencyCache({
    clientRawRequest: { headers: { "idempotency-key": rawKey } },
    provider: "fake-provider",
    model: "fake-model",
    body,
    effectiveServiceTier: null,
    startTime: Date.now(),
    log: null,
  });

for (const [shape, first, second] of [
  ["Responses input", { input: "first question" }, { input: "second question" }],
  [
    "Gemini contents",
    { contents: [{ role: "user", parts: [{ text: "first" }] }] },
    { contents: [{ role: "user", parts: [{ text: "second" }] }] },
  ],
] as Array<[string, unknown, unknown]>) {
  clearIdempotency();
  const rawKey = `fake-key-${shape.replace(/\s+/g, "-")}`;
  const firstLookup = await lookup(rawKey, first);
  saveIdempotency(firstLookup.idempotencyKey, { id: "answer-to-first" }, 200);

  const other = await lookup(rawKey, second);
  check(`${shape}: a different request is not answered from the first one`, other.hit === null);

  const retry = await lookup(rawKey, first);
  const replayed = retry.hit ? JSON.parse(await retry.hit.response.text()) : null;
  check(`${shape}: the same request still replays`, replayed?.id === "answer-to-first");
}

{
  const messages = [{ role: "user", content: "hi" }];
  const key = (await lookup("fake-key-chat", { messages, input: "ignored" })).idempotencyKey;
  check(
    "a chat request keeps the key built from its messages",
    key ===
      composeIdempotencyKey({
        rawKey: "fake-key-chat",
        provider: "fake-provider",
        model: "fake-model",
        messages,
      })
  );
}

clearIdempotency();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
