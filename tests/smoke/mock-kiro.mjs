// A fake Kiro runtime for tests: answers POST /generateAssistantResponse with AWS EventStream
// frames shaped like the real ones (measured 2026-11-10 and 2026-12-04: reasoning {text} chunks +
// one {signature} at the end; assistantResponseEvent; a tool call as a start frame WITHOUT input,
// input pieces, then a stop frame (a tool with no input: start and stop only), ids
// "toolu_bdrk_" + 24 letters and digits, several calls one after the other; metadataEvent
// {stopReason}, contextUsageEvent, meteringEvent; a refusal ends with metadata and context usage
// and no meteringEvent). The answer is scripted from the prompts of
// anthropic-conformance.mjs, so that script can run against TRouteAI without Kiro.
// A thinking signature other than the mock's own gets 400 THINKING_SIGNATURE_INVALID, like Kiro.
// The real Claude Code runs of claude-code-e2e.mjs pick their answers with MOCK-<NAME>-<id>
// markers anywhere in the conversation (see claudeCodeScenario below). GET /__received lists
// what every request carried and how it was answered.
// The server-level checks of kiro-stream-failures.mjs use MOCK-HTTP-<KIND>-<id> (an HTTP error
// from every account, see httpErrorScript) and MOCK-ECHO-<id> (an answer that says what the
// request asked Kiro for).
// An account whose token contains "-refuses" is refused on every request, for every model and
// every message (an HTTP error script still wins), in the shape Kiro sends such an account:
// HTTP 200, metadataEvent CONTENT_FILTERED with an explanation and NO category, then
// contextUsageEvent; no content and no meteringEvent (see accountRefusal below).
// Kiro's sign-in services answer too (the refresh of an account's token, see refreshRoute below):
// POST /social/refreshToken as Kiro's own auth service, POST /oidc/token and /oidc/client/register
// as AWS SSO OIDC (IAM Identity Center and Builder ID accounts); GET /__refreshes lists them.
// TRouteAI must run with TROUTEAI_KIRO_RUNTIME_URL=http://127.0.0.1:<port> (and, for the sign-in
// services, TROUTEAI_KIRO_AUTH_URL the same).
// Usage: node mock-kiro.mjs <port>
import { randomBytes } from "node:crypto";
import http from "node:http";

