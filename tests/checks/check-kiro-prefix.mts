// Kiro reuses a prompt prefix only when it is byte-equal: measured on the real service, a request
// whose history equals the one before costs about 27 to 33 % of a cold send, and one changed
// character in an earlier message makes the whole request cold (3.3 times the cost). This check
// holds the gateway to it: for multi-turn conversations shaped like Claude Code's (text turns,
// tool calls, turns of tool results only, several results, a failed one, an image, signed
// thinking sent back, Claude Code's moving cache marks and its system messages, a session that
// starts from a compaction summary, a sub-agent), request N and request N+1 are translated on the
// direct path and through the OpenAI format, as chatCore sends them (tools cleaned), and:
//   - every history entry of N is byte-equal, in the same order, at the start of N+1's history
//     (the system turn and the long tool documentation are in it);
//   - N's current message is the next history entry of N+1 as it was sent, with the thinking
//     line and the date line at its start, but for what belongs to N alone: the instruction lines
//     at its end (a tool choice, a format) and the tool list (measured: Kiro reuses N up to the end
//     of N's current message; a copy without the lines made the next step cold, 11.7 to 12.3
//     against 3.3 to 4.3 credits per million tokens);
//   - the tool list and the conversation id are equal.
// Then what may change the prefix (each asserted, so nobody is surprised): a tool added or removed
// in the middle of a session, the system text changed, the effort changed or a max_tokens small
// enough to shorten the thinking line (only the thinking lines change), a new day (only the date
// lines change). And what must not: the time of day, a retry of the same request, another
// account, another max_tokens, the order of keys in the client's JSON.
// KIRO_PREFIX_CAPTURES=<folder> also runs consecutive captured Claude Code requests (files with
// {body} or a body, compared in name order). Fake data only; no network. Run from the repository
// root:  sh tests/checks/run.sh check-kiro-prefix.mts
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { sanitizeKiroTools } = await import("../../open-sse/utils/kiroSanitizer.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;
const SWITCH = "TROUTEAI_KIRO_CLAUDE_DIRECT";
const ARN = "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST";

// ---- one request as chatCore sends it, at a given moment ---------------------------------------
const RealDate = Date;
function clockAt(ms: number): DateConstructor {
  return class extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(ms);
      else super(...(args as [number]));
    }
    static now(): number {
      return ms;
    }
  } as DateConstructor;
}
const T0 = RealDate.UTC(2031, 4, 6, 7, 8, 9, 123);
function send(body: Json, direct: boolean, opts: { at?: number; arn?: string } = {}): Json {
  if (direct) delete process.env[SWITCH];
  else process.env[SWITCH] = "0";
  globalThis.Date = clockAt(opts.at ?? T0);
  try {
    const p = translateRequest(
      "claude", "kiro", body.model, structuredClone(body), true,
      { providerSpecificData: { profileArn: opts.arn ?? ARN } }, "kiro", null,
      { preCompressionBody: structuredClone(body) }
    );
    const ctx = p.conversationState.currentMessage.userInputMessage.userInputMessageContext;
    if (ctx?.tools) ctx.tools = sanitizeKiroTools(ctx.tools).tools;
    return JSON.parse(JSON.stringify(p));
  } finally {
    globalThis.Date = RealDate;
    delete process.env[SWITCH];
  }
}
const history = (p: Json): Json[] => p.conversationState.history;
const current = (p: Json): Json => p.conversationState.currentMessage.userInputMessage;

const THINKING_LINE = /^<thinking_mode>enabled<\/thinking_mode>(?:<max_thinking_length>\d+<\/max_thinking_length>)?(?:\n\n|$)/;

/**
 * N's current message as it must stand in N+1's history: as it was sent, the thinking line and
 * the date line included (Kiro reuses the request up to its end: measured, a copy without them
 * made the next step cold), the tool list left out. No instruction line is in these sessions.
 */
function asHistory(cur: Json): Json {
  const copy = structuredClone(cur);
  if (copy.userInputMessageContext) {
    delete copy.userInputMessageContext.tools;
    if (Object.keys(copy.userInputMessageContext).length === 0) delete copy.userInputMessageContext;
  }
  return copy;
}

