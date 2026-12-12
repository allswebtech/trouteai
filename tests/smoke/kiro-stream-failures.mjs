// Kiro answers that fail inside the stream, through the whole TRouteAI server against the fake
// Kiro (mock-kiro.mjs failure markers): the client must get an error it retries, never a
// cut-off answer marked complete. Then the model names a Claude client sends, and Kiro's HTTP
// errors from every account (last, as they retire accounts and put them back afterwards). Those
// two parts need the mock URL, and the HTTP errors also the server's command token in DATA_DIR,
// which kiro-mock.sh sets. Run by kiro-mock.sh after the conformance checks.
// Usage: node kiro-stream-failures.mjs <key-file> <base-url> [model] [mock-url]
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [keyFile, base, model = "kiro/claude-sonnet-5", mockUrl = ""] = process.argv.slice(2);
const key = readFileSync(keyFile, "utf8").trim().split("\n").pop();
const run = Date.now().toString(36);
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

async function claude(marker, stream = true, extra = {}) {
  const r = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 200,
      stream,
      messages: [{ role: "user", content: `Answer please. ${marker}` }],
      ...extra,
    }),
  });
  const raw = await r.text();
  if (!stream) {
    let json = null;
    try {
      json = JSON.parse(raw);
    } catch {}
    return { status: r.status, json, raw };
  }
  const events = [];
  let ev = "";
  for (const line of raw.split("\n")) {
    if (line.startsWith("event: ")) ev = line.slice(7).trim();
    else if (line.startsWith("data: ")) {
      try {
        events.push({ event: ev, data: JSON.parse(line.slice(6)) });
      } catch {}
    }
  }
  const text = events
    .filter((e) => e.data?.delta?.type === "text_delta")
    .map((e) => e.data.delta.text)
    .join("");
  const stopReason =
    events.find((e) => e.data?.type === "message_delta")?.data?.delta?.stop_reason ?? null;
  const errors = events
    .filter((e) => e.event === "error" || e.data?.type === "error")
    .map((e) => e.data.error);
  return {
    status: r.status,
    events,
    text,
    stopReason,
    errors,
    last: events[events.length - 1]?.data?.type,
  };
}

