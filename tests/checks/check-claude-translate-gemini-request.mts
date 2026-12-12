// Claude -> Gemini (open-sse/translator/request/claude-to-gemini.ts) and OpenAI -> Gemini
// (openai-to-gemini.ts) request details:
// - Claude stop_sequences (or stop) reach Gemini as generationConfig.stopSequences;
// - a tool_use id reused in a later turn names each functionResponse after its own tool, also
//   when the earlier turn's result was compacted away;
// - an image a tool returned (base64 or an HTTPS URL) is sent as an image part, not as base64 text;
// - a Claude image with an HTTPS URL source is sent as fileData with a concrete media type;
// - every call of a parallel tool turn keeps its own thought signature.
// No network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-gemini-request.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { claudeToGeminiRequest } =
  await import("../../open-sse/translator/request/claude-to-gemini.ts");
const { openaiToGeminiRequest, openaiToCloudCodeGeminiRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const { inferMediaMimeTypeFromUrl } =
  await import("../../open-sse/translator/helpers/mediaMime.ts");
const { storeGeminiThoughtSignature, clearGeminiThoughtSignatureMemoryForTests } =
  await import("../../open-sse/services/geminiThoughtSignatureStore.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);
const gemini = (body: Record<string, unknown>) =>
  claudeToGeminiRequest("gemini-2.5-pro", { max_tokens: 100, ...body }, false, null) as any;
const user = (content: unknown) => ({ role: "user", content });
const hi = [user("hi")];

// ── stop sequences ────────────────────────────────────────────────────────────
check(
  "stop_sequences array reaches stopSequences",
  json(gemini({ messages: hi, stop_sequences: ["END", "###"] }).generationConfig.stopSequences) ===
    json(["END", "###"])
);
check(
  "a bare stop string becomes a one-entry list",
  json(gemini({ messages: hi, stop: "STOP" }).generationConfig.stopSequences) === json(["STOP"])
);
check(
  "stop_sequences wins over stop",
  json(
    gemini({ messages: hi, stop_sequences: ["A"], stop: "B" }).generationConfig.stopSequences
  ) === json(["A"])
);
check(
  "empty strings and non-strings are dropped",
  json(
    gemini({ messages: hi, stop_sequences: ["", null, 3, { a: 1 }, "ok"] }).generationConfig
      .stopSequences
  ) === json(["ok"])
);
for (const [label, value] of [
  ["absent", undefined],
  ["null", null],
  ["empty list", []],
  ["only blanks", ["", ""]],
] as const) {
  const config = gemini({ messages: hi, stop_sequences: value }).generationConfig;
  check(`no stopSequences key when stop_sequences is ${label}`, !("stopSequences" in config));
}

// ── reused tool_use ids ───────────────────────────────────────────────────────
// A tool call goes to Gemini as a native functionCall (and its result as a functionResponse)
// only when a thought signature is known for it; history without one is sent as context text.
// Every call id below has a stored signature, so the pairing is seen on the native parts.
clearGeminiThoughtSignatureMemoryForTests();
for (const id of ["toolu_1", "call_0", "dup", "later", "x", "a", "b", "img"]) {
  storeGeminiThoughtSignature(id, `SIG_${id}`);
}
const toolUse = (id: string, name: string) => ({ type: "tool_use", id, name, input: {} });
const toolResult = (id: string, content: unknown = "ok") => ({
  type: "tool_result",
  tool_use_id: id,
  content,
});
const responses = (req: any) =>
  req.contents.flatMap((c: any) =>
    c.parts.filter((p: any) => p.functionResponse).map((p: any) => p.functionResponse)
  );
{
  const req = gemini({
    messages: [
      user("go"),
      { role: "assistant", content: [toolUse("toolu_1", "Read")] },
      user([toolResult("toolu_1", "file text")]),
      { role: "assistant", content: [toolUse("toolu_1", "Bash")] },
      user([toolResult("toolu_1", "shell out")]),
    ],
  });
  const names = responses(req).map((r: any) => r.name);
  check(
    "a reused id names each result after its own tool",
    json(names) === json(["Read", "Bash"]),
    json(names)
  );
}
{
  // The first turn's result was compacted away: the later result is the later tool's.
  const req = gemini({
    messages: [
      user("go"),
      { role: "assistant", content: [toolUse("call_0", "Read")] },
      user("the result was dropped by compaction"),
      { role: "assistant", content: [toolUse("call_0", "Bash")] },
      user([toolResult("call_0", "shell out")]),
    ],
  });
  const names = responses(req).map((r: any) => r.name);
  check(
    "a reused id whose earlier result was compacted away names the result after its own turn",
    json(names) === json(["Bash"]),
    json(names)
  );
}
{
  // Two calls with the same id inside one turn, answered in order.
  const req = gemini({
    messages: [
      user("go"),
      { role: "assistant", content: [toolUse("dup", "Read"), toolUse("dup", "Grep")] },
      user([toolResult("dup"), toolResult("dup")]),
    ],
  });
  const names = responses(req).map((r: any) => r.name);
  check(
    "same id twice in one turn pairs in order",
    json(names) === json(["Read", "Grep"]),
    json(names)
  );
}
{
  // A result with no tool_use before it falls back to the conversation map; a result for an
  // id no call has (so no signature either) goes as context text naming "unknown".
  const req = gemini({
    messages: [
      user([toolResult("later"), toolResult("nowhere")]),
      { role: "assistant", content: [toolUse("later", "Write")] },
      user([toolResult("later")]),
    ],
  });
  const names = responses(req).map((r: any) => r.name);
  check(
    "a result before its call uses the map, an unknown id stays unknown",
    json(names) === json(["Write", "Write"]) &&
      json(req.contents).includes('previous_tool_result_context source=\\"unknown\\"'),
    json({ names, contents: req.contents })
  );
}
{
  // A third answer for an id answered twice already: queue is empty, the map still names it.
  const req = gemini({
    messages: [
      user("go"),
      { role: "assistant", content: [toolUse("x", "Read")] },
      user([toolResult("x"), toolResult("x")]),
    ],
  });
  const names = responses(req).map((r: any) => r.name);
  check(
    "an extra result for a used id falls back to the map",
    json(names) === json(["Read", "Read"])
  );
}
{
  // A sanitized tool name (Gemini refuses some characters) is used for both sides.
  const req = gemini({
    messages: [
      user("go"),
      { role: "assistant", content: [toolUse("a", "mcp/tool name")] },
      user([toolResult("a")]),
    ],
  });
  const call = req.contents[1].parts[0].functionCall.name;
  check(
    "functionCall and functionResponse use the same sanitized name",
    responses(req)[0].name === call,
    call
  );
}

// ── images returned by a tool ─────────────────────────────────────────────────
const PNG = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
};
const urlImage = (url: string) => ({ type: "image", source: { type: "url", url } });
const toolTurn = (resultContent: unknown, extra: unknown[] = []) =>
  gemini({
    messages: [
      user("go"),
      { role: "assistant", content: [toolUse("img", "Read")] },
      user([toolResult("img", resultContent), ...extra]),
    ],
  }).contents[2].parts;
{
  const parts = toolTurn([PNG]);
  check(
    "a base64 image becomes an inlineData part",
    parts[0]?.inlineData?.data === "iVBORw0KGgo=" && parts[0].inlineData.mimeType === "image/png",
    json(parts)
  );
  check("the image goes before the functionResponse", parts[1]?.functionResponse !== undefined);
  check(
    "an image-only result says the image is attached",
    // The tool's text goes as response.result itself (wrapped once).
    parts[1]?.functionResponse?.response?.result === "[tool returned an image; see attached]",
    json(parts[1]?.functionResponse?.response)
  );
  check("no base64 in the response text", !json(parts[1]).includes("iVBORw0KGgo="));
}
{
  const parts = toolTurn([
    { type: "text", text: "a screenshot" },
    PNG,
    urlImage("https://x.test/a/shot.WEBP?s=1#f"),
  ]);
  check(
    "text next to images is kept",
    parts.at(-1)?.functionResponse?.response?.result === "a screenshot"
  );
  check(
    "an HTTPS URL image becomes fileData with its type",
    json(parts[1]) ===
      json({ fileData: { fileUri: "https://x.test/a/shot.WEBP?s=1#f", mimeType: "image/webp" } }),
    json(parts[1])
  );
  check(
    "both images come before the functionResponse",
    parts.length === 3 && !!parts[2].functionResponse
  );
}
{
  const parts = toolTurn([urlImage("http://x.test/a.png"), urlImage("data:image/png;base64,AAAA")]);
  check(
    "non-HTTPS URL images stay text, as before",
    parts.length === 1 && json(parts[0].functionResponse).includes("http://x.test/a.png"),
    json(parts)
  );
}
{
  const broken = { type: "image", source: { type: "base64", media_type: "image/png" } };
  const parts = toolTurn([broken]);
  check(
    "a base64 image with no data is not sent as an image part",
    parts.length === 1,
    json(parts)
  );
}
{
  // A user turn with two tool results, one with an image, then plain text.
  const req = gemini({
    messages: [
      user("go"),
      { role: "assistant", content: [toolUse("a", "Read"), toolUse("b", "Bash")] },
      user([toolResult("a", [PNG]), toolResult("b", "done"), { type: "text", text: "next" }]),
    ],
  });
  const parts = req.contents[2].parts;
  const kinds = parts.map((p: any) => Object.keys(p)[0]);
  // Text after the last tool result is folded into that result, so the turn ends on a
  // functionResponse (Gemini 4 refuses a tool-answer turn that ends on anything else).
  check(
    "media goes in front of the first functionResponse, the turn ends on a functionResponse",
    json(kinds) === json(["inlineData", "functionResponse", "functionResponse"]) &&
      parts[2].functionResponse.response.result === "done\nnext",
    json(parts)
  );
}
{
  const parts = toolTurn("plain string result");
  check(
    "a string result is unchanged",
    parts.length === 1 && parts[0].functionResponse.response.result === "plain string result"
  );
}

// ── top-level URL images ──────────────────────────────────────────────────────
{
  const parts = gemini({
    messages: [user([{ type: "text", text: "look" }, urlImage("https://cdn.test/p/photo.jpeg")])],
  }).contents[0].parts;
  check(
    "a top-level HTTPS URL image becomes fileData",
    json(parts[1]) ===
      json({ fileData: { fileUri: "https://cdn.test/p/photo.jpeg", mimeType: "image/jpeg" } }),
    json(parts)
  );
  const httpParts = gemini({
    messages: [user([{ type: "text", text: "look" }, urlImage("http://cdn.test/a.png")])],
  }).contents[0].parts;
  check("a top-level http image is dropped as before", httpParts.length === 1);
  const b64 = gemini({ messages: [user([PNG])] }).contents[0].parts;
  check(
    "a top-level base64 image is unchanged",
    json(b64) === json([{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }])
  );
}

// ── media types from URLs ─────────────────────────────────────────────────────
const mimeCases: Array<[string, string]> = [
  ["https://a.test/x.png", "image/png"],
  ["https://a.test/x.JPG", "image/jpeg"],
  ["https://a.test/dir.png/file", "image/jpeg"],
  ["https://a.test/x", "image/jpeg"],
  ["https://a.test/.png", "image/jpeg"],
  ["https://a.test/x.", "image/jpeg"],
  ["https://a.test/x.__proto__", "image/jpeg"],
  ["https://a.test/x.constructor", "image/jpeg"],
  ["https://a.test/doc.pdf?download=1", "application/pdf"],
  ["https://a.test/a.p%6Eg", "image/png"],
  ["https://a.test/x.%E0%A4", "image/jpeg"],
  ["not a url/clip.mp4?x", "video/mp4"],
  ["", "image/jpeg"],
];
for (const [url, want] of mimeCases) {
  const got = inferMediaMimeTypeFromUrl(url);
  check(`media type of ${json(url)} is ${want}`, got === want, got);
}
check("a non-string URL gives the fallback", inferMediaMimeTypeFromUrl(undefined, "x/y") === "x/y");
{
  const long = "https://a.test/" + "a".repeat(200_000) + ".png";
  const t = performance.now();
  const got = inferMediaMimeTypeFromUrl(long);
  const ms = performance.now() - t;
  check("a 200 KB URL is read quickly", got === "image/png" && ms < 50, `${ms.toFixed(2)} ms`);
}

// ── parallel tool calls keep their own signatures (OpenAI -> Gemini) ─────────
clearGeminiThoughtSignatureMemoryForTests();
storeGeminiThoughtSignature("ns:call_a", "SIG_A");
storeGeminiThoughtSignature("ns:call_b", "SIG_B");
const fnCall = (id: string, name: string) => ({
  id,
  type: "function",
  function: { name, arguments: "{}" },
});
const parallelBody = (calls: unknown[]) => ({
  messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: calls },
    ...calls.map((c: any) => ({ role: "tool", tool_call_id: c.id, content: "ok" })),
  ],
});
const signaturesOf = (req: any) =>
  req.contents
    .flatMap((c: any) => c.parts)
    .filter((p: any) => p.functionCall)
    .map((p: any) => [p.functionCall.name, p.thoughtSignature ?? null]);
{
  const req = openaiToGeminiRequest(
    "gemini-3-pro",
    parallelBody([fnCall("call_a", "read"), fnCall("call_b", "grep")]),
    false,
    { _signatureNamespace: "ns" }
  );
  const got = signaturesOf(req);
  check(
    "Gemini: each parallel call carries its own signature",
    json(got) ===
      json([
        ["read", "SIG_A"],
        ["grep", "SIG_B"],
      ]),
    json(got)
  );
}
{
  const req = openaiToCloudCodeGeminiRequest(
    "gemini-3-pro",
    parallelBody([fnCall("call_x", "ls"), fnCall("call_a", "read"), fnCall("call_b", "grep")]),
    false,
    { signatureNamespace: "ns" }
  );
  const got = signaturesOf(req);
  check(
    "Antigravity: an unsigned call gets the bypass value, signed ones their own",
    json(got) ===
      json([
        ["ls", "skip_thought_signature_validator"],
        ["read", "SIG_A"],
        ["grep", "SIG_B"],
      ]),
    json(got)
  );
}

process.stdout.write(
  failed === 0 ? "PASS  all Gemini request checks\n" : `FAIL  ${failed} check(s)\n`
);
process.exit(failed === 0 ? 0 : 1);