/** The first difference between two JSON values, as a path and the two bytes around it. */
function firstDiff(a: unknown, b: unknown, path = "$"): string {
  const sa = JSON.stringify(a) ?? "undefined";
  const sb = JSON.stringify(b) ?? "undefined";
  if (sa === sb) return "";
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of new Set([...Object.keys(a as Json), ...Object.keys(b as Json)])) {
      const d = firstDiff((a as Json)[k], (b as Json)[k], `${path}.${k}`);
      if (d) return d;
    }
  }
  let i = 0;
  while (i < Math.min(sa.length, sb.length) && sa[i] === sb[i]) i++;
  return `${path}: ${JSON.stringify(sa.slice(Math.max(0, i - 30), i + 40))} | ${JSON.stringify(sb.slice(Math.max(0, i - 30), i + 40))}`;
}

const canonical = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonical)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v as Json).sort().map((k) => [k, canonical((v as Json)[k])]))
      : v;

/** N to N+1: the prefix rules; "" when they hold, else what broke. */
function prefixFault(n: Json, n1: Json, nBodyEndsOnUser: boolean): string {
  const hn = history(n);
  const hn1 = history(n1);
  if (hn1.length < hn.length + (nBodyEndsOnUser ? 1 : 0)) return `history shrank: ${hn.length} -> ${hn1.length}`;
  for (let i = 0; i < hn.length; i++) {
    if (JSON.stringify(hn[i]) !== JSON.stringify(hn1[i])) return `history[${i}] changed: ${firstDiff(hn[i], hn1[i])}`;
  }
  if (nBodyEndsOnUser) {
    // Compared with its keys sorted: the current message is written with its images before its
    // context, a history entry the other way round; only its content counts. Its text must be what
    // was sent where the gateway can know it again (measured: Kiro reuses N up to the end of N's
    // current message, so a copy that differs makes all of N+1 cold).
    const was = canonical({ userInputMessage: asHistory(current(n)) });
    if (JSON.stringify(was) !== JSON.stringify(canonical(hn1[hn.length]))) {
      return `N's current message as history[${hn.length}]: ${firstDiff(was, canonical(hn1[hn.length]))}`;
    }
  }
  if (JSON.stringify(current(n).userInputMessageContext?.tools) !== JSON.stringify(current(n1).userInputMessageContext?.tools)) {
    return `tool list changed: ${firstDiff(current(n).userInputMessageContext?.tools, current(n1).userInputMessageContext?.tools)}`;
  }
  if (n.conversationState.conversationId !== n1.conversationState.conversationId) return "conversation id changed";
  return "";
}

// ---- conversations shaped like Claude Code's --------------------------------------------------
const BILLING = "x-anthropic-billing-header: cc_version=2.1.333; cc_entrypoint=cli";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const LONG_DESC = `Executes a given bash command. ${"Use it with care and quote paths. ".repeat(400)}`;
const tool = (name: string, description: string, properties: Json, required: string[] = []) => ({
  name, description, input_schema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties, required, additionalProperties: false },
});
const MAIN_TOOLS = [
  tool("Agent", "Launch a new agent", { description: { type: "string" }, prompt: { type: "string" }, subagent_type: { type: "string" } }, ["description", "prompt"]),
  tool("Bash", LONG_DESC, { command: { type: "string" }, timeout: { type: "number" }, run_in_background: { type: "boolean" } }, ["command"]),
  tool("Edit", "Edit a file", { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, replace_all: { anyOf: [{ type: "boolean" }, { type: "null" }] } }, ["file_path", "old_string", "new_string"]),
  tool("Read", "Read a file", { file_path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } }, ["file_path"]),
  tool("Grep", "Search files", { pattern: { type: "string" }, path: { type: "string" }, output_mode: { type: "string", enum: ["content", "files_with_matches", "count"] } }, ["pattern"]),
  tool("mcp__project_tracker_server__create_or_update_the_issue_with_labels", "An MCP tool with a long name", { title: { type: "string" } }, ["title"]),
];
const SUB_TOOLS = [
  tool("Bash", "Run a command", { command: { type: "string" } }, ["command"]),
  tool("Read", "Read a file", { file_path: { type: "string" } }, ["file_path"]),
  tool("SubagentHandback", "Hand the result back", { result: { type: "string" } }, ["result"]),
];
const text = (t: string, mark = false) => ({ type: "text", text: t, ...(mark ? { cache_control: { type: "ephemeral" } } : {}) });
const sig = (n: number) => `SIG${String(n).padStart(4, "0")}${"x".repeat(200)}`;
const thinking = (t: string, n: number) => ({ type: "thinking", thinking: t, signature: sig(n) });
const toolUse = (id: string, name: string, input: Json) => ({ type: "tool_use", id, name, input });
const result = (id: string, content: unknown, isError = false) => ({ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) });

