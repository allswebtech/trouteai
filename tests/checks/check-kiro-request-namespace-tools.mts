// A Responses request (Codex) with namespace tools, sent to Kiro. The Responses step flattens each
// namespace tool to one name (`mcp_git__exec`; a tool of the default `functions` namespace keeps
// its bare name, `exec`) and keeps the `{namespace, name}` pairs beside the request, off the
// wire, so the answer can name the call as the client declared it. Kiro is reached through the
// OpenAI format, and its payload is a new object: the pairs must be on it too, or the client gets
// `mcp_git__exec` back and cannot run the call. The pairs never
// reach the wire, and no other kind of map passes for them. Fake data only; no network.
// Run from the repository root:  sh tests/checks/run.sh check-kiro-request-namespace-tools.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { buildKiroPayload } = await import("../../open-sse/translator/request/openai-to-kiro.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Json = Record<string, any>;
const CREDS = {
  providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" },
};
const schema = { type: "object", properties: { cmd: { type: "string" } } };

function responses(tools: Json[]): Json {
  const body = { model: "gpt-5.6-luna", input: [{ role: "user", content: "hi" }], tools };
  return translateRequest("openai-responses", "kiro", "gpt-5.6-luna", body, true, CREDS, "kiro");
}
const kiroToolNames = (payload: Json): string[] =>
  (
    payload.conversationState.currentMessage.userInputMessage.userInputMessageContext?.tools ?? []
  ).map((t: Json) => t.toolSpecification.name);

{
  const payload = responses([
    {
      type: "namespace",
      name: "functions",
      tools: [
        { name: "exec", description: "Run", parameters: schema },
        { name: "read", description: "Read", parameters: schema },
      ],
    },
    {
      type: "namespace",
      name: "mcp_git",
      tools: [{ name: "exec", description: "Git", parameters: schema }],
    },
    { type: "function", name: "plain", description: "Plain", parameters: schema },
  ]);
  const map = payload._toolNameMap;
  check(
    "Kiro gets the flattened names",
    kiroToolNames(payload).join(",") === "exec,read,mcp_git__exec,plain",
    kiroToolNames(payload).join(",")
  );
  check("the identities are on the Kiro payload", map instanceof Map);
  check(
    "each namespace tool maps back to its namespace and name",
    map?.get("exec")?.namespace === "functions" &&
      map?.get("exec")?.name === "exec" &&
      map?.get("read")?.name === "read" &&
      map?.get("mcp_git__exec")?.namespace === "mcp_git",
    JSON.stringify([...(map ?? new Map())])
  );
  check("a plain function tool has no identity", !map?.has("plain"));
  check("the identities are not on the wire", !JSON.stringify(payload).includes("_toolNameMap"));
  check("the identities are not an enumerable key", !Object.keys(payload).includes("_toolNameMap"));
}

{
  const payload = responses([
    { type: "function", name: "plain", description: "Plain", parameters: schema },
  ]);
  check("no namespace tools: no identities", payload._toolNameMap === undefined);
}

// Only `{namespace, name}` pairs pass; a JSON key from a client or a name map of another kind does
// not.
{
  const body: Json = {
    model: "claude-sonnet-4.5",
    messages: [{ role: "user", content: "hi" }],
    _toolNameMap: { a: "b" },
  };
  const payload = translateRequest(
    "openai",
    "kiro",
    "claude-sonnet-4.5",
    body,
    true,
    CREDS,
    "kiro"
  );
  check("a client's own _toolNameMap key is not carried", payload._toolNameMap === undefined);
}
{
  const body: Json = { messages: [{ role: "user", content: "hi" }] };
  Object.defineProperty(body, "_toolNameMap", {
    value: new Map([["short", "a-long-name"]]),
    enumerable: false,
  });
  const payload = buildKiroPayload("claude-sonnet-4.5", body, true, CREDS);
  check("a name map of plain strings is not carried", payload._toolNameMap === undefined);
}
{
  const body: Json = { messages: [{ role: "user", content: "hi" }] };
  Object.defineProperty(body, "_toolNameMap", { value: new Map(), enumerable: false });
  const payload = buildKiroPayload("claude-sonnet-4.5", body, true, CREDS);
  check("an empty map is not carried", payload._toolNameMap === undefined);
}

write(
  failed === 0
    ? "PASS  all kiro namespace tool checks"
    : `FAIL  ${failed} kiro namespace tool checks`
);
process.exit(failed === 0 ? 0 : 1);