// 0. (first, before the failure checks put accounts on short cooldowns) A combo that names each Kiro account as its own step: one account at its monthly limit
// (402) must not end the request; the next account answers.
{
  const statuses = [];
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "kiro-accounts",
        max_tokens: 50,
        messages: [{ role: "user", content: `pong ${i}` }],
      }),
    });
    const j = await r.json().catch(() => null);
    statuses.push(`${r.status}:${(j?.content || []).map((b) => b.text).join("")}`);
  }
  check(
    "combo of pinned accounts, first at its monthly limit (402): every request answered by the next account",
    statuses.every((s) => s === "200:pong"),
    statuses.join(" ")
  );
}
// 1. Exception after content (Claude stream)
{
  const m = `MOCK-MIDSTREAM-EXCEPTION-s${run}`;
  const a = await claude(m);
  check(
    "Claude stream, exception after content: text, then event: error (api_error) as the last event (nothing after it, as the Messages API ends a failed stream); no stop_reason",
    a.status === 200 &&
      a.text === "Half an answer" &&
      a.errors.length === 1 &&
      a.errors[0]?.type === "api_error" &&
      /high load/.test(a.errors[0]?.message || "") &&
      a.stopReason === null &&
      a.last === "error",
    JSON.stringify({ text: a.text, errors: a.errors, stop: a.stopReason, last: a.last })
  );
  const b = await claude(m);
  check(
    "the client's retry gets the full answer (end_turn)",
    b.text === "RETRY-OK" && b.stopReason === "end_turn",
    JSON.stringify({ text: b.text, stop: b.stopReason })
  );
}
// 2. Answer cut off before Kiro's closing frames (Claude stream)
{
  const a = await claude(`MOCK-CUTOFF-s${run}`);
  check(
    "Claude stream, cut off: thinking + text, then event: error 'before it was complete' as the last event, no stop_reason",
    a.status === 200 &&
      a.text === "Half an answer" &&
      a.errors.length === 1 &&
      /before it was complete/.test(a.errors[0]?.message || "") &&
      a.stopReason === null &&
      a.last === "error",
    JSON.stringify({ text: a.text, errors: a.errors, stop: a.stopReason, last: a.last })
  );
}
// 3. Exception before any content: TRouteAI itself asks again (the client sees one good answer)
{
  const a = await claude(`MOCK-EXCEPTION-FIRST-s${run}`);
  check(
    "exception before content: the server retries, the client gets RETRY-OK (200, end_turn), no error event",
    a.status === 200 &&
      a.text === "RETRY-OK" &&
      a.stopReason === "end_turn" &&
      a.errors.length === 0,
    JSON.stringify({ status: a.status, text: a.text, errors: a.errors })
  );
}
// 4. Non-streaming: never half an answer marked complete
{
  const a = await claude(`MOCK-MIDSTREAM-EXCEPTION-n${run}`, false);
  const text = (a.json?.content || [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("");
  check(
    "non-stream, exception after content: an error or the retried full answer, not 'Half an answer'",
    (a.status >= 500 && a.json?.type === "error") || (a.status === 200 && text === "RETRY-OK"),
    `${a.status} ${a.raw.slice(0, 160)}`
  );
}
// 5. OpenAI chat client, cut off: a finish_reason "error" chunk with the error, then [DONE]
{
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      stream: true,
      messages: [{ role: "user", content: `Answer please. MOCK-CUTOFF-o${run}` }],
    }),
  });
  const raw = await r.text();
  const chunks = raw
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)));
  const text = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
  const errChunk = chunks.find((c) => c.error);
  const finishes = chunks.map((c) => c.choices?.[0]?.finish_reason).filter(Boolean);
  check(
    "OpenAI stream, cut off: text, then finish_reason error + error, then [DONE]; no 'stop'",
    r.status === 200 &&
      text === "Half an answer" &&
      errChunk?.choices?.[0]?.finish_reason === "error" &&
      /before it was complete/.test(errChunk?.error?.message || "") &&
      !finishes.includes("stop") &&
      raw.trimEnd().endsWith("data: [DONE]"),
    JSON.stringify({ text, finishes, err: errChunk?.error })
  );
}
// 6. A refusal after a long thinking block (REASONING_EXTRACTION): the server asks once more
// without its thinking directive; the client gets that answer, never a refusal that ends it. The
// thinking streams as it comes, so the refused attempt's thinking may be in the message, but
// never its signature (the fake Kiro signs with MOCKSIG...).
{
  const thinkingOn = { thinking: { type: "adaptive" }, output_config: { effort: "high" } };
  for (const stream of [true, false]) {
    const marker = `MOCK-THINK-REFUSE-${stream ? "s" : "n"}${run}`;
    const a = await claude(marker, stream, thinkingOn);
    const text = stream
      ? a.text
      : (a.json?.content || [])
          .filter((c) => c.type === "text")
          .map((c) => c.text)
          .join("");
    const stop = stream ? a.stopReason : a.json?.stop_reason;
    const raw = stream ? JSON.stringify(a.events) : a.raw;
    let asked = null;
    if (mockUrl) {
      const all = await (await fetch(`${mockUrl}/__received`)).json();
      asked = all.filter((x) => x.marker === marker).map((x) => x.directive);
    }
    check(
      `${stream ? "Claude stream" : "non-stream"}, refusal after thinking: the answer RETRY-OK (end_turn), no refusal, never the refused attempt's signature${mockUrl ? ", asked twice: with the directive, then without" : ""}`,
      a.status === 200 &&
        text === "RETRY-OK" &&
        stop === "end_turn" &&
        !raw.includes("reasoning_extraction") &&
        !raw.includes("MOCKSIG") &&
        (asked === null || asked.join(",") === "true,false"),
      JSON.stringify({ status: a.status, text, stop, asked })
    );
  }
}

// 6b. A refusal with no output on a model without a fallback: the Messages API's own refusal,
// stop_reason refusal with Kiro's category, no content, HTTP 200, streamed and not.
for (const stream of [true, false]) {
  const marker = `MOCK-REFUSAL-${stream ? "s" : "n"}${run}`;
  const a = await claude(marker, stream);
  const stop = stream ? a.stopReason : a.json?.stop_reason;
  const details = stream
    ? a.events.find((e) => e.data?.type === "message_delta")?.data?.delta?.stop_details
    : a.json?.stop_details;
  const blocks = stream
    ? a.events.filter((e) => e.data?.type === "content_block_start").length
    : (a.json?.content || []).length;
  check(
    `${stream ? "Claude stream" : "non-stream"}, refusal with no output: HTTP 200, stop_reason refusal with its category, no content block${stream ? ", ends with message_stop" : ""}`,
    a.status === 200 &&
      stop === "refusal" &&
      details?.category === "harmful_content" &&
      blocks === 0 &&
      (!stream || a.events[a.events.length - 1]?.data?.type === "message_stop"),
    JSON.stringify({ status: a.status, stop, details, blocks })
  );
}