/** Claude Code moves its cache mark to the last block of the last message on every turn. */
function withMovingMark(messages: Json[]): Json[] {
  const out = structuredClone(messages);
  for (const m of out) if (Array.isArray(m.content)) for (const b of m.content) delete b.cache_control;
  const last = out[out.length - 1];
  if (Array.isArray(last.content) && last.content.length) last.content[last.content.length - 1].cache_control = { type: "ephemeral" };
  return out;
}
function body(system: string, tools: Json[], messages: Json[], extra: Json = {}): Json {
  return {
    model: "claude-opus-5-5",
    max_tokens: 64000,
    stream: true,
    system: [text(BILLING), text("You are Claude Code, Anthropic's official CLI for Claude.", true), text(system, true)],
    tools,
    thinking: { type: "adaptive", display: "updates" },
    output_config: { effort: "high" },
    metadata: { user_id: JSON.stringify({ device_id: "0".repeat(64), session_id: "00000000-0000-4000-8000-000000000000" }) },
    context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
    messages: withMovingMark(messages),
    ...extra,
  };
}

const REMINDER = "<system-reminder>\nAs you answer the user's questions, you can use the following context: the repository is a small library.\n</system-reminder>";
// The main session: each step adds the model's answer and the next user message.
const mainSteps: Json[][] = [];
{
  const m: Json[] = [{ role: "user", content: [text(REMINDER), text("The tests fail after my last change. Find out why.")] }];
  mainSteps.push(structuredClone(m));
  m.push({ role: "assistant", content: [thinking("I should run the tests first.", 1), text("I'll run the tests."), toolUse("toolu_01", "Bash", { command: "npm test" })] });
  m.push({ role: "user", content: [result("toolu_01", "FAIL src/math.test.ts\n  expected 3, received -1\n")] });
  mainSteps.push(structuredClone(m));
  m.push({ role: "assistant", content: [thinking("The add function looks wrong; read it and search for callers.", 2), toolUse("toolu_02", "Read", { file_path: "src/math.ts" }), toolUse("toolu_03", "Grep", { pattern: "add(" })] });
  m.push({ role: "user", content: [result("toolu_02", [text("1\texport function add(a, b) {\n2\t  return a - b;\n3\t}\n")]), result("toolu_03", "grep: invalid option", true)] });
  mainSteps.push(structuredClone(m));
  m.push({ role: "assistant", content: [thinking("Found it.", 3), text("`add` subtracts. Fixing it."), toolUse("toolu_04", "Edit", { file_path: "src/math.ts", old_string: "a - b", new_string: "a + b" })] });
  m.push({ role: "user", content: [result("toolu_04", "The file src/math.ts has been updated."), text("  also check this screenshot\n"), { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }] });
  mainSteps.push(structuredClone(m));
  m.push({ role: "assistant", content: [text("The screenshot shows the same failure, which the edit fixes.")] });
  m.push({ role: "system", content: [text("<system-reminder>\nThe task list was updated.\n</system-reminder>", true)] });
  m.push({ role: "user", content: "Run the tests again and open an issue if they still fail." });
  mainSteps.push(structuredClone(m));
  m.push({ role: "assistant", content: [thinking("Run them.", 4), toolUse("toolu_05", "mcp__project_tracker_server__create_or_update_the_issue_with_labels", { title: "math" }), toolUse("toolu_06", "Bash", { command: "npm test" })] });
  m.push({ role: "user", content: [result("toolu_05", ""), result("toolu_06", [text("")])] });
  mainSteps.push(structuredClone(m));
  // Claude Code sends the system message of the step before as a plain string now.
  m[m.findIndex((x) => x.role === "system")].content = "<system-reminder>\nThe task list was updated.\n</system-reminder>";
  m.push({ role: "assistant", content: [text("All tests pass now.")] });
  m.push({ role: "user", content: "Thanks. Summarize what changed." });
  mainSteps.push(structuredClone(m));
  // A message of an image only, then a plain one (a notice of a finished background run).
  m.push({ role: "assistant", content: [text("`add` now adds; the tests pass.")] });
  m.push({ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }] });
  mainSteps.push(structuredClone(m));
  m.push({ role: "assistant", content: [text("The image shows the passing run.")] });
  m.push({ role: "user", content: "<task-notification>\nThe background run finished with exit code 0.\n</task-notification>" });
  mainSteps.push(structuredClone(m));
  m.push({ role: "assistant", content: [text("Noted.")] });
  m.push({ role: "user", content: "ok" });
  mainSteps.push(structuredClone(m));
}
// A session that starts from a compaction summary.
const compactSteps: Json[][] = [];
{
  const m: Json[] = [{ role: "user", content: [text("This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: the add function was fixed."), text("Continue with the next task.")] }];
  compactSteps.push(structuredClone(m));
  m.push({ role: "assistant", content: [thinking("Next task: docs.", 9), toolUse("toolu_c1", "Read", { file_path: "README.md" })] });
  m.push({ role: "user", content: [result("toolu_c1", "# lib\n")] });
  compactSteps.push(structuredClone(m));
  m.push({ role: "assistant", content: [text("The README is short; adding a usage section.")] });
  m.push({ role: "user", content: "ok" });
  compactSteps.push(structuredClone(m));
}
// A sub-agent's own conversation.
const subSteps: Json[][] = [];
{
  const m: Json[] = [{ role: "user", content: [text(REMINDER), text("Find every caller of add and report them.")] }];
  subSteps.push(structuredClone(m));
  m.push({ role: "assistant", content: [toolUse("toolu_s1", "Bash", { command: "grep -rn 'add(' src" })] });
  m.push({ role: "user", content: [result("toolu_s1", "src/index.ts:3:add(1, 2)")] });
  subSteps.push(structuredClone(m));
  m.push({ role: "assistant", content: [text("One caller: src/index.ts line 3.")] });
  m.push({ role: "user", content: [text("[handback-send-enforce] Call SubagentHandback with your result.")] });
  subSteps.push(structuredClone(m));
}
const MAIN_SYSTEM = "You are an interactive agent that helps users with software engineering tasks.";
const SUB_SYSTEM = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
const sessions: Array<[string, Json[]]> = [
  ["main session", mainSteps.map((m) => body(MAIN_SYSTEM, MAIN_TOOLS, m))],
  ["a session that starts from a compaction summary", compactSteps.map((m) => body(MAIN_SYSTEM, MAIN_TOOLS, m))],
  ["a sub-agent", subSteps.map((m) => body(SUB_SYSTEM, SUB_TOOLS, m))],
];

