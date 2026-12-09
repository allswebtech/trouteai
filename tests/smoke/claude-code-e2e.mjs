// Real Claude Code through the whole TRouteAI server against the fake Kiro (mock-kiro.mjs):
// sixteen things a coding session runs into, each with its own temporary config and project
// folder, one PASS / FAIL line each. A line is judged from Claude Code's own stream-json output
// and from what the fake Kiro recorded (GET /__received). kiro-mock.sh runs it when
// KIRO_MOCK_CLAUDE_CODE=1 and `claude` is on PATH; it needs the fake accounts kiro-seed.mts adds
// with KIRO_SEED_ACCOUNTS=1. No login: Claude Code talks only to this server.
//   node claude-code-e2e.mjs <key-file> <base-url> <mock-kiro-url> [model]
// Claude Code talks to the server directly, except in the scenarios that must see what Claude
// Code itself sent or received (its own retries, its max_tokens, the error text it got, the 404
// that makes it fall back to a non-streaming request): those go through a small forwarding
// proxy in this script that passes every byte on as it is.
// Env: KIRO_MOCK_CAPTURE_DIR=<dir> sends every scenario through that proxy and writes every
//      /v1/messages request body Claude Code sends to <dir>, one JSON file per request, plus
//      requests.jsonl (scenario, path, headers without the key, status). The folder gets its own
//      .gitignore, so the files are never committed.
//      KIRO_MOCK_CLAUDE_CODE_ONLY=plain,esc runs only the named scenarios.
//      KIRO_MOCK_CLAUDE_CODE_KEEP=<dir> keeps each scenario's Claude Code output there.
//      KIRO_MOCK_CLAUDE_CODE_TIMEOUT=<seconds> is the limit per scenario (default 120).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";

const [keyFile, base, mockUrl, model = "kiro/claude-sonnet-5"] = process.argv.slice(2);
if (!keyFile || !base || !mockUrl) {
  console.log("Usage: node claude-code-e2e.mjs <key-file> <base-url> <mock-kiro-url> [model]");
  process.exit(2);
}
const key = readFileSync(keyFile, "utf8").split("\n")[1].trim();
// The -high suffix asks the gateway for thinking.
const thinkingModel = `${model}-high`;
const LIMIT_MS = 1000 * (Number(process.env.KIRO_MOCK_CLAUDE_CODE_TIMEOUT) || 120);
const captureDir = process.env.KIRO_MOCK_CAPTURE_DIR || "";
const keepDir = process.env.KIRO_MOCK_CLAUDE_CODE_KEEP || "";
const only = (process.env.KIRO_MOCK_CLAUDE_CODE_ONLY || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
// A 1x1 PNG, the picture vision-e2e.mjs sends too.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9" +
    "awAAAABJRU5ErkJggg==",
  "base64"
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const short = (value, n = 80) => {
  const s = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > n ? `${s.slice(0, n)}...` : s;
};
const quote = (value, n) => JSON.stringify(short(value, n));
async function waitFor(check, ms, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= end) return null;
    await sleep(step);
  }
}

// ---- what Claude Code printed (stream-json lines) ------------------------------------------
const isResult = (m) => m.type === "result";
// Content blocks of the main session (a sub-agent's messages carry a parent_tool_use_id).
const blocksOf = (messages, role, type) =>
  messages
    .filter((m) => m.type === role && !m.parent_tool_use_id && Array.isArray(m.message?.content))
    .flatMap((m) => m.message.content.map((b) => ({ ...b, messageId: m.message.id })))
    .filter((b) => b.type === type);
const contentText = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join(" ")
      : "";
const printed = (messages) =>
  blocksOf(messages, "assistant", "text")
    .map((b) => b.text)
    .join("\n");
const retriesOf = (messages) =>
  messages.filter((m) => m.type === "system" && m.subtype === "api_retry");
const answered = (result, pattern) =>
  !!result &&
  result.subtype === "success" &&
  !result.is_error &&
  pattern.test(String(result.result || ""));
const resultSays = (result) =>
  result
    ? `${result.subtype}${result.is_error ? ", is_error" : ""}: ${quote(result.result)}`
    : "no result";

// ---- what the fake Kiro recorded --------------------------------------------------------------
const received = async () => (await fetch(`${mockUrl}/__received`)).json();
const recordsFor = async (id) =>
  (await received()).filter((r) => (r.markers || []).some((m) => m.endsWith(`-${id}`)));

// ---- a forwarding proxy between Claude Code and the server ------------------------------------
// It keeps what Claude Code sent and what came back (for the checks, and as files with
// KIRO_MOCK_CAPTURE_DIR), and can answer one request itself: the 404 that makes Claude Code
// send its request again without streaming.
const proxy = { scenario: "", log: [], inject: null, acceptStream: false, url: "", server: null };
const withoutSecrets = (headers) => {
  const out = { ...headers };
  for (const name of ["authorization", "x-api-key", "cookie"]) delete out[name];
  return out;
};
// The bytes go to Claude Code as they came; only the proxy's own copy is decoded to be read.
function decoded(bytes, encoding = "") {
  const decode = {
    gzip: zlib.gunzipSync,
    deflate: zlib.inflateSync,
    br: zlib.brotliDecompressSync,
    zstd: zlib.zstdDecompressSync,
  }[encoding];
  if (!encoding) return bytes.toString("utf8");
  try {
    return decode ? decode(bytes).toString("utf8") : `(${encoding} body)`;
  } catch {
    return `(${encoding} body that did not decode)`;
  }
}
// The /v1/messages requests Claude Code sent in this scenario that carry the marker.
const sentWith = (ctx, mark) =>
  proxy.log.filter(
    (e) => e.scenario === ctx.slug && JSON.stringify(e.body?.messages || []).includes(mark)
  );
