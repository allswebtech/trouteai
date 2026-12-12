// Check that Kiro is priced per token and that its credits (meteringEvent) stay in the answer's log
// line only: the frame reader sums them and never fails the answer; no usage, no usage-history
// column and no client of any format (Claude, OpenAI Chat, Responses) ever gets a credit or cost
// field from a Kiro answer; the cost calculator, the usage history (also for rows an earlier
// version wrote, with no stored cost) and the model list price Kiro and its alias from the pricing
// rows. Fake data only; no network.
// Run from the repository root: sh tests/checks/run.sh check-kiro-credits-cost.mts
import { KiroExecutor } from "../../open-sse/executors/kiro.ts";
import { crc32 } from "../../open-sse/executors/kiro/eventstream.ts";
import { addKiroCredits } from "../../open-sse/executors/kiroCredits.ts";
import { ensureKiroUsage, type KiroStreamState } from "../../open-sse/executors/kiro/answer.ts";
import {
  assembleKiroClaudeMessage,
  kiroLoggedUsage,
  kiroToClaudeResponse,
} from "../../open-sse/translator/response/kiro-to-claude.ts";
import { extractUsage } from "../../open-sse/utils/usageTracking.ts";
import { extractUsageFromResponse } from "../../open-sse/handlers/usageExtractor.ts";
import { parseSSEToOpenAIResponse } from "../../open-sse/handlers/sseParser.ts";
import { applyClientUsageBuffer } from "../../open-sse/handlers/chatCore/clientUsageBuffer.ts";
import { openaiToOpenAIResponsesResponse } from "../../open-sse/translator/response/openai-responses.ts";
import { initState } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import {
  isCreditMeteredProvider,
  readReportedCost,
} from "../../src/lib/usage/creditMeteredProviders.ts";
import { calculateCost, computeCostFromPricing } from "../../src/lib/usage/costCalculator.ts";
import { attachCatalogPricing } from "../../src/app/api/v1/models/catalogPricing.ts";
import { getProviderWindowCostBreakdown } from "../../src/lib/usage/providerWindowCosts.ts";
import { getDbInstance } from "../../src/lib/db/core.ts";

type Json = Record<string, unknown>;
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
// Any trace of Kiro's credits or a cost field in what a client or the usage gets.
const COST_FIELD = /provider_credits|cost_in_usd_ticks|"cost(_usd)?"|credit/;
const close = (a: number, b: number) => Math.abs(a - b) < 1e-12;

// --- the frame reader on its own (log only) ------------------------------------------------
{
  const one = addKiroCredits(undefined, { unit: "credit", unitPlural: "credits", usage: 0.5 });
  check("one frame: its credits", one === 0.5, JSON.stringify(one));
  check(
    "a nested meteringEvent payload",
    addKiroCredits(undefined, { meteringEvent: { unit: "credit", usage: 0.25 } }) === 0.25
  );
  check("frames of one answer are summed", addKiroCredits(0.5, { unit: "credit", usage: 0.25 }) === 0.75);
  check("a zero-credit frame is a measurement of 0", addKiroCredits(undefined, { unit: "credit", usage: 0 }) === 0);
  check("a frame without a unit counts as credits", addKiroCredits(1, { usage: 0.5 }) === 1.5);
  const malformed: unknown[] = [
    null,
    undefined,
    {},
    "0.5",
    { unit: "credit" },
    { unit: "credit", usage: "0.5" },
    { unit: "credit", usage: null },
    { unit: "token", usage: 3 },
    { unit: "credit", usage: Number.NaN },
    { unit: "credit", usage: Number.POSITIVE_INFINITY },
    { unit: "credit", usage: -1 },
    { meteringEvent: { unit: "credit", usage: -0.1 } },
  ];
  const bad: string[] = [];
  for (const frame of malformed) {
    try {
      if (addKiroCredits(undefined, frame) !== undefined) bad.push(JSON.stringify(frame));
      if (addKiroCredits(2, frame) !== 2) bad.push(`kept ${JSON.stringify(frame)}`);
    } catch (error) {
      bad.push(`${JSON.stringify(frame)} threw ${String(error)}`);
    }
  }
  check(
    `a malformed frame adds nothing and never throws (${malformed.length} shapes)`,
    bad.length === 0,
    bad.join("; ")
  );
  check("a huge figure is summed as it is", addKiroCredits(undefined, { unit: "credit", usage: 1e6 }) === 1e6);
}