for (const direct of [true, false]) {
  const where = direct ? "direct" : "switch off";
  for (const [name, steps] of sessions) {
    for (let i = 0; i + 1 < steps.length; i++) {
      // A later request is sent at another time of day.
      const n = send(steps[i], direct, { at: T0 + i * 61_000 });
      const n1 = send(steps[i + 1], direct, { at: T0 + (i + 1) * 61_000 + 7 });
      const fault = prefixFault(n, n1, true);
      check(`${where}: ${name}, request ${i + 1} to ${i + 2}: the earlier turns are byte-equal`, fault === "", fault);
    }
  }
}

// ---- what may change the prefix, and what must not ---------------------------------------------
{
  const steps = sessions[0][1];
  const n = steps[2];
  const n1 = steps[3];
  for (const direct of [true, false]) {
    const where = direct ? "direct" : "switch off";
    const base = send(n, direct);
    const next = send(n1, direct);
    // Allowed: a tool added in the middle of a session changes the tool list (and nothing earlier
    // unless its description is long: then the documentation in the system turn changes too).
    const added = send({ ...n1, tools: [...n1.tools, tool("WebFetch", "Fetch a page", { url: { type: "string" } }, ["url"])] }, direct);
    check(`${where}: ALLOWED: a tool added mid-session changes the tool list, not the earlier turns`,
      prefixFault(base, added, true).startsWith("tool list changed") && JSON.stringify(history(added).slice(0, history(base).length)) === JSON.stringify(history(base)));
    const longAdded = send({ ...n1, tools: [...n1.tools, tool("Notebook", LONG_DESC.replace("bash", "notebook"), { cell: { type: "string" } })] }, direct);
    check(`${where}: ALLOWED: a tool with a long description added mid-session also changes the system turn (its documentation)`,
      prefixFault(base, longAdded, true).startsWith("history[0] changed"), prefixFault(base, longAdded, true).slice(0, 120));
    const removed = send({ ...n1, tools: n1.tools.filter((t: Json) => t.name !== "Grep") }, direct);
    check(`${where}: ALLOWED: a tool removed mid-session changes the tool list`, prefixFault(base, removed, true).startsWith("tool list changed"));
    const longRemoved = send({ ...n1, tools: n1.tools.filter((t: Json) => t.name !== "Bash") }, direct);
    check(`${where}: ALLOWED: removing the tool with a long description changes the system turn`, prefixFault(base, longRemoved, true).startsWith("history[0] changed"));
    // Allowed: the effort changed: its thinking line changes, on the current message and on the
    // history copies of the turns of tool results only (they carry the line they were sent with);
    // nothing else of the history changes.
    const withoutLines = (p: Json) => {
      const x = structuredClone(p);
      for (const u of [...history(x).map((h) => h.userInputMessage), current(x)]) {
        if (u && typeof u.content === "string") u.content = u.content.replace(THINKING_LINE, "");
      }
      return x;
    };
    const effort = send({ ...n1, output_config: { effort: "low" } }, direct);
    check(`${where}: ALLOWED: the effort changed: only the thinking fields and lines change (the history otherwise byte-equal)`,
      prefixFault(withoutLines(base), withoutLines(effort), true) === "" &&
        JSON.stringify(effort.additionalModelRequestFields) !== JSON.stringify(next.additionalModelRequestFields));
    // Allowed: the system text changed: the system turn differs, the conversation id does not.
    const system = send({ ...n1, system: [text(BILLING), text("You are Claude Code, Anthropic's official CLI for Claude."), text(`${MAIN_SYSTEM} Today is another day.`)] }, direct);
    check(`${where}: ALLOWED: the system text changed: the system turn differs, the conversation id stays`,
      prefixFault(base, system, true).startsWith("history[0] changed") && system.conversationState.conversationId === base.conversationState.conversationId);
    // Must not: the time of day, a retry, another account, another max_tokens, key order.
    const later = send(n1, direct, { at: T0 + 3_600_000 });
    const sameBut = (a: Json, b: Json, path: (p: Json) => void) => {
      const x = structuredClone(a);
      const y = structuredClone(b);
      path(x);
      path(y);
      return JSON.stringify(x) === JSON.stringify(y);
    };
    check(`${where}: MUST NOT: the time of day changes nothing`, JSON.stringify(later) === JSON.stringify(next), firstDiff(later, next).slice(0, 200));
    // Allowed: a new day changes only the date lines (one cold request a day).
    const withoutDates = (p: Json) => {
      const x = structuredClone(p);
      for (const u of [...history(x).map((h) => h.userInputMessage), current(x)]) {
        if (u && typeof u.content === "string") u.content = u.content.replace(/\[Context: Current date is [^\]]*\]/, "[date]");
      }
      return x;
    };
    const tomorrow = send(n1, direct, { at: T0 + 86_400_000 });
    check(`${where}: ALLOWED: a new day changes only the date lines`,
      JSON.stringify(tomorrow) !== JSON.stringify(next) && JSON.stringify(withoutDates(tomorrow)) === JSON.stringify(withoutDates(next)));
    check(`${where}: MUST NOT: a retry of the same request is byte-equal`, JSON.stringify(send(n1, direct)) === JSON.stringify(next));
    const other = send(n1, direct, { arn: "arn:aws:codewhisperer:us-east-1:111111111111:profile/OTHER" });
    check(`${where}: MUST NOT: another account changes only the profile`, sameBut(next, other, (p) => delete p.profileArn));
    // Another max_tokens: the same, unless it is small enough to shorten the thinking line.
    const other64k = send({ ...n1, max_tokens: 128000 }, direct);
    check(`${where}: MUST NOT: another max_tokens keeps the history, the tools and the id`, prefixFault(base, other64k, true) === "");
    const fewer = send({ ...n1, max_tokens: 1000 }, direct);
    check(`${where}: ALLOWED: a max_tokens small enough to shorten the thinking line changes only the lines`,
      prefixFault(withoutLines(base), withoutLines(fewer), true) === "");
    // A client that names a thinking budget instead of an effort, and one that sends no
    // max_tokens: the copies carry the line of this request (one cold step when it differs from
    // what an earlier turn was sent with), and nothing else of the history changes.
    const { output_config: _effort, ...noEffort } = n1;
    const budgeted = send({ ...noEffort, thinking: { type: "enabled", budget_tokens: 100000 } }, direct);
    const budgetLine = `<thinking_mode>enabled</thinking_mode><max_thinking_length>${/<max_thinking_length>(\d+)</.exec(current(budgeted).content)?.[1]}</max_thinking_length>`;
    check(`${where}: ALLOWED: a thinking budget instead of an effort changes only the lines, and every copy carries the current line`,
      prefixFault(withoutLines(base), withoutLines(budgeted), true) === "" &&
        current(budgeted).content.startsWith(budgetLine) &&
        history(budgeted).every((h) => h.__synthetic || typeof h.userInputMessage?.content !== "string" || h.userInputMessage.content.startsWith(budgetLine) || h === history(budgeted)[0]));
    const { max_tokens: _max, ...noMax } = n1;
    const unbounded = send(noMax, direct);
    check(`${where}: ALLOWED: no max_tokens changes only the lines`, prefixFault(withoutLines(base), withoutLines(unbounded), true) === "");
    // The request's own fields and blocks in another order. A tool's schema and a tool call's
    // input are the client's data, passed on in the order it wrote them (a client that reorders
    // them changes what the model reads), so they keep theirs.
    const DATA = new Set(["input_schema", "input"]);
    const reorder = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(reorder)
        : v && typeof v === "object"
          ? Object.fromEntries(Object.entries(v as Json).reverse().map(([k, x]) => [k, DATA.has(k) ? x : reorder(x)]))
          : v;
    check(`${where}: MUST NOT: the order of keys in the client's JSON changes nothing`, JSON.stringify(send(reorder(n1) as Json, direct)) === JSON.stringify(next),
      firstDiff(send(reorder(n1) as Json, direct), next).slice(0, 200));
  }
}