async function startProxy() {
  const target = new URL(base);
  if (captureDir) {
    mkdirSync(captureDir, { recursive: true });
    const ignore = join(captureDir, ".gitignore");
    if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  }
  let seq = 0;
  proxy.server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const entry = { seq: ++seq, scenario: proxy.scenario, path: req.url, body: null };
      try {
        entry.body = JSON.parse(raw.toString("utf8"));
      } catch {}
      entry.status = 0;
      entry.response = "";
      const messagesCall = String(req.url).startsWith("/v1/messages");
      if (messagesCall) proxy.log.push(entry);
      if (messagesCall && captureDir) {
        const file = `${String(entry.seq).padStart(4, "0")}-${proxy.scenario}.json`;
        writeFileSync(join(captureDir, file), raw);
        entry.capture = { file, scenario: proxy.scenario, method: req.method, path: req.url };
        entry.capture.headers = withoutSecrets(req.headers);
      }
      const saveIndex = () => {
        if (!entry.capture) return;
        const line = { ...entry.capture, status: entry.status, injected: !!entry.injected };
        appendFileSync(join(captureDir, "requests.jsonl"), `${JSON.stringify(line)}\n`);
      };
      const fake = messagesCall && proxy.inject ? proxy.inject(entry) : null;
      if (fake) {
        entry.status = fake.status;
        entry.injected = true;
        saveIndex();
        res.writeHead(fake.status, { "content-type": "application/json" });
        res.end(JSON.stringify(fake.json));
        return;
      }
      const headers = { ...req.headers, host: target.host };
      // A scenario that needs the early keep-alive stream asks for it as an SSE client does, so
      // the server opens it after its short threshold instead of its 60 s one.
      if (messagesCall && proxy.acceptStream) headers.accept = "text/event-stream";
      const up = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          method: req.method,
          path: req.url,
          headers,
        },
        (upRes) => {
          entry.status = upRes.statusCode;
          saveIndex();
          res.writeHead(upRes.statusCode, upRes.headers);
          const keepBody = !/event-stream/.test(String(upRes.headers["content-type"] || ""));
          const body = [];
          upRes.on("data", (c) => {
            if (keepBody) body.push(c);
            res.write(c);
          });
          upRes.on("end", () => {
            entry.response = decoded(Buffer.concat(body), upRes.headers["content-encoding"]);
            res.end();
          });
          upRes.on("error", () => res.destroy());
        }
      );
      up.on("error", () => {
        saveIndex();
        res.destroy();
      });
      // Claude Code left (an interrupt): the server must see the connection close too.
      res.on("close", () => {
        if (!res.writableFinished) up.destroy();
      });
      up.end(raw);
    });
  });
  await new Promise((resolve) => proxy.server.listen(0, "127.0.0.1", resolve));
  proxy.url = `http://127.0.0.1:${proxy.server.address().port}`;
}

// ---- one Claude Code process ------------------------------------------------------------------
// Nothing from the person's own Claude Code setup reaches the test run.
function claudeEnv(ctx, extra) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(ANTHROPIC_|CLAUDE|XDG_)/.test(name)) continue;
    if (/^(DISABLE_AUTO_COMPACT|DISABLE_COMPACT|MAX_THINKING_TOKENS)$/.test(name)) continue;
    env[name] = value;
  }
  return {
    ...env,
    HOME: ctx.dir,
    CLAUDE_CONFIG_DIR: join(ctx.dir, "config"),
    ANTHROPIC_BASE_URL: ctx.baseUrl,
    ANTHROPIC_AUTH_TOKEN: key,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ...extra,
  };
}