// --- the answer's usage never carries the credits -----------------------------------------
{
  const state = { credits: 0.3 } as KiroStreamState;
  ensureKiroUsage(state, "claude-sonnet-5");
  check(
    "credits alone make no usage and no cost",
    state.usage === undefined || !COST_FIELD.test(JSON.stringify(state.usage)),
    JSON.stringify(state.usage)
  );
}

// --- the executor's answer, both writers, every client format ------------------------------
const enc = new TextEncoder();
function frame(eventType: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of [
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
const MODEL = "claude-sonnet-5";
async function answer(
  metering: unknown[],
  answerFormat?: "claude"
): Promise<{ sse: string; logged: string[] }> {
  const frames = [
    frame("assistantResponseEvent", { content: "hello" }),
    frame("metadataEvent", { stopReason: "END_TURN" }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
    ...metering.map((m) => frame("meteringEvent", m)),
  ];
  const upstream = new Response(
    new ReadableStream({
      start(c) {
        for (const f of frames) c.enqueue(f);
        c.close();
      },
    })
  );
  const logged: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const sse = await new KiroExecutor()
      .transformEventStreamToSSE(upstream, MODEL, answerFormat ? { answerFormat } : {})
      .text();
    return { sse, logged };
  } finally {
    console.log = realLog;
  }
}
const events = (sse: string): Json[] =>
  [...sse.matchAll(/^data: (.*)$/gm)].flatMap((m) => {
    try {
      return [JSON.parse(m[1]) as Json];
    } catch {
      return [];
    }
  });

const TWO = [
  { unit: "credit", unitPlural: "credits", usage: 0.1 },
  { unit: "credit", unitPlural: "credits", usage: 0.0849 },
];
const LOG_LINE = `[Kiro] ${MODEL} credits=0.1849`;
// Per-token price of the answer's usage, from Kiro's own pricing row.
const priced = async (provider: string, usage: Json | null | undefined) =>
  calculateCost(provider, MODEL, (usage || null) as never);
{
  const { sse: openai, logged } = await answer(TWO);
  check(
    "OpenAI writer: the credits are in the log line once",
    logged.filter((l) => l === LOG_LINE).length === 1,
    JSON.stringify(logged.filter((l) => l.includes("credits")))
  );
  check("OpenAI writer: no credit or cost field in the stream", !COST_FIELD.test(openai));
  const finish = events(openai).find((e) => (e.usage as Json | undefined) !== undefined);
  const pipeline = extractUsage(finish as never) as Json;
  check(
    "OpenAI stream: the billed usage has tokens and no cost field",
    Number(pipeline?.prompt_tokens) > 0 && !COST_FIELD.test(JSON.stringify(pipeline)),
    JSON.stringify(pipeline)
  );
  const body = parseSSEToOpenAIResponse(openai, MODEL) as Json | null;
  const billing = extractUsageFromResponse(body, "kiro") as Json | null;
  check(
    "OpenAI non-streaming: the body and its billed usage have no cost field",
    !COST_FIELD.test(JSON.stringify(body)) && !COST_FIELD.test(JSON.stringify(billing)),
    JSON.stringify(billing)
  );
  const reported = readReportedCost("kiro", billing);
  check(
    "the usage history stores no reported cost and no credits for a Kiro answer",
    reported.providerCostUsd === null && reported.providerCredits === null,
    JSON.stringify(reported)
  );
  const cost = await priced("kiro", pipeline);
  const byRow = computeCostFromPricing(
    { input: 3, output: 15, cached: 1.5, reasoning: 15, cache_creation: 3 },
    { prompt_tokens: pipeline?.prompt_tokens, completion_tokens: pipeline?.completion_tokens } as never,
    { provider: "kiro" }
  );
  check(
    "the answer's cost is its tokens at Kiro's per-token price",
    cost > 0 && close(cost, byRow),
    `${cost} vs ${byRow}`
  );
  check("the alias kr costs the same", close(await priced("kr", pipeline), cost));

  // A Responses-API client: the same answer translated, no credit or cost field anywhere.
  const state = initState(FORMATS.OPENAI_RESPONSES) as Json;
  const out: unknown[] = [];
  for (const chunk of events(openai)) {
    const r = openaiToOpenAIResponsesResponse(chunk, state);
    if (Array.isArray(r)) out.push(...r);
  }
  const tail = openaiToOpenAIResponsesResponse(null, state);
  if (Array.isArray(tail)) out.push(...tail);
  const responses = JSON.stringify(out);
  check(
    "Responses client: the answer has its usage and no credit or cost field",
    /"output_tokens"/.test(responses) && !COST_FIELD.test(responses),
    responses.length > 400 ? `${responses.slice(-400)}` : responses
  );

  const { sse: malformed } = await answer([{ unit: "credit", usage: "lots" }, { unit: "credit", usage: -2 }]);
  check(
    "malformed metering frames: the answer finishes as usual",
    /"finish_reason":"stop"/.test(malformed) && !/"error"/.test(malformed) && !COST_FIELD.test(malformed)
  );
}
{
  const { sse: claude, logged } = await answer(TWO, "claude");
  check(
    "Claude writer: the credits are in the log line once",
    logged.filter((l) => l === LOG_LINE).length === 1,
    JSON.stringify(logged.filter((l) => l.includes("credits")))
  );
  check("Claude writer: no credit or cost field in the stream", !COST_FIELD.test(claude));
  const delta = events(claude).find((e) => e.type === "message_delta");
  const translatorState: Json = {};
  const toClient = kiroToClaudeResponse(delta, translatorState) as Json[] | null;
  check(
    "Claude stream: neither the client's message_delta nor the logged usage has a cost field",
    !COST_FIELD.test(JSON.stringify(toClient)) &&
      !COST_FIELD.test(JSON.stringify(translatorState.usage)) &&
      Number((translatorState.usage as Json | undefined)?.output_tokens) > 0,
    `${JSON.stringify(translatorState.usage)} / ${JSON.stringify(toClient?.[0]?.usage)}`
  );
  const message = assembleKiroClaudeMessage(claude);
  const logged2 = kiroLoggedUsage(message);
  const client = JSON.parse(JSON.stringify(message)) as Json;
  applyClientUsageBuffer(client as never, {}, "claude");
  check(
    "Claude non-streaming: the Message and its billed usage have no cost field",
    !COST_FIELD.test(JSON.stringify(client)) &&
      !COST_FIELD.test(JSON.stringify(logged2)) &&
      Number((logged2.usage as Json | undefined)?.completion_tokens) > 0,
    JSON.stringify(logged2)
  );
  check(
    "kiroLoggedUsage: credits alone make no usage",
    Object.keys(kiroLoggedUsage({ usage: { provider_credits: 0.1849, cost_in_usd_ticks: 1 } })).length === 0
  );
}

// --- the cost surfaces price Kiro per token --------------------------------------------------
{
  check(
    "Kiro and its alias are not billed by credit",
    !["kiro", "kr", "KIRO", " Kr "].some((id) => isCreditMeteredProvider(id))
  );
  const tokens = { prompt_tokens: 1000, completion_tokens: 500 };
  // claude-sonnet-4.5 on Kiro: 3 USD in, 15 USD out a million tokens.
  const want = (1000 * 3 + 500 * 15) / 1e6;
  for (const provider of ["kiro", "kr"]) {
    const got = await calculateCost(provider, "claude-sonnet-4.5", tokens);
    check(`${provider}: the cost calculator prices tokens`, close(got, want), `${got} vs ${want}`);
  }

  // A row as an earlier version wrote it: tokens only, no stored cost columns.
  const db = getDbInstance();
  const at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  db.prepare(
    `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, timestamp, success, api_key_id, api_key_name)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
  ).run("kiro", "claude-sonnet-4.5", 1000, 500, at, "key-1", "one");
  const window = await getProviderWindowCostBreakdown({ provider: "kiro" });
  check(
    "the usage history prices an earlier version's Kiro row from its tokens",
    close(window.totalCostUsd, want) && window.unpricedRequests === 0,
    `${window.totalCostUsd} USD, ${window.unpricedRequests} unpriced`
  );

  // The model list shows Kiro's per-token price.
  const listed = await attachCatalogPricing(
    [{ id: "kiro/claude-sonnet-4.5", owned_by: "kiro", root: "claude-sonnet-4.5" }] as never,
    {},
    async () => ({
      kiro: { "claude-sonnet-4.5": { input: 3, output: 15, cached: 1.5, cache_creation: 3 } },
    })
  );
  const pricing = (listed[0] as Json).pricing as Json | undefined;
  check(
    "the model list shows Kiro's per-token price",
    !!pricing && Number(pricing.prompt) > 0 && Number(pricing.completion) > 0,
    JSON.stringify(pricing)
  );
}

console.log(failed ? `FAIL  ${failed} failed` : "PASS  all Kiro per-token cost cases");
if (failed) process.exit(1);