// 6c. A tool name of 80 characters (Kiro takes 64, so it is sent shortened): the client gets its
// own name back in the tool call, Claude client and OpenAI client, streamed and not.
{
  const LONG = `mcp__long_server_name_for_the_check__${"x".repeat(80 - 37 - 4)}_now`;
  const schema = { type: "object", properties: { path: { type: "string" } } };
  const seen = [];
  for (const stream of [true, false]) {
    const marker = `MOCK-LONGTOOL-c${stream ? "s" : "n"}${run}`;
    const a = await claude(marker, stream, {
      tools: [{ name: LONG, description: "Read a path", input_schema: schema }],
    });
    const names = stream
      ? a.events
          .filter((e) => e.data?.content_block?.type === "tool_use")
          .map((e) => e.data.content_block.name)
      : (a.json?.content || []).filter((c) => c.type === "tool_use").map((c) => c.name);
    seen.push({ client: "claude", stream, status: a.status, names });
  }
  for (const stream of [true, false]) {
    const marker = `MOCK-LONGTOOL-o${stream ? "s" : "n"}${run}`;
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        stream,
        messages: [{ role: "user", content: `Call the tool. ${marker}` }],
        tools: [
          {
            type: "function",
            function: { name: LONG, description: "Read a path", parameters: schema },
          },
        ],
      }),
    });
    const raw = await r.text();
    let names = [];
    if (stream) {
      names = raw
        .split("\n")
        .filter((l) => l.startsWith("data: {"))
        .flatMap((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.tool_calls || [])
        .map((t) => t.function?.name)
        .filter(Boolean);
    } else {
      try {
        names = (JSON.parse(raw).choices?.[0]?.message?.tool_calls || []).map(
          (t) => t.function?.name
        );
      } catch {}
    }
    seen.push({ client: "openai", stream, status: r.status, names });
  }
  check(
    "a tool name of 80 characters comes back whole in the tool call: Claude and OpenAI clients, streamed and not",
    LONG.length === 80 &&
      seen.every((s) => s.status === 200 && s.names.length === 1 && s.names[0] === LONG),
    JSON.stringify(seen)
  );
}

