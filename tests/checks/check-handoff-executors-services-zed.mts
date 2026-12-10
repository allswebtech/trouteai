// Zed hosted models: a Claude model's tool calls come back to the client under the client's own
// tool names (the request sends them as proxy_<name>), and the name map never reaches Zed in
// the request body. Offline. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-handoff-executors-services-zed.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { __test__ } = await import("../../open-sse/executors/zed-hosted.ts");
const { buildProviderRequest, takeZedToolNameMap, wrapZedCompletionStream } = __test__;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const toolCallStream = (toolName: string) =>
  [
    { event: { type: "message_start", message: { id: "msg_zed", model: "claude-test" } } },
    {
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_1", name: toolName },
      },
    },
    {
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"pattern":"*.txt"}' },
      },
    },
    { event: { type: "content_block_stop", index: 0 } },
    {
      event: {
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 5 },
      },
    },
    { event: { type: "message_stop" } },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n") + "\n";

const namesOut = async (
  toolName: string,
  map: Map<string, string> | null,
  provider = "Anthropic"
) => {
  const wrapped = wrapZedCompletionStream(
    new Response(toolCallStream(toolName), { status: 200 }),
    provider as never,
    "claude-test",
    { toolNameMap: map }
  );
  const text = await wrapped.text();
  return [...text.matchAll(/"name":"([^"]+)"/g)].map((m) => m[1]);
};

const body = {
  model: "claude-test",
  messages: [{ role: "user", content: "find" }],
  tools: [
    { type: "function", function: { name: "glob", parameters: { type: "object" } } },
    { type: "function", function: { name: "proxy_read", parameters: { type: "object" } } },
  ],
};
const request = buildProviderRequest(
  "Anthropic" as never,
  "claude-test",
  structuredClone(body),
  true,
  {} as never
) as Record<string, any>;
check(
  "request: Claude tools go out prefixed",
  request.tools?.some((t: any) => t.name === "proxy_glob"),
  JSON.stringify(request.tools?.map((t: any) => t.name))
);
const map = takeZedToolNameMap(request);
check(
  "request: the name map is taken off the request",
  map instanceof Map && !("_toolNameMap" in request)
);
check(
  "request: the body sent to Zed carries no map",
  !JSON.stringify({ provider_request: request }).includes("_toolNameMap")
);

check(
  "stream: proxy_glob comes back as glob",
  (await namesOut("proxy_glob", map)).includes("glob") &&
    !(await namesOut("proxy_glob", map)).includes("proxy_glob")
);
check(
  "stream: a client tool named proxy_read comes back as proxy_read",
  (await namesOut("proxy_proxy_read", map)).includes("proxy_read"),
  JSON.stringify(await namesOut("proxy_proxy_read", map))
);
check(
  "stream: an unknown name is left as it is",
  (await namesOut("other_tool", map)).includes("other_tool")
);
check(
  "stream: without a map, names are left as they are",
  (await namesOut("proxy_glob", null)).includes("proxy_glob")
);

const noTools = buildProviderRequest(
  "Anthropic" as never,
  "claude-test",
  { model: "claude-test", messages: body.messages },
  true,
  {} as never
);
check("no tools: no map", takeZedToolNameMap(noTools) === null);
check(
  "not an object: no map",
  takeZedToolNameMap(null) === null && takeZedToolNameMap("x") === null
);

write(failed === 0 ? "PASS  check-handoff-executors-services-zed" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