// ---- captured requests (optional) --------------------------------------------------------------
const captures = process.env.KIRO_PREFIX_CAPTURES;
if (captures) {
  const files = readdirSync(captures).filter((f) => f.endsWith(".json")).sort();
  const bodies = files.map((f) => {
    const raw = JSON.parse(readFileSync(join(captures, f), "utf8"));
    const b = raw.body ?? raw;
    return { f, b: { ...b, model: String(b.model || "").replace(/^[a-z]+\//, "") } };
  });
  // Each request with the next one of the same conversation: the same system prompt (without
  // the billing line, which changes per request) and the same first message, and more messages.
  const sys = (b: Json) =>
    JSON.stringify((Array.isArray(b.system) ? b.system : [b.system]).map((x: Json) => (typeof x === "string" ? x : x?.text)).filter((t: unknown) => typeof t === "string" && !t.startsWith("x-anthropic-billing-header")));
  const firstText = (b: Json) => JSON.stringify((b.messages?.[0]?.content as Json[] | string | undefined) ?? null).replace(/,"cache_control":\{[^}]*\}/g, "");
  for (const direct of [true, false]) {
    for (let i = 0; i < bodies.length; i++) {
      const a = bodies[i];
      const next = bodies.slice(i + 1).find(
        (b) => sys(b.b) === sys(a.b) && firstText(b.b) === firstText(a.b) && (b.b.messages?.length || 0) > (a.b.messages?.length || 0)
      );
      if (!next) continue;
      const am = a.b.messages || [];
      const fault = prefixFault(send(a.b, direct), send(next.b, direct, { at: T0 + 60_000 }), am[am.length - 1]?.role === "user");
      check(`${direct ? "direct" : "switch off"}: capture ${a.f} to ${next.f}: the earlier turns are byte-equal`, fault === "", fault);
    }
  }
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