const received = async () => (await fetch(`${mockUrl}/__received`)).json();
const textOf = (json) =>
  (json?.content || [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("");

// 7. Model names a Claude client may send (the catalog and the aliases in
// open-sse/translator/request/openai-to-kiro/adaptiveThinking.ts): each reaches Kiro as the model
// id it maps to today, with the effort its suffix names (also next to Claude Code's adaptive
// thinking, whose default effort must not replace the suffix's), and the answer names the model
// the client asked for. The fake Kiro's MOCK-ECHO answer says what the request asked Kiro for.
if (mockUrl) {
  const adaptive = { thinking: { type: "adaptive" } };
  for (const [name, extra, modelId, effort] of [
    ["kiro/claude-sonnet-5", {}, "claude-sonnet-5", "-"],
    ["kiro/claude-sonnet-4-6", {}, "claude-sonnet-4.6", "-"],
    ["kiro/claude-sonnet-4.6", {}, "claude-sonnet-4.6", "-"],
    ["kiro/claude-opus-5.5-max", {}, "claude-opus-5.5", "max"],
    ["kiro/claude-sonnet-5-thinking", {}, "claude-sonnet-5", "high"],
    ["kiro/claude-opus-5.5-max", adaptive, "claude-opus-5.5", "max"],
    ["kiro/claude-sonnet-5-thinking", adaptive, "claude-sonnet-5", "high"],
  ]) {
    const seen = [];
    for (const stream of [false, true]) {
      const before = (await received()).length;
      const a = await claude(`MOCK-ECHO-${stream ? "s" : "n"}${run}`, stream, {
        model: name,
        ...extra,
      });
      const sent = (await received()).slice(before).map((r) => r.modelId);
      const answered = stream
        ? a.events.find((e) => e.data?.type === "message_start")?.data?.message?.model
        : a.json?.model;
      seen.push({
        stream,
        status: a.status,
        answered,
        sent,
        echo: stream ? a.text : textOf(a.json),
      });
    }
    check(
      `model ${name}${extra.thinking ? " with adaptive thinking" : ""}: Kiro gets ${modelId} ${effort === "-" ? "without an effort" : `with effort ${effort}`}, the answer names ${name} (stream and non-stream)`,
      seen.every(
        (s) =>
          s.status === 200 &&
          s.answered === name &&
          s.sent.length === 1 &&
          s.sent[0] === modelId &&
          s.echo.startsWith(`ECHO model=${modelId} effort=${effort} `)
      ),
      seen
        .map(
          (s) =>
            `${s.stream ? "stream" : "non-stream"} ${s.status} model=${s.answered} sent=${s.sent.join(",")} ${s.echo.slice(0, 90)}`
        )
        .join("; ")
    );
  }
} else {
  check("model names: the fake Kiro's URL is needed (run through kiro-mock.sh)", false);
}

// 8. Kiro HTTP errors before any content, the same from every account (MOCK-HTTP-<KIND>
// markers): the server's retry and next-account logic runs and then gives up, and the client
// gets an HTTP error in Anthropic's error JSON. The expected status, type and number of upstream
// attempts (counted in the fake Kiro's /__received) are today's, as measured on the path through
// the OpenAI format (TROUTEAI_KIRO_CLAUDE_DIRECT=0); the direct path must give the same.
// These errors cool the accounts down or retire them (a 401 marks an account expired, a 403
// banned), so this part runs last: before each request every Kiro account is made active again
// through the management API, as the dashboard does, with the command token in the server's data
// folder, and at the end each account is put back as it was.
{
  let manage = null;
  try {
    const token = readFileSync(join(process.env.DATA_DIR || "", "cli-token"), "utf8").trim();
    manage = { "x-trouteai-cli-token": token, "content-type": "application/json" };
  } catch {}
  const kiroAccounts = async () => {
    const r = await fetch(`${base}/api/providers`, { headers: manage });
    const list = r.ok ? (await r.json()).connections || [] : [];
    return list.filter((c) => c.provider === "kiro");
  };
  // rateLimitedUntil null also makes the server forget the account's cooldowns kept in memory.
  const setAccount = async (account, testStatus, isActive) => {
    const r = await fetch(`${base}/api/providers/${account.id}`, {
      method: "PUT",
      headers: manage,
      body: JSON.stringify({ testStatus, isActive, rateLimitedUntil: null }),
    });
    const updated = (await r.json().catch(() => null))?.connection;
    return r.ok && updated?.testStatus === testStatus && updated?.isActive === isActive;
  };
  const accounts = mockUrl && manage ? await kiroAccounts() : [];
  // Every Kiro account active, with no cooldown and no backoff, as on a fresh server. The
  // management API has no field for the backoff level a cooldown leaves (it doubles the next
  // cooldown); the server lowers it by itself when it next picks an account, so one ordinary
  // request is sent and the lowered level awaited.
  const freshAccounts = async () => {
    for (const account of accounts) if (!(await setAccount(account, "active", true))) return false;
    const noBackoff = async () => (await kiroAccounts()).every((a) => !a.backoffLevel);
    if (await noBackoff()) return true;
    await claude("pong", false);
    for (let i = 0; i < 20; i++) {
      if (await noBackoff()) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  };
  // Claude Code asks for JSON (Accept: application/json) on streams too.
  const errorRequest = async (marker, stream) => {
    const r = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 200,
        stream,
        messages: [{ role: "user", content: `Answer please. ${marker}` }],
      }),
    });
    const raw = await r.text();
    let json = null;
    try {
      json = JSON.parse(raw);
    } catch {}
    return { status: r.status, retryAfter: r.headers.get("retry-after"), json, raw };
  };
  if (!accounts.length) {
    check(
      "Kiro HTTP errors from every account: the fake Kiro's URL, the command token in DATA_DIR and the Kiro accounts (run through kiro-mock.sh)",
      false,
      `mock url ${mockUrl || "-"}, token ${manage ? "read" : "missing"}, ${accounts.length} accounts`
    );
  } else {
    for (const c of [
      { kind: "400", kiro: "400 ValidationException", status: 400, type: "invalid_request_error" },
      // Kiro's "high load" answer moves on to the next account without a cooldown.
      {
        kind: "500",
        kiro: "500 InternalServerException (high load)",
        status: 500,
        type: "api_error",
      },
      { kind: "401", kiro: "401", status: 401, type: "authentication_error" },
      // A 403 bans each account, and once all are banned the client is told so, as a 401.
      {
        kind: "403",
        kiro: "403 AccessDeniedException",
        status: 401,
        type: "authentication_error",
        message: /banned/,
        note: "saying every account is banned",
      },
      // Each attempt puts its account on a short cooldown. The server tries every account, then
      // waits for the first cooldown to end and asks again, 3 times at most. A later round
      // reaches the other accounts only if their cooldowns have ended too, and a wait of a few
      // milliseconds for one of them also counts as one of the 3. So the count depends on a few
      // milliseconds, on both paths (5 to 12 attempts seen, 12 most of the time): it is checked
      // within bounds and printed.
      {
        kind: "429",
        kiro: "429 ThrottlingException",
        status: 429,
        type: "rate_limit_error",
        cooldown: true,
        note: "with retry-after",
      },
      // TRouteAI answers Kiro's capacity error as 529; it cools the accounts down as a 429 does.
      {
        kind: "CAPACITY",
        kiro: "429 INSUFFICIENT_MODEL_CAPACITY",
        status: 529,
        type: "overloaded_error",
        cooldown: true,
      },
      // A prompt over the model's window is too long on every account: asked once, answered
      // in the words Claude Code compacts on.
      {
        kind: "TOOLONG",
        kiro: "400 CONTENT_LENGTH_EXCEEDS_THRESHOLD",
        status: 400,
        type: "invalid_request_error",
        message: /^prompt is too long: \d+ tokens > \d+ maximum$/,
        once: true,
        note: "'prompt is too long'",
      },
    ]) {
      const n = accounts.length;
      for (const stream of [false, true]) {
        const reset = await freshAccounts();
        const before = (await received()).length;
        const a = await errorRequest(`MOCK-HTTP-${c.kind}-${stream ? "s" : "n"}${run}`, stream);
        const sent = (await received()).slice(before);
        const error = a.json?.type === "error" ? a.json.error : null;
        const accountsOf = (list) => new Set(list.map((s) => s.tokenEnd)).size;
        const attemptsOk = c.once
          ? sent.length === 1
          : c.cooldown
            ? accountsOf(sent.slice(0, n)) === n && sent.length > n && sent.length <= 4 * n
            : sent.length === n && accountsOf(sent) === n;
        check(
          `Kiro ${c.kiro} from every account (${stream ? "stream" : "non-stream"}): ${c.status} ${c.type}${c.note ? ` ${c.note}` : ""}, in Anthropic's error JSON, ${c.once ? "after one upstream attempt, no other account asked" : c.cooldown ? `after every account was tried and asked again past the cooldown (${n + 1} to ${4 * n} upstream attempts)` : `after ${n} upstream attempts, one per account`}`,
          reset &&
            a.status === c.status &&
            error?.type === c.type &&
            typeof error?.message === "string" &&
            (!c.message || c.message.test(error.message)) &&
            (c.kind !== "429" || Number(a.retryAfter) > 0) &&
            attemptsOk &&
            sent.every((s) => s.marker.startsWith(`MOCK-HTTP-${c.kind}`)),
          `${a.status} ${error?.type ?? "-"} retry-after=${a.retryAfter ?? "-"} attempts=${sent.length} on ${accountsOf(sent)} accounts: ${String(error?.message ?? a.raw).slice(0, 100)}`
        );
      }
    }
    // The same too-long prompt through a round-robin combo whose steps are all the same model
    // (each step an account of its own): one step asked, the client told at once.
    for (const stream of [false, true]) {
      const reset = await freshAccounts();
      const before = (await received()).length;
      const r = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "kiro-accounts",
          max_tokens: 200,
          stream,
          messages: [
            {
              role: "user",
              content: `Answer please. MOCK-HTTP-TOOLONG-c${stream ? "s" : "n"}${run}`,
            },
          ],
        }),
      });
      const raw = await r.text();
      const sent = (await received()).slice(before);
      check(
        `Kiro 400 CONTENT_LENGTH_EXCEEDS_THRESHOLD through a combo of one model on two accounts (${stream ? "stream" : "non-stream"}): 400 'prompt is too long' after one upstream attempt`,
        reset &&
          r.status === 400 &&
          /prompt is too long: \d+ tokens > \d+ maximum/.test(raw) &&
          sent.length === 1,
        `${r.status} attempts=${sent.length}: ${raw.slice(0, 120)}`
      );
    }
    // 9. A model name the gateway refuses itself (the translator does not take it): nothing goes
    // upstream, so the request is at fault, not an account. The client gets a 404 not_found_error
    // (as Anthropic answers an unknown model) that names the model, no upstream attempt is made, and every account
    // stays as it was: no cooldown, no backoff, no error written, no model lockout.
    {
      const lockouts = async () => {
        const r = await fetch(`${base}/api/rate-limits`, { headers: manage });
        return r.ok ? ((await r.json()).lockouts || []).length : -1;
      };
      for (const name of ["kiro/auto-kiro", "kiro/claude-sonnet-5-agentic"]) {
        for (const stream of [false, true]) {
          const reset = await freshAccounts();
          const lockBefore = await lockouts();
          const state = (list) =>
            list
              .map((a) =>
                [
                  a.id,
                  a.testStatus,
                  a.isActive,
                  a.backoffLevel ?? 0,
                  a.rateLimitedUntil ?? "",
                  a.errorCode ?? "",
                  a.lastError ?? "",
                  a.lastErrorAt ?? "",
                ].join("|")
              )
              .sort()
              .join("\n");
          const stateBefore = state(await kiroAccounts());
          const before = (await received()).length;
          const r = await fetch(`${base}/v1/messages`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              "x-api-key": key,
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify({
              model: name,
              max_tokens: 200,
              stream,
              messages: [{ role: "user", content: "Answer please." }],
            }),
          });
          const raw = await r.text();
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          const error = json?.error ?? null;
          const sent = (await received()).slice(before).length;
          const after = await kiroAccounts();
          const clean = after.length > 0 && state(after) === stateBefore;
          const lockAfter = await lockouts();
          const bare = name.slice("kiro/".length);
          check(
            `model ${name} (${stream ? "stream" : "non-stream"}): 404 not_found_error naming the model, no upstream attempt, every account untouched, no model lockout`,
            reset &&
              r.status === 404 &&
              error?.type === "not_found_error" &&
              /\bmodel\b/.test(String(error?.message)) &&
              String(error?.message).includes("not found") &&
              String(error?.message).includes(bare) &&
              sent === 0 &&
              clean &&
              lockAfter === lockBefore,
            `${r.status} ${error?.type ?? "-"} attempts=${sent} lockouts ${lockBefore}->${lockAfter} ${after.map((a) => `${a.name}:${a.testStatus}/b${a.backoffLevel ?? 0}/${a.errorCode ?? "-"}`).join(" ")}: ${String(error?.message ?? raw).slice(0, 100)}`
          );
        }
      }
    }
    // Every account as it was before this part, and the model answering again.
    let back = true;
    for (const account of accounts)
      back =
        (await setAccount(account, account.testStatus || "active", account.isActive !== false)) &&
        back;
    const p = await claude("pong", false);
    check(
      "after the HTTP error checks every Kiro account is back as it was and the model answers again",
      back && p.status === 200 && textOf(p.json) === "pong",
      `${accounts.map((a) => `${a.name}:${a.testStatus}`).join(" ")}; ${p.status} ${p.raw.slice(0, 100)}`
    );
  }
}
// 10. One account that Kiro refuses on every request (the fake Kiro's "-refuses" token), in a
// round-robin combo of pinned accounts. a) Claude non-stream, with an Idempotency-Key and
// without: every answer comes from another account (a refusal is never replayed to the next
// account), the refusing account is asked at most 3 times, and its third refusal that another
// account answered puts the model in the request-rejected cooldown: the server log line, the
// health lockout, the account's last error. b) The same over the other client shapes, 6 at once:
// no refusal reaches the client and the cooldown stays. c) A true refusal (every account
// refuses) is refused after 2 accounts, in the Messages API's own refusal shape. d) True
// refusals cool no account down. e) The refusal count line is still logged. The seed adds the
// refusing account and kiro-third switched off: they are switched on here, with every Kiro account
// fresh (no cooldown left by the parts before), and switched off again at the end.
if (mockUrl) {
  let manage = null;
  try {
    const token = readFileSync(join(process.env.DATA_DIR || "", "cli-token"), "utf8").trim();
    manage = { "x-trouteai-cli-token": token, "content-type": "application/json" };
  } catch {}
  const appLog = () => {
    try {
      return readFileSync(join(process.env.DATA_DIR || "", "app.log"), "utf8");
    } catch {
      return "";
    }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const kiroAccounts = async () => {
    const r = await fetch(`${base}/api/providers`, { headers: manage || {} });
    const list = r.ok ? (await r.json()).connections || [] : [];
    return list.filter((c) => c.provider === "kiro");
  };
  const byName = Object.fromEntries((await kiroAccounts()).map((a) => [a.name, a]));
  const refuses = byName["kiro-refuses"];
  // Every lockout the health page lists, polled while its 30 s cache may still be older.
  const healthLockouts = async () => {
    const r = await fetch(`${base}/api/monitoring/health`, { headers: manage || {} });
    return r.ok ? (await r.json()).lockouts || [] : [];
  };
  // The model lockouts as they are now (the health page caches its answer for 30 s).
  const liveLockouts = async () => {
    const r = await fetch(`${base}/api/rate-limits`, { headers: manage || {} });
    return r.ok ? (await r.json()).lockouts || [] : [];
  };
  const refusesLocked = async (waitMs = 35_000) => {
    const until = Date.now() + waitMs;
    for (;;) {
      const lock = (await healthLockouts()).find(
        (l) => l.connectionId === refuses?.id && l.reason === "request_rejected"
      );
      if (lock || Date.now() > until) return lock || null;
      await sleep(2_000);
    }
  };
  const waitForLog = async (pattern, waitMs = 5_000) => {
    const until = Date.now() + waitMs;
    while (!pattern.test(appLog()) && Date.now() < until) await sleep(200);
    return pattern.test(appLog());
  };
  const tokenOf = (s) => s.tokenEnd;
  const REFUSES_END = "-refuses";

  // One request in a client shape; what came back: status, text, stop.
  const ask = async (shape, comboModel, content, { stream = false, headers = {} } = {}) => {
    const common = { "content-type": "application/json", ...headers };
    let r;
    if (shape === "claude") {
      r = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: { ...common, "x-api-key": key, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: comboModel,
          max_tokens: 200,
          stream,
          messages: [{ role: "user", content }],
        }),
      });
    } else if (shape === "chat") {
      r = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { ...common, authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: comboModel, stream, messages: [{ role: "user", content }] }),
      });
    } else {
      r = await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { ...common, authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: comboModel, stream, input: content }),
      });
    }
    const raw = await r.text();
    const out = { shape, stream, status: r.status, text: "", stop: "", details: null };
    const datas = stream
      ? raw
          .split("\n")
          .filter((l) => l.startsWith("data: {"))
          .map((l) => {
            try {
              return JSON.parse(l.slice(6));
            } catch {
              return {};
            }
          })
      : [];
    let json = null;
    if (!stream) {
      try {
        json = JSON.parse(raw);
      } catch {}
    }
    if (shape === "claude") {
      if (stream) {
        out.text = datas
          .filter((d) => d.delta?.type === "text_delta")
          .map((d) => d.delta.text)
          .join("");
        const delta = datas.find((d) => d.type === "message_delta")?.delta;
        out.stop = delta?.stop_reason ?? "";
        out.details = delta?.stop_details ?? null;
        out.blocks = datas.filter((d) => d.type === "content_block_start").length;
      } else {
        out.text = textOf(json);
        out.stop = json?.stop_reason ?? "";
        out.details = json?.stop_details ?? null;
        out.blocks = (json?.content || []).length;
      }
    } else if (shape === "chat") {
      if (stream) {
        out.text = datas.map((d) => d.choices?.[0]?.delta?.content || "").join("");
        out.stop =
          datas
            .map((d) => d.choices?.[0]?.finish_reason)
            .filter(Boolean)
            .pop() ?? "";
      } else {
        out.text = json?.choices?.[0]?.message?.content || "";
        out.stop = json?.choices?.[0]?.finish_reason ?? "";
      }
    } else if (stream) {
      out.text = datas
        .filter((d) => d.type === "response.output_text.delta")
        .map((d) => d.delta)
        .join("");
      const final = datas.filter((d) => d.response?.status).pop()?.response;
      out.stop =
        final?.status === "incomplete"
          ? final?.incomplete_details?.reason || "incomplete"
          : final?.status || "";
    } else {
      out.text = (json?.output || [])
        .flatMap((o) => o.content || [])
        .filter((c) => c.type === "output_text")
        .map((c) => c.text)
        .join("");
      out.stop =
        json?.status === "incomplete"
          ? json?.incomplete_details?.reason || "incomplete"
          : json?.status || "";
    }
    return out;
  };
  const answered = (a) =>
    a.status === 200 &&
    a.text.length > 0 &&
    !["refusal", "content_filter", "incomplete"].includes(a.stop);
  const brief = (a) =>
    `${a.shape}${a.stream ? "/s" : ""} ${a.status} ${a.stop || "-"} ${JSON.stringify(a.text.slice(0, 30))}`;

  // rateLimitedUntil null also forgets the account's cooldowns and model locks kept in memory.
  const setAccount = async (account, isActive) => {
    const r = await fetch(`${base}/api/providers/${account.id}`, {
      method: "PUT",
      headers: manage,
      body: JSON.stringify({ testStatus: "active", isActive, rateLimitedUntil: null }),
    });
    return r.ok;
  };
  const SWITCHED_OFF = ["kiro-refuses", "kiro-third"];
  let fresh = !!manage;
  if (manage) {
    for (const account of Object.values(byName)) {
      fresh = (await setAccount(account, true)) && fresh;
    }
  }
  if (!manage || !refuses || !byName["kiro-third"] || !fresh) {
    check(
      "refusing account: the command token and the seeded accounts kiro-refuses and kiro-third (run through kiro-mock.sh with KIRO_SEED_ACCOUNTS=1)",
      false,
      `token ${manage ? "read" : "missing"}, accounts ${Object.keys(byName).join(",")}`
    );
  } else {
    // a)
    {
      const before = (await received()).length;
      const results = [];
      for (let i = 0; i < 12; i++) {
        const headers = i < 9 ? { "idempotency-key": `refusing-${run}-${i}` } : {};
        results.push(
          await ask("claude", "kiro-refusing", `Say hello, request ${i} ${run}.`, { headers })
        );
      }
      const sent = (await received()).slice(before);
      const refusedAsks = sent.filter((s) => tokenOf(s) === REFUSES_END).length;
      check(
        "a) combo with an account that refuses everything, 9 Claude non-stream requests with an Idempotency-Key and 3 without: every answer has text and no refusal",
        results.every(answered),
        results
          .filter((a) => !answered(a))
          .map(brief)
          .join("; ") || `${results.length} answered`
      );
      check(
        "a) the refusing account is asked at most 3 times, then not while it cools down",
        refusedAsks >= 1 && refusedAsks <= 3,
        `${refusedAsks} of ${sent.length} Kiro requests on the refusing account`
      );
      const logged = await waitForLog(
        /request refused by upstream \(200\) for model claude-sonnet-5 — model out of rotation for 300s/
      );
      const lock = await refusesLocked();
      const row = (await kiroAccounts()).find((x) => x.id === refuses.id);
      check(
        "a) after 3 refusals that other accounts answered: the server log has the cooldown line, the health page lists a request_rejected lockout for the refusing account, its row has lastErrorType request_rejected and the message",
        logged &&
          !!lock &&
          row?.lastErrorType === "request_rejected" &&
          /Refused 3 requests in 10 minutes that another account answered/.test(
            row?.lastError || ""
          ),
        `log ${logged}, lock ${lock ? `${lock.model} ${Math.round(lock.remainingMs / 1000)}s` : "none"}, row ${row?.lastErrorType ?? "-"}: ${String(row?.lastError ?? "-").slice(0, 80)}`
      );
    }
    // b)
    {
      const before = (await received()).length;
      const plan = [
        ["claude", true],
        ["claude", false],
        ["chat", true],
        ["chat", false],
        ["responses", true],
        ["responses", false],
      ];
      const results = await Promise.all(
        plan.map(([shape, stream], i) =>
          ask(shape, "kiro-refusing", `Say hello, shape ${i} ${run}.`, { stream })
        )
      );
      const sent = (await received()).slice(before);
      check(
        "b) Claude stream, OpenAI Chat stream and non-stream, Responses stream and non-stream, 6 at once: every answer has text, no refusal, no content_filter, no incomplete",
        results.every(answered),
        results.map(brief).join("; ")
      );
      const lock = await refusesLocked(5_000);
      const row = (await kiroAccounts()).find((x) => x.id === refuses.id);
      check(
        "b) after them the cooldown and the account's last error are still there, and the refusing account was not asked",
        !!lock &&
          row?.lastErrorType === "request_rejected" &&
          sent.every((s) => tokenOf(s) !== REFUSES_END),
        `lock ${lock ? "yes" : "none"}, row ${row?.lastErrorType ?? "-"}, ${sent.filter((s) => tokenOf(s) === REFUSES_END).length} asks on it`
      );
    }
    // c)
    for (const stream of [false, true]) {
      const marker = `MOCK-REFUSAL-c${stream ? "s" : "n"}${run}`;
      const a = await ask("claude", "kiro-three", `Answer please. ${marker}`, { stream });
      const sent = (await received()).filter((s) => s.marker === marker);
      check(
        `c) a true refusal on kiro-three (${stream ? "stream" : "non-stream"}): HTTP 200, stop_reason refusal, stop_details.type refusal, no content, after exactly 2 Kiro requests on 2 accounts`,
        a.status === 200 &&
          a.stop === "refusal" &&
          a.details?.type === "refusal" &&
          a.blocks === 0 &&
          sent.length === 2 &&
          new Set(sent.map(tokenOf)).size === 2,
        `${brief(a)} details=${JSON.stringify(a.details)} kiro=${sent.length} on ${new Set(sent.map(tokenOf)).size} accounts`
      );
      const refusedLine = await waitForLog(
        /kiro\/claude-sonnet-5 refused on 2 accounts of this request: the request is refused; the refusal is the answer/,
        2_000
      );
      if (!stream)
        check("c) the server log says the request is refused on 2 accounts", refusedLine);
    }
    // d)
    {
      const results = [];
      for (let i = 0; i < 3; i++) {
        results.push(await ask("claude", "kiro-three", `Answer please. MOCK-REFUSAL-d${i}${run}`));
      }
      const three = ["kiro-test", "kiro-second", "kiro-third"].map((n) => byName[n]?.id);
      const locks = (await liveLockouts()).filter((l) => three.includes(l.connectionId));
      const rows = (await kiroAccounts()).filter((x) => three.includes(x.id));
      check(
        "d) 3 true refusals on kiro-three: every one refused, no lockout for any of its accounts, no lastErrorType request_rejected",
        results.every((a) => a.status === 200 && a.stop === "refusal") &&
          locks.length === 0 &&
          rows.length === 3 &&
          rows.every((x) => x.lastErrorType !== "request_rejected"),
        `${results.map(brief).join("; ")}; locks ${locks.length}; rows ${rows.map((x) => `${x.name}:${x.lastErrorType ?? "-"}`).join(" ")}`
      );
    }
    // e)
    {
      const pattern = new RegExp(
        `\\[Kiro\\] refusal content filtered on account ${refuses.id.slice(0, 8)}, request under 50k: \\d+`
      );
      check(
        "e) the server log still counts the refusing account's refusals",
        pattern.test(appLog())
      );
    }
  }
  // As the seed left them: the two accounts off, every other account without a cooldown.
  if (manage) {
    let back = true;
    for (const account of Object.values(byName)) {
      back = (await setAccount(account, !SWITCHED_OFF.includes(account.name))) && back;
    }
    const p = await claude("pong", false);
    check(
      "after the refusing-account part the two accounts are off again and the model answers",
      back && p.status === 200 && textOf(p.json) === "pong",
      `${p.status} ${p.raw.slice(0, 100)}`
    );
  }
}

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