const port = Number(process.argv[2] || 20995);
const SIG = "MOCKSIG" + "Q".repeat(700);
const enc = new TextEncoder();
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function frame(eventType, payload, headers) {
  const headerBytes = [];
  for (const [name, value] of headers || [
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

const textFrames = (text, size = 6) => {
  const out = [];
  for (let i = 0; i < text.length; i += size)
    out.push(frame("assistantResponseEvent", { content: text.slice(i, i + size) }));
  return out;
};
const chunksOf = (text) => text.match(/.{1,8}/gs) || [];
const thinking = (text) => [
  ...chunksOf(text).map((t) => frame("reasoningContentEvent", { text: t })),
  frame("reasoningContentEvent", { signature: SIG }),
];
// A tool call as Kiro sends it: a start frame without input, the input JSON in pieces, a stop
// frame (a tool called with no input gets start and stop only). Ids as Kiro's (toolu_bdrk_...).
const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const toolUseId = () =>
  "toolu_bdrk_" + Array.from(randomBytes(24), (b) => ID_CHARS[b % ID_CHARS.length]).join("");
const toolCall = (name, input) => {
  const id = toolUseId();
  const out = [frame("toolUseEvent", { name, toolUseId: id })];
  const json = input === undefined ? "" : JSON.stringify(input);
  const step = Math.max(1, Math.ceil(json.length / 3));
  for (let i = 0; i < json.length; i += step)
    out.push(frame("toolUseEvent", { input: json.slice(i, i + step), name, toolUseId: id }));
  return [...out, frame("toolUseEvent", { name, stop: true, toolUseId: id })];
};
const toolUse = toolCall;
const end = (stopReason, pct = 0.2) => [
  frame("metadataEvent", { stopReason }),
  frame("contextUsageEvent", { contextUsagePercentage: pct }),
  frame("meteringEvent", { unit: "credit", unitPlural: "credits", usage: 0.01 }),
];

const exception = (type, message) =>
  frame("", { message }, [
    [":exception-type", type],
    [":message-type", "exception"],
    [":content-type", "application/json"],
  ]);
// Failure scripts: the first request with the marker fails, every later one answers RETRY-OK
// (so a client that retries gets a full answer). Markers: MOCK-MIDSTREAM-EXCEPTION (text, then an
// EventStream exception), MOCK-CUTOFF (text, then the stream ends with no closing frames),
// MOCK-EXCEPTION-FIRST (an exception before any content).
const failSeen = new Map();
const received = [];
function failureScript(all) {
  const m = /MOCK-(MIDSTREAM-EXCEPTION|CUTOFF|EXCEPTION-FIRST)(?:-([A-Za-z0-9]+))?/.exec(all);
  if (!m) return null;
  const key = m[0];
  const n = (failSeen.get(key) || 0) + 1;
  failSeen.set(key, n);
  if (n > 1) return [...textFrames("RETRY-OK"), ...end("END_TURN")];
  if (m[1] === "MIDSTREAM-EXCEPTION")
    return [
      ...textFrames("Half an answer"),
      exception(
        "internalServerException",
        "Encountered unexpectedly high load when processing the request, please try again."
      ),
    ];
  if (m[1] === "CUTOFF") return [...thinking("partial thought"), ...textFrames("Half an answer")];
  return [
    exception(
      "internalServerException",
      "Encountered unexpectedly high load when processing the request, please try again."
    ),
  ];
}

// Kiro's HTTP errors before any content (the error checks of kiro-stream-failures.mjs): every
// request whose current message carries MOCK-HTTP-<KIND>-<id> gets that error, whichever account
// sends it, so the server's retry and next-account logic runs and then gives up. KIND is the
// status, or CAPACITY for Kiro's 429 about a model without room (TRouteAI answers it as 529).
// The bodies have Kiro's shape; the exception type travels in x-amzn-errortype.
const HTTP_ERRORS = {
  400: { status: 400, type: "ValidationException", message: "Improperly formed request." },
  401: { status: 401, message: "The bearer token included in the request is invalid." },
  403: {
    status: 403,
    type: "AccessDeniedException",
    message: "You do not have sufficient access to perform this action.",
  },
  429: {
    status: 429,
    type: "ThrottlingException",
    message: "Rate exceeded",
    headers: { "retry-after": "2" },
  },
  500: {
    status: 500,
    type: "InternalServerException",
    message: "Encountered unexpectedly high load when processing the request, please try again.",
  },
  CAPACITY: {
    status: 429,
    type: "ThrottlingException",
    message: "I am experiencing high traffic, please try again shortly.",
    reason: "INSUFFICIENT_MODEL_CAPACITY",
  },
  // Kiro's answer to a prompt over the model's window: the same on every account.
  TOOLONG: {
    status: 400,
    type: "ValidationException",
    message: "Input is too long.",
    reason: "CONTENT_LENGTH_EXCEEDS_THRESHOLD",
  },
};
function httpErrorScript(content) {
  const m = /MOCK-HTTP-(400|401|403|429|500|CAPACITY|TOOLONG)-[a-z0-9]+/.exec(content);
  if (!m) return null;
  const e = HTTP_ERRORS[m[1]];
  return {
    status: e.status,
    headers: { ...(e.type && { "x-amzn-errortype": e.type }), ...e.headers },
    json: { message: e.message, reason: e.reason ?? null },
  };
}

// MOCK-ECHO-<id>: the answer says what the request asked Kiro for (model, effort, thinking and
// its length limit), so a check can read what the gateway made of the client's model name.
function echoScript(body) {
  const msg = body.conversationState?.currentMessage?.userInputMessage || {};
  const content = String(msg.content || "");
  if (!/MOCK-ECHO-[a-z0-9]+/.test(content)) return null;
  const extra = body.additionalModelRequestFields || {};
  const fields = [
    `model=${msg.modelId || "-"}`,
    `effort=${extra.output_config?.effort || "-"}`,
    `thinking=${extra.thinking ? `${extra.thinking.type}/${extra.thinking.display}` : "-"}`,
    `limit=${/<max_thinking_length>(\d+)</.exec(content)?.[1] || "-"}`,
  ];
  return [...textFrames(`ECHO ${fields.join(" ")}`), ...end("END_TURN")];
}

// What Kiro sends an account that it refuses on every request: a refusal with no category.
const accountRefusal = () => [
  frame("metadataEvent", {
    stopReason: "CONTENT_FILTERED",
    stopDetails: {
      refusal: {
        explanation:
          "The selected model cannot continue this conversation. Please select a different model, or start a new conversation.",
      },
    },
  }),
  frame("contextUsageEvent", { contextUsagePercentage: 0.2 }),
];

// Real Claude Code scenarios (claude-code-e2e.mjs). Tool calls are shaped like Kiro's own
// (toolCall above).
// Claude Code's summary request (the /compact command and its automatic compaction) ends with
// this instruction.
const COMPACT_ASK = /Your task is to create a detailed summary of the conversation so far/;
// An OVERFLOW conversation is too long for the fake Kiro once it has grown this many characters
// past its first request. Measured from the first request, so the limit does not depend on the
// size of Claude Code's own prompt; each turn of the check adds about 100 000.
const OVERFLOW_GROWTH = 50_000;
const overflowStart = new Map();
const SCENARIO_NAMES = [
  "PLAIN",
  "THINKING",
  "TOOL",
  "PARALLEL",
  "FAILTOOL",
  "IMAGE",
  "COMPACT",
  "OVERFLOW",
  "LATEOVER",
  "REFUSAL",
  "THROTTLE",
  "SLOW",
  "MAXTOK",
  "SUBAGENT",
  "SUBRUN",
  "NONSTREAM",
  "JUSTOVER",
];
const SCENARIO = new RegExp(`MOCK-(${SCENARIO_NAMES.join("|")})-([a-z0-9]+)`);
const scenarioSeen = new Map();

const conversation = (body) => {
  const state = body.conversationState || {};
  const current = state.currentMessage?.userInputMessage || {};
  const history = Array.isArray(state.history) ? state.history : [];
  const cur = String(current.content || "");
  const all = [
    ...history.map((h) => h.userInputMessage?.content || h.assistantResponseMessage?.content || ""),
    cur,
  ].join("\n");
  return { current, history, cur, all };
};

// The answer for a MOCK-<NAME>-<id> marker of claude-code-e2e.mjs, looked for in the current
// message first and then in the earlier user turns (a tool result turn has no text of its own).
// Null for every other request, so the answers in answer() stay as they are. The result is
// { frames } (sent at once), { frames, delayMs } (one frame per delay) or { status, headers, json }
// (an HTTP error).
function claudeCodeScenario(body) {
  const { current, history, cur, all } = conversation(body);
  const userTurns = history.map((h) => h.userInputMessage?.content || "").reverse();
  const m = SCENARIO.exec([cur, ...userTurns].join("\n"));
  if (!m) return null;
  const [marker, name, id] = m;
  const results = current.userInputMessageContext?.toolResults || [];
  const resultText = results
    .map((r) => (r.content || []).map((c) => c.text || "").join(""))
    .join(" | ")
    .replace(/\s+/g, " ")
    .trim();
  const says = (text, size) => ({ frames: [...textFrames(text, size), ...end("END_TURN")] });
  const asks = (...calls) => ({ frames: [...calls.flat(), ...end("TOOL_USE")] });
  const file = /FILE=(\S+)/.exec(all)?.[1] || "";
  const turn2 = /\bTURN2\b/.test(cur);
  // JUSTOVER: a conversation just over the window, as Kiro refuses one: Kiro counts more than the
  // gateway's estimate (here 20 %; new tool output up to twice), so the gateway's estimate of a
  // refused request reads under the window (KIRO_MOCK_WINDOW, which kiro-seed.mts gives the model
  // too). Claude Code's own summary request is refused the same way while it is over, at most 40
  // times per marker. A turn with BIG gets an answer of 15 % of the window.
  if (name === "JUSTOVER") {
    const window = Number(process.env.KIRO_MOCK_WINDOW) || 0;
    const kiroCount = Math.ceil((JSON.stringify(body).length / 2.5 + 1950) * 1.2);
    const n = scenarioSeen.get(marker) || 0;
    if (window && kiroCount > window && n < 40) {
      scenarioSeen.set(marker, n + 1);
      return {
        status: 400,
        json: { message: "Input is too long.", reason: "CONTENT_LENGTH_EXCEEDS_THRESHOLD" },
      };
    }
  }
  // Every compaction request gets a short summary. It keeps the marker, so the turns after the
  // compaction still find their scenario, and COMPACTED-SUMMARY shows that it replaced them.
  if (COMPACT_ASK.test(cur))
    return says(
      `<analysis>A short test conversation.</analysis>\n<summary>\nCOMPACTED-SUMMARY\n` +
        `1. Primary Request and Intent: the user runs the ${marker} check.\n` +
        `2. Pending Tasks: none.\n</summary>`,
      40
    );
  const afterSummary = /COMPACTED-SUMMARY/.test(all);
  switch (name) {
    case "PLAIN":
      return says("PLAIN-OK");
    case "THINKING": {
      if (turn2) {
        const own = history.some(
          (h) => h.assistantResponseMessage?.reasoningContent?.reasoningText?.signature === SIG
        );
        return says(own ? "THINK-TURN2-OK" : "THINK-TURN2-NO-SIGNATURE");
      }
      const thinkingOn =
        !!body.additionalModelRequestFields?.thinking &&
        body.additionalModelRequestFields.thinking.display !== "omitted";
      if (!thinkingOn) return says("THINK-OFF");
      return {
        frames: [
          ...thinking("The user asks for the thinking check, so I think first and then answer."),
          ...textFrames("THINK-TURN1-OK"),
          ...end("END_TURN"),
        ],
      };
    }
    case "TOOL":
      if (results.length) return says(`TOOL-OK got: ${resultText.slice(0, 200)}`);
      return asks(
        toolCall("Bash", { command: `echo TOOL-OUT-${id}`, description: "Print a mark" })
      );
    case "PARALLEL":
      if (results.length)
        return says(`PARALLEL-OK ${results.length} results: ${resultText.slice(0, 300)}`);
      return asks(
        toolCall("Read", { file_path: file }),
        toolCall("Bash", { command: `echo PAR-BASH-${id}`, description: "Print a mark" })
      );
    case "FAILTOOL":
      if (results.length)
        return says(`FAILTOOL-OK status=${results.map((r) => r.status).join(",")}`);
      return asks(
        toolCall("Bash", { command: `ls /no/such/dir-${id}`, description: "List a missing folder" })
      );
    case "IMAGE": {
      const n = (current.images || []).length;
      if (n) return says(`I see ${n} image`);
      if (results.length) return says(`NO-IMAGE got: ${resultText.slice(0, 120)}`);
      return asks(toolCall("Read", { file_path: file }));
    }
    case "COMPACT":
      return says(/AFTER-COMPACT/.test(cur) ? "AFTER-COMPACT-OK" : "COMPACT-TURN-OK");
    // LATEOVER: the same, but the 400 comes only after KIRO_MOCK_LATE_MS (default 5 s), as Kiro's
    // own refusal of a very large request can: by then the gateway has opened its keep-alive
    // stream, so the client gets HTTP 200, pings and an error event.
    case "OVERFLOW":
    case "LATEOVER": {
      if (!overflowStart.has(marker)) overflowStart.set(marker, all.length);
      if (all.length <= overflowStart.get(marker) + OVERFLOW_GROWTH)
        return says(afterSummary ? "OVERFLOW-OK" : "OVERFLOW-TURN-OK");
      // Kiro's answer to a request over its size limit, at most 20 times per marker, so a client
      // that never compacts cannot loop for ever.
      const n = (scenarioSeen.get(marker) || 0) + 1;
      scenarioSeen.set(marker, n);
      if (n > 20) return says("OVERFLOW-GAVE-UP");
      return {
        status: 400,
        json: { message: "Input is too long.", reason: "CONTENT_LENGTH_EXCEEDS_THRESHOLD" },
        waitMs: name === "LATEOVER" ? Number(process.env.KIRO_MOCK_LATE_MS) || 5_000 : 0,
      };
    }
    case "REFUSAL":
      if (turn2) return says("AFTER-REFUSAL-OK");
      return {
        frames: [
          frame("metadataEvent", {
            stopReason: "CONTENT_FILTERED",
            stopDetails: {
              refusal: {
                category: "HARMFUL_CONTENT",
                explanation: "This request was blocked by the content filter.",
              },
            },
          }),
          frame("contextUsageEvent", { contextUsagePercentage: 0.2 }),
        ],
      };
    case "THROTTLE":
      if (scenarioSeen.has(marker)) return says("THROTTLE-OK");
      scenarioSeen.set(marker, 1);
      return {
        status: 429,
        headers: { "retry-after": "2", "x-amzn-errortype": "ThrottlingException" },
        json: { __type: "ThrottlingException", message: "Rate exceeded" },
      };
    case "SLOW":
      return {
        frames: [
          ...Array.from({ length: 30 }, (_, i) =>
            frame("assistantResponseEvent", { content: `Slow line ${i + 1} of 30. ` })
          ),
          ...end("END_TURN"),
        ],
        delayMs: 500,
      };
    case "MAXTOK":
      return says(Array.from({ length: 300 }, (_, i) => i + 1).join(" "), 20);
    case "SUBRUN":
      return says("SUBAGENT-OK");
    case "SUBAGENT": {
      if (results.length)
        return says(
          /SUBAGENT-OK/.test(resultText)
            ? "PARENT-OK the sub-agent said SUBAGENT-OK"
            : `PARENT-OK without the sub-agent's answer: ${resultText.slice(0, 120)}`
        );
      // Claude Code's own sub-agent tool, with the name and the fields its request declares.
      const spec = (current.userInputMessageContext?.tools || [])
        .map((t) => t.toolSpecification)
        .find((s) => s?.name === "Agent" || s?.name === "Task");
      if (!spec) return says("NO-SUBAGENT-TOOL");
      const props = spec.inputSchema?.json?.properties || {};
      return asks(
        toolCall(spec.name, {
          description: "Run a test sub-agent",
          prompt: `Reply with the answer you get. MOCK-SUBRUN-${id}`,
          ...("subagent_type" in props && { subagent_type: "general-purpose" }),
          // In the foreground, so the tool result is the sub-agent's answer.
          ...("run_in_background" in props && { run_in_background: false }),
        })
      );
    }
    case "NONSTREAM":
      return says("NONSTREAM-OK");
    case "JUSTOVER": {
      if (afterSummary) return says("JUSTOVER-OK");
      if (!/\bBIG\b/.test(cur)) return says("JUSTOVER-TURN-OK");
      const chars = Math.ceil((Number(process.env.KIRO_MOCK_WINDOW) || 60_000) * 0.15 * 2.5);
      const long = Array.from(
        { length: Math.ceil(chars / 40) },
        (_, i) => `Result ${i + 1} of the long run.`
      )
        .join("\n")
        .slice(0, chars);
      return says(`${long}\nJUSTOVER-TURN-OK`, 400);
    }
  }
  return null;
}

// What claude-code-e2e.mjs reads back for each request. Only the end of the token is kept.
function requestDetails(body, req) {
  const { current, history, cur, all } = conversation(body);
  const results = current.userInputMessageContext?.toolResults || [];
  const signatures = history
    .map((h) => h.assistantResponseMessage?.reasoningContent?.reasoningText?.signature)
    .filter((s) => typeof s === "string");
  const own = signatures.filter((s) => s === SIG).length;
  return {
    markers: [...new Set(all.match(/MOCK-[A-Z-]+-[a-z0-9]+/g) || [])],
    tokenEnd: String(req.headers.authorization || "").slice(-8),
    toolResults: results.length,
    toolStatuses: results.map((r) => r.status),
    imageCount: (current.images || []).length,
    compaction: COMPACT_ASK.test(cur),
    afterSummary: /COMPACTED-SUMMARY/.test(all),
    ownSignatures: own,
    foreignSignatures: signatures.length - own,
    historyTurns: history.length,
    chars: all.length,
    bodyChars: JSON.stringify(body).length,
    maxTokens: body.inferenceConfig?.maxTokens ?? null,
    at: Date.now(),
    status: 0,
    framesSent: 0,
    framesTotal: 0,
    aborted: false,
    abortedAt: 0,
  };
}

// One frame per delay, so a client can leave in the middle; stops when the connection closes.
function streamSlowly(res, rec, frames, delayMs) {
  rec.status = 200;
  rec.framesTotal = frames.length;
  res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
  res.flushHeaders();
  const timer = setInterval(() => {
    if (res.destroyed) return clearInterval(timer);
    res.write(frames[rec.framesSent++]);
    if (rec.framesSent === frames.length) {
      clearInterval(timer);
      res.end();
    }
  }, delayMs);
  res.on("close", () => clearInterval(timer));
}

function answer(body) {
  const state = body.conversationState || {};
  const current = state.currentMessage?.userInputMessage || {};
  const history = Array.isArray(state.history) ? state.history : [];
  const all = [
    ...history.map((h) => h.userInputMessage?.content || h.assistantResponseMessage?.content || ""),
    current.content || "",
  ].join("\n");
  const toolResults = current.userInputMessageContext?.toolResults || [];
  const resultText = toolResults
    .map((r) => (r.content || []).map((c) => c.text || "").join(""))
    .join(" ");
  const hasTools = (current.userInputMessageContext?.tools || []).length > 0;
  const thinkingOn =
    !!body.additionalModelRequestFields?.thinking &&
    body.additionalModelRequestFields.thinking.display !== "omitted";
  const failure = failureScript(current.content || "");
  if (failure) return failure;
  const echo = echoScript(body);
  if (echo) return echo;
  // MOCK-LONGTOOL: a call of the request's first tool by the name Kiro got (a name over 64
  // characters arrives shortened), so a check sees which name the client gets back.
  if (/MOCK-LONGTOOL/.test(current.content || "")) {
    const first = (current.userInputMessageContext?.tools || [])[0]?.toolSpecification?.name;
    if (first) return [...toolCall(first, { path: "/a" }), ...end("TOOL_USE")];
  }
  // MOCK-THINK-REFUSE: with TRouteAI's thinking directive in the message, about 9 000
  // characters of thinking and then a REASONING_EXTRACTION refusal with no answer; without the
  // directive a normal answer.
  if (/MOCK-THINK-REFUSE/.test(current.content || "")) {
    if (!String(current.content).startsWith("<thinking_mode>"))
      return [...textFrames("RETRY-OK"), ...end("END_TURN")];
    return [
      ...thinking("I weigh the request and plan the answer. ".repeat(220)),
      frame("metadataEvent", {
        stopReason: "CONTENT_FILTERED",
        stopDetails: {
          refusal: {
            category: "REASONING_EXTRACTION",
            explanation:
              "The selected model cannot continue this conversation. Please select a different model.",
          },
        },
      }),
      frame("contextUsageEvent", { contextUsagePercentage: 0.2 }),
    ];
  }
  // Image requests (vision-e2e.mjs): say how many images arrived.
  if (Array.isArray(current.images) && current.images.length > 0)
    return [...textFrames(`I see ${current.images.length} image`), ...end("END_TURN")];

  if (/weather in Paris/.test(all)) {
    if (/Sunny, 21/.test(resultText))
      return [...textFrames("It's sunny in Paris, 21°C."), ...end("END_TURN")];
    if (hasTools) return [...toolUse("get_weather", { city: "Paris" }), ...end("TOOL_USE")];
  }
  if (/time in Tokyo/.test(all)) {
    if (/09:41/.test(resultText))
      return [...textFrames("It's 09:41 in Tokyo."), ...end("END_TURN")];
    return [
      ...thinking("The user wants the time in Tokyo, so I call get_time."),
      ...toolUse("get_time", { city: "Tokyo" }),
      ...end("TOOL_USE"),
    ];
  }
  if (/Now add 9 to it/.test(current.content || ""))
    return [
      ...(thinkingOn ? thinking("391 + 9 = 400") : []),
      ...textFrames("400"),
      ...end("END_TURN"),
    ];
  if (/17 \* 23/.test(all))
    return [
      ...(thinkingOn ? thinking("17 * 23 = 17 * 20 + 17 * 3 = 340 + 51 = 391") : []),
      ...textFrames("391"),
      ...end("END_TURN"),
    ];
  if (/upper case/.test(all) && /hello world/i.test(all))
    return [...textFrames("HELLO WORLD"), ...end("END_TURN")];
  if (/primary colour/.test(all)) return [...textFrames("red"), ...end("END_TURN")];
  if (/Count from 1 to 5/.test(all)) return [...textFrames("1 2 3 4 5", 2), ...end("END_TURN")];
  if (/alpha beta STOPHERE gamma delta/.test(all))
    return [...textFrames("alpha beta STOPHERE gamma delta", 4), ...end("END_TURN")];
  if (/numbers from 1 to 300/.test(all))
    return [
      ...textFrames(Array.from({ length: 300 }, (_, i) => i + 1).join(" "), 20),
      ...end("END_TURN"),
    ];
  if (/pong/.test(all)) return [...textFrames("pong"), ...end("END_TURN")];
  return [...textFrames("Hello! How can I help?"), ...end("END_TURN")];
}

// Kiro's sign-in services, for the refresh of an account's token (kiro-refresh-e2e.mjs). A
// refresh token "trouteai-fake-refresh-<name>" works once, as AWS's refresh tokens do: the answer
// rotates it to "<name>-r<n>" with a new access token "trouteai-fake-kiro-access-<name>-r<n>",
// and the old one is refused from then on, so a second refresh with the same token shows. One
// with "-refused" in it is always refused, as for an account whose sign-in was revoked. The
// answer comes after KIRO_MOCK_REFRESH_MS (default 300 ms), so two refreshes at once overlap.
// A refusal has the shape of AWS SSO OIDC's (400 invalid_grant, InvalidGrantException).
const REFRESH_MS = Number(process.env.KIRO_MOCK_REFRESH_MS ?? 300);
const usedRefreshTokens = new Set();
const refreshes = [];
let rotation = 0;
function refreshRoute(kind, body) {
  const token = typeof body.refreshToken === "string" ? body.refreshToken : "";
  const refuse = (status, error, type) => ({
    status,
    headers: { "x-amzn-errortype": type },
    json: { error, error_description: "Invalid refresh token provided" },
  });
  if (kind === "register")
    return {
      status: 200,
      json: {
        clientId: `trouteai-fake-client-r${++rotation}`,
        clientSecret: `trouteai-fake-client-secret-r${rotation}`,
        clientSecretExpiresAt: Math.floor(Date.now() / 1000) + 90 * 86400,
      },
    };
  if (
    kind === "oidc" &&
    (!body.clientId || !body.clientSecret || body.grantType !== "refresh_token")
  )
    return refuse(400, "invalid_client", "InvalidClientException");
  if (!token.startsWith("trouteai-fake-refresh-") || token.includes("-refused"))
    return refuse(400, "invalid_grant", "InvalidGrantException");
  if (usedRefreshTokens.has(token)) return refuse(400, "invalid_grant", "InvalidGrantException");
  usedRefreshTokens.add(token);
  const name = token.slice("trouteai-fake-refresh-".length).replace(/-r\d+$/, "");
  const n = ++rotation;
  return {
    status: 200,
    json: {
      accessToken: `trouteai-fake-kiro-access-${name}-r${n}`,
      refreshToken: `trouteai-fake-refresh-${name}-r${n}`,
      expiresIn: 3600,
      ...(kind === "social"
        ? { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/MOCK" }
        : { tokenType: "Bearer" }),
    },
  };
}
const REFRESH_PATHS = {
  "/social/refreshToken": "social",
  "/oidc/token": "oidc",
  "/oidc/client/register": "register",
};

http
  .createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {}
      // What each request carried: its model and the images on its current message, and the
      // details requestDetails() adds; status, frames and aborted are filled in as it is answered.
      if (req.method === "GET" && req.url === "/__received") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(received));
        return;
      }
      // Every refresh: its kind, the refresh token it presented, the answer and when it ran.
      if (req.method === "GET" && req.url === "/__refreshes") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(refreshes));
        return;
      }
      const refreshKind = req.method === "POST" && REFRESH_PATHS[req.url?.split("?")[0] || ""];
      if (refreshKind) {
        const rec = {
          kind: refreshKind,
          token: String(body.refreshToken || ""),
          start: Date.now(),
        };
        refreshes.push(rec);
        await new Promise((resolve) => setTimeout(resolve, REFRESH_MS));
        const out = refreshRoute(refreshKind, body);
        Object.assign(rec, { status: out.status, end: Date.now() });
        if (out.status === 200 && refreshKind !== "register") rec.rotatedTo = out.json.refreshToken;
        res.writeHead(out.status, { "content-type": "application/json", ...out.headers });
        res.end(JSON.stringify(out.json));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/generateAssistantResponse")) {
        const msg = body.conversationState?.currentMessage?.userInputMessage || {};
        const rec = {
          modelId: msg.modelId || "",
          images: msg.images || [],
          directive: String(msg.content || "").startsWith("<thinking_mode>"),
          marker: (/MOCK-[A-Z-]+-[a-z0-9]+/.exec(String(msg.content || "")) || [""])[0],
          ...requestDetails(body, req),
        };
        received.push(rec);
        // The gateway closed the connection before the whole answer was written.
        res.on("close", () => {
          if (res.writableEnded) return;
          rec.aborted = true;
          rec.abortedAt = Date.now();
        });
        const history = body.conversationState?.history || [];
        const foreign = history.some((h) => {
          const sig = h.assistantResponseMessage?.reasoningContent?.reasoningText?.signature;
          return typeof sig === "string" && sig !== SIG;
        });
        if (foreign) {
          rec.status = 400;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: "messages.1.content.0: Invalid `signature` in `thinking` block",
              reason: "THINKING_SIGNATURE_INVALID",
            })
          );
          return;
        }
        // A scripted HTTP error is the same for every account, the "limited" one too.
        const httpError = httpErrorScript(String(msg.content || ""));
        if (httpError) {
          rec.status = httpError.status;
          res.writeHead(httpError.status, {
            "content-type": "application/json",
            ...httpError.headers,
          });
          res.end(JSON.stringify(httpError.json));
          return;
        }
        // An access token that ran out ("-expired" in a test account's token): Kiro's 401.
        if (String(req.headers.authorization || "").includes("-expired")) {
          rec.status = 401;
          // Which test account's token it was (they all end in "-expired"): fake tokens only.
          rec.expiredToken = String(req.headers.authorization).replace(/^Bearer /, "");
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: HTTP_ERRORS[401].message, reason: null }));
          return;
        }
        // The "limited" test account is at its monthly limit, as Kiro answers it.
        if (String(req.headers.authorization || "").includes("token-limited")) {
          rec.status = 402;
          res.writeHead(402, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: "You have reached the limit.",
              reason: "MONTHLY_REQUEST_COUNT",
            })
          );
          return;
        }
        // An account at its overage limit for Opus: Kiro answers 402 for that model only.
        if (
          String(req.headers.authorization || "").includes("-overage-limit") &&
          /opus/i.test(String(body?.conversationState?.currentMessage?.userInputMessage?.modelId))
        ) {
          rec.status = 402;
          res.writeHead(402, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ message: "You have reached the limit for overages.", reason: null })
          );
          return;
        }
        // The refusing test account: every request is refused before any content.
        if (String(req.headers.authorization || "").includes("-refuses")) {
          const frames = accountRefusal();
          rec.status = 200;
          rec.refusedAccount = true;
          rec.framesSent = rec.framesTotal = frames.length;
          res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
          for (const f of frames) res.write(f);
          res.end();
          return;
        }
        const scripted = claudeCodeScenario(body);
        if (scripted?.status) {
          if (scripted.waitMs) await new Promise((resolve) => setTimeout(resolve, scripted.waitMs));
          rec.status = scripted.status;
          res.writeHead(scripted.status, {
            "content-type": "application/json",
            ...scripted.headers,
          });
          res.end(JSON.stringify(scripted.json));
          return;
        }
        if (scripted?.delayMs) return streamSlowly(res, rec, scripted.frames, scripted.delayMs);
        const frames = (scripted?.frames || answer(body)).filter(Boolean);
        rec.status = 200;
        rec.framesSent = rec.framesTotal = frames.length;
        res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
        for (const f of frames) res.write(f);
        res.end();
        return;
      }
      // ListAvailableProfiles / other JSON-RPC calls: one profile, nothing else.
      res.writeHead(200, { "content-type": "application/x-amz-json-1.0" });
      res.end(
        JSON.stringify({
          profiles: [
            {
              arn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/MOCK",
              profileName: "mock",
            },
          ],
        })
      );
    });
  })
  .listen(port, "127.0.0.1", () => console.log(`mock kiro on ${port}`));