// `claude -p` with stream-json output. With a prompt it goes on stdin and the run is one turn;
// without one the input is stream-json too: one user line per turn, and control requests.
function startClaude(ctx, { prompt = null, model: m = model, tools = "", env = {} } = {}) {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--model", m];
  args.push("--strict-mcp-config");
  if (prompt === null) args.push("--input-format", "stream-json");
  if (tools) args.push("--allowedTools", tools);
  // Its own process group, so a stop also ends the commands its tools started.
  const child = spawn("claude", args, {
    cwd: ctx.proj,
    env: claudeEnv(ctx, env),
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  ctx.children.push(child);
  const s = { child, messages: [], stderr: "", exited: false, code: null };
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      ctx.output.push(line);
      try {
        s.messages.push(JSON.parse(line));
      } catch {}
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    s.stderr += chunk;
    ctx.output.push(`[stderr] ${chunk.trimEnd()}`);
  });
  child.stdin.on("error", () => {});
  s.exit = new Promise((resolve) => {
    const done = (code) => {
      s.exited = true;
      s.code = code;
      resolve(code);
    };
    child.on("close", (code, signal) => done(code ?? signal));
    child.on("error", (e) => {
      s.stderr += String(e?.message || e);
      done("spawn-error");
    });
  });
  s.send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  // One user turn; resolves with its result message, or null when Claude Code exits first.
  s.turn = async (text) => {
    const from = s.messages.length;
    s.send({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
    const found = await waitFor(
      () => s.messages.slice(from).find(isResult) || (s.exited ? "exited" : null),
      ctx.left()
    );
    return found === "exited" ? null : found;
  };
  s.close = async () => {
    child.stdin.end();
    await Promise.race([s.exit, sleep(15_000)]);
  };
  if (prompt !== null) child.stdin.end(prompt);
  return s;
}

// One turn from a prompt on stdin, until Claude Code exits.
async function runOnce(ctx, prompt, options = {}) {
  const s = startClaude(ctx, { ...options, prompt });
  await s.exit;
  return { ...s, result: s.messages.filter(isResult).at(-1) || null };
}

// ---- the scenarios ----------------------------------------------------------------------------
const pass = (detail) => ({ ok: true, detail });
const fail = (detail) => ({ ok: false, detail });

const scenarios = [
  {
    slug: "plain",
    name: "plain answer",
    async run(ctx) {
      const r = await runOnce(ctx, `Reply with the answer you get. ${ctx.marker("PLAIN")}`);
      const recs = await recordsFor(ctx.id);
      const detail = `${resultSays(r.result)}; ${recs.length} Kiro request(s)`;
      return answered(r.result, /PLAIN-OK/) && recs.length >= 1 ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "thinking",
    name: "thinking, then a second turn that sends the signed thinking back",
    async run(ctx) {
      const mark = ctx.marker("THINKING");
      const s = startClaude(ctx, { model: thinkingModel });
      const r1 = await s.turn(`Think first, then reply with the answer you get. ${mark}`);
      const signed = blocksOf(s.messages, "assistant", "thinking").find(
        (b) => String(b.signature || "").length > 20
      );
      const r2 = r1 ? await s.turn(`TURN2: reply with the answer you get now. ${mark}`) : null;
      await s.close();
      const recs = await recordsFor(ctx.id);
      const second = recs.filter((r) => r.status === 200).at(-1);
      const refused = recs.filter((r) => r.status === 400).length;
      const thought = signed ? `${String(signed.thinking || "").length} chars + ` : "none, ";
      const detail =
        `turn 1 ${resultSays(r1)}, thinking ${thought}signature ` +
        `${signed ? signed.signature.length : 0} chars; turn 2 ${resultSays(r2)}; ` +
        `Kiro got ${second?.ownSignatures ?? 0} own signature(s) back, ${refused} 400(s)`;
      const ok =
        answered(r1, /THINK-TURN1-OK/) &&
        !!signed &&
        answered(r2, /THINK-TURN2-OK/) &&
        second?.ownSignatures >= 1 &&
        refused === 0;
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "tool",
    name: "one tool call (Bash)",
    async run(ctx) {
      const out = `TOOL-OUT-${ctx.id}`;
      const ask = "Run the command you are asked for, then reply with the answer you get.";
      const r = await runOnce(ctx, `${ask} ${ctx.marker("TOOL")}`, { tools: "Bash" });
      const use = blocksOf(r.messages, "assistant", "tool_use").find((b) => b.name === "Bash");
      const result = blocksOf(r.messages, "user", "tool_result").find(
        (b) => b.tool_use_id === use?.id
      );
      const detail =
        `Bash ${quote(use?.input?.command)} -> ${quote(contentText(result?.content), 40)}` +
        `${result?.is_error ? " (is_error)" : ""}; ${resultSays(r.result)}`;
      const ok =
        use?.input?.command === `echo ${out}` &&
        contentText(result?.content).includes(out) &&
        !result?.is_error &&
        answered(r.result, new RegExp(`TOOL-OK got: .*${out}`));
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "parallel",
    name: "two tool calls in one answer (Read + Bash)",
    async run(ctx) {
      const file = join(ctx.proj, "notes.txt");
      writeFileSync(file, `PAR-READ-${ctx.id}\n`);
      const r = await runOnce(
        ctx,
        `Run the tools you are asked for, then reply with the answer you get. FILE=${file} ` +
          ctx.marker("PARALLEL"),
        { tools: "Bash Read" }
      );
      const uses = blocksOf(r.messages, "assistant", "tool_use");
      const sameAnswer = uses.length === 2 && uses[0].messageId === uses[1].messageId;
      const recs = await recordsFor(ctx.id);
      const both = recs.find((x) => x.toolResults === 2);
      const detail =
        `${uses.map((u) => u.name).join(" + ") || "no tool call"}` +
        `${sameAnswer ? " in one answer" : ""}; results in one turn: ${both ? "yes" : "no"} ` +
        `(Kiro tool results per request: ${recs.map((x) => x.toolResults).join(",")}); ` +
        resultSays(r.result);
      const ok =
        sameAnswer &&
        uses.some((u) => u.name === "Read") &&
        uses.some((u) => u.name === "Bash") &&
        !!both &&
        answered(r.result, new RegExp(`PARALLEL-OK 2 results: .*PAR-`)) &&
        String(r.result.result).includes(`PAR-READ-${ctx.id}`) &&
        String(r.result.result).includes(`PAR-BASH-${ctx.id}`);
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "failtool",
    name: "a failing tool",
    async run(ctx) {
      const r = await runOnce(
        ctx,
        `Run the command you are asked for, then reply with the answer you get. ` +
          ctx.marker("FAILTOOL"),
        { tools: "Bash" }
      );
      const result = blocksOf(r.messages, "user", "tool_result")[0];
      const recs = await recordsFor(ctx.id);
      const statuses = recs.flatMap((x) => x.toolStatuses || []);
      const detail =
        `Claude Code sent is_error ${result?.is_error === true} ` +
        `(${quote(contentText(result?.content), 50)}); the fake Kiro got status ` +
        `${statuses.map((x) => `"${x}"`).join(",") || "none"}; ${resultSays(r.result)}`;
      // The failure must reach Kiro as a failed result: status "error" on the direct path. The
      // path through the OpenAI format (TROUTEAI_KIRO_CLAUDE_DIRECT=0, the server's environment
      // is this one) has no error mark and sends "success", as before the direct path.
      const want = process.env.TROUTEAI_KIRO_CLAUDE_DIRECT === "0" ? "success" : "error";
      const ok =
        result?.is_error === true &&
        statuses.length > 0 &&
        statuses.every((s) => s === want) &&
        answered(r.result, /FAILTOOL-OK/);
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "image",
    name: "an image read with the Read tool",
    async run(ctx) {
      const file = join(ctx.proj, "pixel.png");
      writeFileSync(file, PNG);
      const r = await runOnce(
        ctx,
        `Read the file you are asked for, then reply with the answer you get. FILE=${file} ` +
          ctx.marker("IMAGE"),
        { tools: "Read" }
      );
      const result = blocksOf(r.messages, "user", "tool_result")[0];
      const sentImage = Array.isArray(result?.content)
        ? result.content.some((b) => b.type === "image")
        : false;
      const recs = await recordsFor(ctx.id);
      const withImage = recs.find((x) => x.imageCount > 0);
      const detail =
        `Read tool_result carried an image: ${sentImage}; Kiro images per request: ` +
        `${recs.map((x) => x.imageCount).join(",")}; ${resultSays(r.result)}`;
      const ok = sentImage && !!withImage && answered(r.result, /I see 1 image/);
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "compact",
    name: "a long session with /compact",
    async run(ctx) {
      const mark = ctx.marker("COMPACT");
      const s = startClaude(ctx, {});
      const turns = [];
      for (let i = 1; i <= 3; i++) {
        turns.push(
          await s.turn(`Turn ${i} of a long session. Reply with the answer you get. ${mark}`)
        );
        if (!answered(turns.at(-1), /COMPACT-TURN-OK/)) break;
      }
      const before = (await recordsFor(ctx.id)).filter((x) => !x.compaction).at(-1);
      const compacted = turns.length === 3 && turns.every((t) => answered(t, /COMPACT-TURN-OK/));
      const done = compacted ? await s.turn("/compact") : null;
      const boundary = s.messages.find(
        (m) => m.type === "system" && m.subtype === "compact_boundary"
      );
      const after = compacted
        ? await s.turn(`AFTER-COMPACT: reply with the answer you get. ${mark}`)
        : null;
      await s.close();
      const recs = await recordsFor(ctx.id);
      const summaries = recs.filter((x) => x.compaction);
      const last = recs.filter((x) => !x.compaction).at(-1);
      const detail =
        `${turns.filter((t) => answered(t, /COMPACT-TURN-OK/)).length} turns answered; /compact ` +
        `${resultSays(done)}, ${summaries.length} summary request(s), boundary ` +
        `${boundary ? boundary.compact_metadata?.trigger || "seen" : "none"}; history ` +
        `${before?.historyTurns ?? "?"} -> ${last?.historyTurns ?? "?"} Kiro turns; after: ` +
        resultSays(after);
      const ok =
        compacted &&
        summaries.length >= 1 &&
        !!boundary &&
        answered(after, /AFTER-COMPACT-OK/) &&
        last.historyTurns < before.historyTurns;
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "overflow",
    name: "prompt too long, then automatic compaction",
    viaProxy: true,
    async run(ctx) {
      // Two turns of about 100 000 characters each: the second makes the conversation too long
      // for the fake Kiro. Claude Code does not compact a single exchange, so one is not enough.
      const paste = (n) =>
        Array.from(
          { length: 1200 },
          (_, i) =>
            `Log ${n} line ${i + 1}: the build printed this; it is here to make the turn long.`
        ).join("\n");
      const mark = ctx.marker("OVERFLOW");
      const s = startClaude(ctx, {});
      const r1 = await s.turn(
        `Reply with the answer you get. ${mark}\n\nBuild log 1:\n${paste(1)}`
      );
      const r2 = answered(r1, /OVERFLOW-TURN-OK/)
        ? await s.turn(`TURN2: reply with the answer you get. ${mark}\n\nBuild log 2:\n${paste(2)}`)
        : null;
      await s.close();
      const recs = await recordsFor(ctx.id);
      const firstTooLong = recs.findIndex((x) => x.status === 400);
      const tooLong = recs.filter((x) => x.status === 400).length;
      // Compacted because of the error: the summary request comes after the first 400.
      const summaries = recs.filter((x, i) => x.compaction && i > firstTooLong).length;
      const answeredAfter = recs.find((x) => x.status === 200 && x.afterSummary && !x.compaction);
      const boundary = s.messages.find(
        (m) => m.type === "system" && m.subtype === "compact_boundary"
      );
      const errors = sentWith(ctx, mark)
        .filter((e) => e.status >= 400)
        .map((e) => {
          try {
            return `${e.status} ${JSON.parse(e.response).error?.message}`;
          } catch {
            return `${e.status} ${short(e.response, 120)}`;
          }
        });
      const got = [...new Set(errors)].map((e) => quote(e, 120)).join(", ") || "no error";
      const trigger = boundary ? boundary.compact_metadata?.trigger || "seen" : "none";
      const detail =
        `turn 1 ${resultSays(r1)}; Claude Code got ${got} (${errors.length}x); Kiro answered ` +
        `${tooLong} too-long 400(s), then ${summaries} summary request(s); boundary ${trigger}; ` +
        `turn 2 ${resultSays(r2)}`;
      const ok =
        firstTooLong >= 0 &&
        summaries >= 1 &&
        !!boundary &&
        !!answeredAfter &&
        answered(r2, /OVERFLOW-OK/);
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "gateoverflow",
    name: "prompt too long by the gateway's own size check, then automatic compaction",
    viaProxy: true,
    // The server must run with a small known window (CONTEXT_LENGTH_KIRO, e.g. 60000), so the
    // second turn is over it by the gateway's estimate and is refused before Kiro is asked.
    needsEnv: "CONTEXT_LENGTH_KIRO",
    async run(ctx) {
      const paste = (n) =>
        Array.from(
          { length: 1200 },
          (_, i) =>
            `Log ${n} line ${i + 1}: the build printed this; it is here to make the turn long.`
        ).join("\n");
      const mark = ctx.marker("COMPACT");
      const s = startClaude(ctx, {});
      const r1 = await s.turn(`Reply with the answer you get. ${mark}\n\nBuild log 1:\n${paste(1)}`);
      const r2 = answered(r1, /COMPACT-TURN-OK/)
        ? await s.turn(`AFTER-COMPACT reply with the answer you get. ${mark}\n\nBuild log 2:\n${paste(2)}`)
        : null;
      await s.close();
      const sent = sentWith(ctx, mark);
      const refused = sent.filter((e) => e.status === 400);
      const words = [...new Set(refused.map((e) => {
        try {
          return JSON.parse(e.response).error?.message;
        } catch {
          return short(e.response, 100);
        }
      }))].map((w) => quote(w, 100)).join(", ");
      const recs = await recordsFor(ctx.id);
      const summaries = recs.filter((x) => x.compaction).length;
      const boundary = s.messages.find(
        (m) => m.type === "system" && m.subtype === "compact_boundary"
      );
      const trigger = boundary ? boundary.compact_metadata?.trigger || "seen" : "none";
      const detail =
        `turn 1 ${resultSays(r1)}; the gateway refused ${refused.length} request(s) with ` +
        `${words || "nothing"}; Kiro got ${recs.length} request(s), ${summaries} summary; ` +
        `boundary ${trigger}; turn 2 ${resultSays(r2)}`;
      const ok = refused.length >= 1 && summaries >= 1 && !!boundary && answered(r2, /AFTER-COMPACT-OK/);
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "justover",
    name: "a conversation just over the window: Kiro refuses it and Claude Code's own summary request, then the conversation goes on",
    viaProxy: true,
    // The model and the fake Kiro have the same small window (KIRO_MOCK_WINDOW, e.g. 60000,
    // stored by kiro-seed.mts as the model's window); the fake Kiro counts 20 % more than the
    // gateway's estimate, so the gateway's estimate of a refused request reads under the window.
    // Many short rounds up to 80 % of the window by the gateway's estimate, then one long answer
    // (15 % of the window), so the next request and Claude Code's summary request are both over.
    // Claude Code drops whole rounds, so with a one-token gap it drops one per try.
    needsEnv: "KIRO_MOCK_WINDOW",
    async run(ctx) {
      const mark = ctx.marker("JUSTOVER");
      const s = startClaude(ctx, {});
      const line = (k) =>
        `TURN ${k}: reply with the answer you get. ${mark}\n` +
        Array.from(
          { length: 4 },
          (_, i) => `Note ${k}.${i + 1}: a short line of the work log.`
        ).join("\n");
      const window = Number(process.env.KIRO_MOCK_WINDOW);
      // The gateway's estimate of the last request to Kiro (claudeTokens.ts: 2.5 characters per
      // token for Claude 5 models, and Kiro's own 1950 tokens).
      const estimate = async () => ((await recordsFor(ctx.id)).at(-1)?.bodyChars ?? 0) / 2.5 + 1950;
      let k = 0;
      let r = null;
      let big = false;
      while (k < 900 && ctx.left() > 20_000) {
        if (!big && (await estimate()) >= window * 0.8) {
          big = true;
          r = await s.turn(`BIG ${line(++k)}`);
        } else {
          r = await s.turn(line(++k));
        }
        if (!/JUSTOVER-TURN-OK$/.test(String(r?.result || "")) || r?.is_error) break;
      }
      const after = answered(r, /^JUSTOVER-OK$/) ? await s.turn(line(++k)) : null;
      await s.close();
      const recs = await recordsFor(ctx.id);
      const first = recs.findIndex((x) => x.status === 400);
      const from = first >= 0 ? recs.slice(first) : [];
      const goesOn = from.findIndex((x) => x.status === 200 && x.afterSummary && !x.compaction);
      const until = goesOn >= 0 ? from.slice(0, goesOn + 1) : from;
      const refusedMain = until.filter((x) => x.status === 400 && !x.compaction).length;
      const refusedSummary = until.filter((x) => x.status === 400 && x.compaction).length;
      const seconds = goesOn >= 0 ? (until.at(-1).at - until[0].at) / 1000 : null;
      const words = [
        ...new Set(
          sentWith(ctx, mark)
            .filter((e) => e.status === 400)
            .map((e) => {
              try {
                return JSON.parse(e.response).error?.message;
              } catch {
                return short(e.response, 100);
              }
            })
        ),
      ];
      const detail =
        `${k} turns; first request ${recs[0]?.bodyChars ?? "-"} characters to Kiro; Claude Code got ` +
        `${words.map((w) => quote(w, 70)).join(", ") || "no error"}; from the first refusal: ` +
        `${until.length} request(s) until the conversation went on (${refusedMain} main and ` +
        `${refusedSummary} summary refused), ${seconds === null ? "never" : `${seconds} s`}; ` +
        `window ${window}; sizes to Kiro from the first refusal (M main, S summary: status ` +
        `characters) ${until.map((x) => `${x.compaction ? "S" : "M"}${x.status}:${x.bodyChars}`).join(" ")}; ` +
        `last turn ${resultSays(r)}; after ${resultSays(after)}`;
      const ok = first >= 0 && goesOn >= 0 && answered(after, /^JUSTOVER-OK$/);
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "lateoverflow",
    name: "prompt too long after HTTP 200 and pings, then automatic compaction",
    viaProxy: true,
    async run(ctx) {
      // As "overflow", but the fake Kiro refuses only after 5 s, when the server has already
      // answered 200 and sent pings: the too-long error reaches Claude Code as an error event.
      proxy.acceptStream = true;
      const paste = (n) =>
        Array.from(
          { length: 1200 },
          (_, i) =>
            `Log ${n} line ${i + 1}: the build printed this; it is here to make the turn long.`
        ).join("\n");
      const mark = ctx.marker("LATEOVER");
      const s = startClaude(ctx, {});
      const r1 = await s.turn(
        `Reply with the answer you get. ${mark}\n\nBuild log 1:\n${paste(1)}`
      );
      const r2 = answered(r1, /OVERFLOW-TURN-OK/)
        ? await s.turn(`TURN2: reply with the answer you get. ${mark}\n\nBuild log 2:\n${paste(2)}`)
        : null;
      await s.close();
      const recs = await recordsFor(ctx.id);
      const firstTooLong = recs.findIndex((x) => x.status === 400);
      const tooLong = recs.filter((x) => x.status === 400).length;
      const summaries = recs.filter((x, i) => x.compaction && i > firstTooLong).length;
      const answeredAfter = recs.find((x) => x.status === 200 && x.afterSummary && !x.compaction);
      const boundary = s.messages.find(
        (m) => m.type === "system" && m.subtype === "compact_boundary"
      );
      const sent = sentWith(ctx, mark);
      const statuses = [...new Set(sent.map((e) => e.status))].join(",");
      const trigger = boundary ? boundary.compact_metadata?.trigger || "seen" : "none";
      const detail =
        `turn 1 ${resultSays(r1)}; Claude Code got HTTP ${statuses || "-"} on ${sent.length} ` +
        `request(s); Kiro answered ${tooLong} late too-long 400(s), then ${summaries} summary ` +
        `request(s); boundary ${trigger}; turn 2 ${resultSays(r2)}`;
      const ok =
        firstTooLong >= 0 &&
        summaries >= 1 &&
        !!boundary &&
        !!answeredAfter &&
        answered(r2, /OVERFLOW-OK/);
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "refusal",
    name: "a refusal, then the next turn",
    viaProxy: true,
    async run(ctx) {
      const mark = ctx.marker("REFUSAL");
      const s = startClaude(ctx, {});
      const r1 = await s.turn(`Reply with the answer you get. ${mark}`);
      const firstTurn = await recordsFor(ctx.id);
      const sent = sentWith(ctx, mark).length;
      const notes = s.messages
        .filter((m) => m.type === "system" && /refusal|informational/.test(m.subtype || ""))
        .map((m) => m.subtype);
      const r2 = r1 ? await s.turn(`TURN2: reply with the answer you get. ${mark}`) : null;
      await s.close();
      const models = [...new Set(firstTurn.map((x) => x.modelId))];
      const detail =
        `turn 1: Claude Code sent ${sent} request(s), Kiro (${models.join(",")}) refused ` +
        `${firstTurn.length}x, ${notes.join("+") || "no notice"}, stop_reason ` +
        `${r1?.stop_reason || "none"}, ${resultSays(r1)}; turn 2 ${resultSays(r2)}`;
      // The refusal reaches Claude Code as one: no second model, no retries of the gateway's
      // own (one Kiro request per request of Claude Code, which asks again at most once).
      const ok =
        r1?.stop_reason === "refusal" &&
        sent >= 1 &&
        sent <= 2 &&
        firstTurn.length === sent &&
        models.join(",") === "claude-sonnet-5" &&
        answered(r2, /AFTER-REFUSAL-OK/);
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "think-refuse",
    name: "a refusal after long thinking",
    async run(ctx) {
      const mark = ctx.marker("THINK-REFUSE");
      const r = await runOnce(ctx, `Reply with the answer you get. ${mark}`, {
        model: thinkingModel,
      });
      const recs = (await received()).filter((x) => x.marker === mark);
      const asked = recs.map((x) => x.directive).join(",");
      const says = resultSays(r.result);
      const detail = `Kiro asked ${recs.length}x, thinking directive ${asked}; ${says}`;
      const ok = answered(r.result, /RETRY-OK/) && asked === "true,false";
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "throttle",
    name: "429 before content, then the next account",
    viaProxy: true,
    async run(ctx) {
      const mark = ctx.marker("THROTTLE");
      const r = await runOnce(ctx, `Reply with the answer you get. ${mark}`);
      const recs = await recordsFor(ctx.id);
      const limited = recs.find((x) => x.status === 429);
      const served = recs.find((x) => x.status === 200);
      const sent = sentWith(ctx, mark).length;
      const order = recs.map((x) => `${x.status} on ...${x.tokenEnd}`).join(", ");
      const detail =
        `Kiro answers in order: ${order}; Claude Code sent ${sent} request(s), ` +
        `${retriesOf(r.messages).length} retry notice(s); ${resultSays(r.result)}`;
      // The gateway moves to the next account inside the one request Claude Code sent.
      const ok =
        !!limited &&
        !!served &&
        limited.tokenEnd !== served.tokenEnd &&
        sent === 1 &&
        answered(r.result, /THROTTLE-OK/);
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "midstream",
    name: "an error in the middle of the answer",
    viaProxy: true,
    async run(ctx) {
      const parts = [];
      let ok = true;
      for (const kind of ["MIDSTREAM-EXCEPTION", "CUTOFF"]) {
        const mark = `MOCK-${kind}-${ctx.id}${kind === "CUTOFF" ? "c" : "m"}`;
        const r = await runOnce(ctx, `Reply with the answer you get. ${mark}`);
        const recs = (await received()).filter((x) => x.marker === mark);
        // Claude Code itself asks again: a second request of its own (streamed or not).
        const own = sentWith(ctx, mark);
        const sent = own.length;
        const accounts = recs.map((x) => `...${x.tokenEnd}`).join(", ");
        parts.push(
          `${kind}: Claude Code sent ${sent} request(s) (stream ` +
            `${own.map((e) => e.body?.stream).join(",")}), Kiro asked ${recs.length}x ` +
            `(${accounts}), printed ${quote(printed(r.messages), 30)}`
        );
        ok =
          ok &&
          sent >= 2 &&
          recs.length >= 2 &&
          answered(r.result, /^RETRY-OK$/) &&
          !/Half an answer/.test(printed(r.messages));
      }
      return ok ? pass(parts.join("; ")) : fail(parts.join("; "));
    },
  },
  {
    slug: "esc",
    name: "Esc (interrupt) during an answer",
    async run(ctx) {
      const s = startClaude(ctx, {});
      const from = s.messages.length;
      s.send({
        type: "user",
        message: { role: "user", content: `Write the answer you get. ${ctx.marker("SLOW")}` },
        parent_tool_use_id: null,
      });
      const streaming = await waitFor(
        async () => (await recordsFor(ctx.id)).find((x) => x.framesSent >= 4),
        Math.min(30_000, ctx.left())
      );
      if (!streaming) {
        await s.close();
        return fail("the slow answer never started at the fake Kiro");
      }
      const requestId = `esc-${ctx.id}`;
      const sentAt = Date.now();
      s.send({ type: "control_request", request_id: requestId, request: { subtype: "interrupt" } });
      const closed = await waitFor(
        async () => (await recordsFor(ctx.id)).find((x) => x.aborted),
        8_000
      );
      const reply = await waitFor(
        () =>
          s.messages.find(
            (m) => m.type === "control_response" && m.response?.request_id === requestId
          ),
        5_000
      );
      const result = await waitFor(() => s.messages.slice(from).find(isResult), 10_000);
      await s.close();
      const last = (await recordsFor(ctx.id)).at(-1);
      const ms = closed ? closed.abortedAt - sentAt : null;
      const kiro = closed
        ? `the gateway closed the Kiro request ${ms} ms later at frame ${closed.framesSent}`
        : `the Kiro request was not closed (frames ${last?.framesSent}/${last?.framesTotal})`;
      const detail =
        `interrupt sent after ${streaming.framesSent} of ${streaming.framesTotal} frames; ` +
        `${kiro}; control_response ${reply?.response?.subtype || "none"}; ` +
        `turn ${resultSays(result)}`;
      const ok = !!closed && ms <= 5_000 && closed.framesSent < closed.framesTotal;
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "max-tokens",
    name: "max_tokens (CLAUDE_CODE_MAX_OUTPUT_TOKENS=40)",
    viaProxy: true,
    async run(ctx) {
      const mark = ctx.marker("MAXTOK");
      const r = await runOnce(ctx, `Write the numbers from 1 to 300 separated by spaces. ${mark}`, {
        env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "40" },
      });
      const numbers = (printed(r.messages).match(/\d+/g) || []).map(Number);
      const recs = await recordsFor(ctx.id);
      const sent = sentWith(ctx, mark);
      const limits = [...new Set(sent.map((e) => e.body?.max_tokens))];
      // An answer cut at max_tokens makes Claude Code ask up to three times more ("Output token
      // limit hit. Resume directly ...") and then end the turn with its own error that names the
      // limit. A cut answer that comes back as a normal finish shows neither, and fails.
      const resumes = sent.filter((e) =>
        JSON.stringify(e.body?.messages?.at(-1) || "").includes("Output token limit hit")
      ).length;
      const ownLimitError = /exceeded the 40 output token maximum/.test(String(r.result?.result));
      const upTo = numbers.length ? `, up to ${Math.max(...numbers)}` : "";
      const detail =
        `Claude Code sent max_tokens ${limits.join(",")} in ${sent.length} request(s) ` +
        `(${resumes} after a cut); Kiro got inferenceConfig.maxTokens ` +
        `${[...new Set(recs.map((x) => x.maxTokens))].join(",")}; printed ${numbers.length} ` +
        `numbers${upTo}; ${resultSays(r.result)}`;
      const ok =
        !!r.result &&
        (!r.result.is_error || ownLimitError) &&
        (resumes > 0 || ownLimitError) &&
        limits.join(",") === "40" &&
        sent.length <= 4 &&
        numbers.length > 0 &&
        Math.max(...numbers) < 300;
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "subagent",
    name: "a sub-agent",
    async run(ctx) {
      const r = await runOnce(
        ctx,
        `Start the sub-agent you are asked for, then reply with the answer you get. ` +
          ctx.marker("SUBAGENT"),
        { tools: "Agent Task" }
      );
      const use = blocksOf(r.messages, "assistant", "tool_use")[0];
      const result = blocksOf(r.messages, "user", "tool_result").find(
        (b) => b.tool_use_id === use?.id
      );
      const recs = await recordsFor(ctx.id);
      const child = recs.filter((x) => x.markers.includes(`MOCK-SUBRUN-${ctx.id}`));
      const tool = use ? `${use.name} {${Object.keys(use.input || {}).join(", ")}}` : "none";
      const detail =
        `tool ${tool}; ${child.length} sub-agent request(s); tool_result ` +
        `${quote(contentText(result?.content), 50)}; ${resultSays(r.result)}`;
      const ok =
        !!use &&
        child.some((x) => x.status === 200) &&
        contentText(result?.content).includes("SUBAGENT-OK") &&
        answered(r.result, /PARENT-OK the sub-agent said SUBAGENT-OK/);
      return ok ? pass(detail) : fail(detail);
    },
  },
  {
    slug: "nonstream",
    name: "a non-streaming request",
    viaProxy: true,
    async run(ctx) {
      const mark = ctx.marker("NONSTREAM");
      const carries = (e) => JSON.stringify(e.body?.messages || []).includes(mark);
      // Claude Code sends its request again without streaming when the streaming one gets a 404.
      let refused = 0;
      proxy.inject = (e) =>
        e.body?.stream === true && carries(e) && refused++ === 0
          ? {
              status: 404,
              json: { type: "error", error: { type: "not_found_error", message: "Not Found" } },
            }
          : null;
      const r = await runOnce(ctx, `Reply with the answer you get. ${mark}`);
      proxy.inject = null;
      const mine = proxy.log.filter((e) => e.scenario === ctx.slug && carries(e));
      let call = mine.find((e) => e.body?.stream !== true && !e.injected);
      let way = "Claude Code's own non-streaming request after a 404 to its streaming one";
      if (!call && mine[0]?.body) {
        // Claude Code did not fall back: the same body it sent, with stream false.
        way = "Claude Code's captured body sent again with stream:false";
        const res = await fetch(`${base}${mine[0].path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${key}`,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({ ...mine[0].body, stream: false }),
        });
        call = { status: res.status, response: await res.text(), body: { stream: false } };
      }
      let json = null;
      try {
        json = JSON.parse(call?.response || "");
      } catch {}
      const shapeOk =
        json?.type === "message" &&
        /^msg_/.test(json.id || "") &&
        Array.isArray(json.content) &&
        json.content.length > 0 &&
        typeof json.stop_reason === "string" &&
        json.usage?.input_tokens >= 0 &&
        json.usage?.output_tokens >= 0;
      const shape = json
        ? `{type ${json.type}, id ${short(json.id, 24)}, content ` +
          `${json.content?.map((b) => b.type).join("+")}, stop_reason ${json.stop_reason}, usage ` +
          `${json.usage?.input_tokens}/${json.usage?.output_tokens}}`
        : quote(call?.response, 80);
      const says = resultSays(r.result);
      const detail = `${way}: stream ${call?.body?.stream}, ${call?.status} ${shape}; ${says}`;
      const claudeOk = way.startsWith("Claude Code's own")
        ? answered(r.result, /NONSTREAM-OK/)
        : true;
      return shapeOk && call?.status === 200 && claudeOk ? pass(detail) : fail(detail);
    },
  },
];

// ---- runner -----------------------------------------------------------------------------------
let active = null;
function stopAll(ctx) {
  for (const child of ctx?.children || []) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}
// Ctrl-C or a stop: no Claude Code process and no temporary folder is left behind.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopAll(active);
    if (active) rmSync(active.dir, { recursive: true, force: true });
    process.exit(130);
  });
}

async function runScenario(scenario) {
  const dir = mkdtempSync(join(tmpdir(), "cc-e2e-"));
  const ctx = {
    slug: scenario.slug,
    id: `cc${randomBytes(4).toString("hex")}`,
    dir,
    proj: join(dir, "project"),
    baseUrl: captureDir || scenario.viaProxy ? proxy.url : base,
    children: [],
    output: [],
    deadline: Date.now() + LIMIT_MS,
  };
  ctx.left = () => Math.max(0, ctx.deadline - Date.now());
  ctx.marker = (name) => `MOCK-${name}-${ctx.id}`;
  mkdirSync(ctx.proj, { recursive: true });
  mkdirSync(join(dir, "config"), { recursive: true });
  proxy.scenario = scenario.slug;
  active = ctx;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fail(`timed out after ${LIMIT_MS / 1000} s`)), LIMIT_MS);
  });
  const running = scenario.run(ctx).catch((e) => fail(`the check broke: ${short(e?.stack, 200)}`));
  let outcome;
  try {
    outcome = await Promise.race([running, timeout]);
  } finally {
    clearTimeout(timer);
    stopAll(ctx);
    // After a timeout the scenario sees its processes end; let it finish before the next one.
    await Promise.race([running, sleep(5_000)]);
    proxy.inject = null;
    proxy.acceptStream = false;
    active = null;
    if (keepDir) {
      mkdirSync(keepDir, { recursive: true });
      writeFileSync(join(keepDir, `${scenario.slug}.jsonl`), `${ctx.output.join("\n")}\n`);
    }
    rmSync(dir, { recursive: true, force: true });
  }
  return outcome;
}

const picked = scenarios.filter((s) => !only.length || only.includes(s.slug));
const unknown = only.filter((name) => !scenarios.some((s) => s.slug === name));
if (unknown.length) {
  console.log(`FAIL  real Claude Code: no scenario named ${unknown.join(", ")}`);
  console.log(`Scenarios: ${scenarios.map((s) => s.slug).join(", ")}`);
  process.exit(1);
}
const version = spawnSync("claude", ["--version"], { encoding: "utf8" }).stdout?.trim() || "?";
console.log(`Real Claude Code ${version} through the server against the fake Kiro:`);
await startProxy();
const started = Date.now();
let failed = 0;
for (const scenario of picked) {
  const t = Date.now();
  if (scenario.needsEnv && !process.env[scenario.needsEnv]) {
    console.log(`SKIP  real Claude Code: ${scenario.name}  (needs ${scenario.needsEnv})`);
    continue;
  }
  const { ok, detail } = await runScenario(scenario);
  if (!ok) failed++;
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  const line = `real Claude Code: ${scenario.name}  (${short(detail, 600)}; ${secs} s)`;
  console.log(`${ok ? "PASS" : "FAIL"}  ${line}`);
}
proxy.server.close();
console.log(
  `\nreal Claude Code: ${picked.length - failed} of ${picked.length} passed in ` +
    `${Math.round((Date.now() - started) / 1000)} s${failed ? `, ${failed} FAILED` : ""}`
);
process.exit(failed ? 1 : 0);
