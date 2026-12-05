// A request the translator cannot prepare gets a 400 with the reason (chatCore's translation
// catch). The reason is an error's message, so it goes through sanitizeErrorMessage() like every
// other error the client reads: only its first line, no source path, no credential. A message
// that is already plain stays as it was. The translator is replaced by one that throws; nothing
// is sent anywhere (fetch refuses). Run from the repository root:
//   sh tests/checks/run.sh check-g8-prepare-error.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { register } = await import("../../open-sse/translator/registry.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

let fetched = 0;
globalThis.fetch = (async () => {
  fetched++;
  throw new Error("no network in this check");
}) as never;

async function answerFor(thrown: unknown) {
  register(FORMATS.CLAUDE, FORMATS.KIRO, () => {
    throw thrown;
  });
  const body = {
    model: "claude-sonnet-5",
    max_tokens: 100,
    stream: false,
    messages: [{ role: "user", content: "hello" }],
  };
  const quiet = { info() {}, warn() {}, debug() {}, error() {} };
  const result: any = await handleChatCore({
    body: structuredClone(body),
    modelInfo: { provider: "kiro", model: "claude-sonnet-5" },
    credentials: {
      accessToken: "fake-access-token",
      providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" },
    },
    clientRawRequest: { endpoint: "/v1/messages", body, headers: {} },
    log: quiet,
  } as never);
  const text = result?.response ? await result.response.text() : "";
  let message = "";
  try {
    message = JSON.parse(text)?.error?.message ?? "";
  } catch {
    message = "";
  }
  return { result, status: result?.response?.status ?? 0, message };
}

// An error whose message holds a source path and a second line (as a stack trace has).
const raw = await answerFor(
  new Error(
    "parse failed at /app/open-sse/translator/request/claude-to-kiro.ts:93:21\n    at messageTurns (internal)"
  )
);
check("a translation error is a 400", raw.status === 400, String(raw.status));
check("the request is marked as its own fault", raw.result?.requestFault === true);
check(
  "the client does not read the source path",
  !raw.message.includes("claude-to-kiro.ts") && raw.message.includes("<path>"),
  raw.message
);
check("the client does not read a second line", !raw.message.includes("\n"), JSON.stringify(raw.message));
check("the result's error is the client's message", raw.result?.error === raw.message, String(raw.result?.error));

// A credential written into a message is not read back.
const bearer = "Bearer " + "abcd" + "efgh1234";
const secret = await answerFor(new Error(`upstream said ${bearer} is wrong`));
check("a bearer value is redacted", !secret.message.includes("efgh1234"), secret.message);

// Plain messages stay as they were (typed and untyped).
const plain = await answerFor(new TypeError("Cannot read properties of null (reading 'role')"));
check(
  "a plain message keeps its words",
  plain.message ===
    "TRouteAI could not prepare this request for kiro: Cannot read properties of null (reading 'role')",
  plain.message
);
const typedError = Object.assign(new Error("Image input is too large for this model."), {
  statusCode: 413,
  errorType: "invalid_request_error",
});
const typed = await answerFor(typedError);
check("a typed error keeps its status", typed.status === 413, String(typed.status));
check(
  "a typed error keeps its message",
  typed.message === "Image input is too large for this model.",
  typed.message
);
check("nothing was sent upstream", fetched === 0, String(fetched));

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
