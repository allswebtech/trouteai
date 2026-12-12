// Three answers a person reads when nothing could answer, in plain words that point at the right
// place: a combo whose targets could not be asked says whether the accounts are cooling down and
// when the first is free again (before: "all upstream accounts are inactive" for every case); a
// combo step the gateway stopped itself says that its own limit for a first answer was reached
// (before: "Model X timed out"); the answer when every account of a model refused says how many
// accounts were tried. Statuses and error types stay as they were. Fake data only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-combo-sentences.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { newComboSkipTally, noteCoolingSkip, noteOtherSkip, noFreeAccountMessage } =
  await import("../../open-sse/services/combo/skipTally.ts");
const { buildTargetTimeoutRunner } =
  await import("../../open-sse/services/combo/targetTimeoutRunner.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { handleNoCredentials } = await import("../../src/sse/handlers/chatHelpers.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const QUIET = { debug() {}, info() {}, warn() {}, error() {} };

// ---- 1. a combo that could ask none of its targets -------------------------------------------------
{
  const cooling = newComboSkipTally();
  noteCoolingSkip(cooling, 95_000);
  noteCoolingSkip(cooling, 40_200);
  noteCoolingSkip(cooling, null);
  const a = noFreeAccountMessage(cooling);
  check(
    "1. every target cooling down: the answer says so and when the first is free again (the soonest)",
    a ===
      "Service temporarily unavailable: every account for this request is cooling down after its limits; the first is free again in 41 s",
    a
  );
  const mixed = newComboSkipTally();
  noteCoolingSkip(mixed, 5_000);
  noteOtherSkip(mixed);
  const b = noFreeAccountMessage(mixed);
  check(
    "1. some cooling down, some for other reasons: both counted",
    b ===
      "Service temporarily unavailable: no account can take this request now: 1 cooling down (the first is free again in 5 s), 1 used up, switched off, not allowed for this key or without credentials",
    b
  );
  const none = newComboSkipTally();
  noteOtherSkip(none);
  check(
    '1. none cooling down: never called cooling, never "inactive"',
    !/cooling|inactive/.test(noFreeAccountMessage(none)),
    noFreeAccountMessage(none)
  );

  // Through the combo: two targets, no account available for either.
  const response = (await handleComboChat({
    body: { model: "two", stream: false, messages: [{ role: "user", content: "hi" }] },
    combo: {
      name: "two",
      strategy: "priority",
      models: ["kiro/claude-sonnet-5", "kiro/claude-opus-5.5"],
      config: { maxRetries: 0 },
    },
    handleSingleModel: (async () => new Response("{}", { status: 200 })) as never,
    isModelAvailable: async () => false,
    log: QUIET,
    settings: {},
    allCombos: [],
    signal: null,
  } as never)) as Response;
  const json = await response.json().catch(() => ({}));
  check(
    "1. through the combo: status 503 and code as before, the sentence no longer says the accounts are inactive",
    response.status === 503 &&
      json?.error?.code === "ALL_ACCOUNTS_INACTIVE" &&
      !/inactive/.test(String(json?.error?.message)) &&
      /no account can take this request now/.test(String(json?.error?.message)),
    `${response.status} ${JSON.stringify(json?.error)}`
  );
}

// ---- 2. the gateway's own per-step limit -----------------------------------------------------------
{
  const runner = buildTargetTimeoutRunner({
    handleSingleModel: (() => new Promise<Response>(() => {})) as never,
    comboTargetTimeoutMs: 2_000,
    log: QUIET as never,
  });
  const response = await runner({}, "kiro/claude-opus-5.5");
  const json = await response.json().catch(() => ({}));
  check(
    "2. a step stopped by the gateway's own limit: 524 as before, and the sentence says it was the gateway's limit of 2 seconds for a first answer, and nothing about a next step (there may be none)",
    response.status === 524 &&
      json?.error?.message ===
        "The gateway's own limit of 2 seconds for a first answer from kiro/claude-opus-5.5 was reached",
    `${response.status} ${json?.error?.message}`
  );
}

// The last (here the only) step stopped by that limit: the final answer never says that a next step
// is tried.
for (const strategy of ["priority", "round-robin"]) {
  const response = (await handleComboChat({
    body: { model: "one", stream: false, messages: [{ role: "user", content: "hi" }] },
    combo: {
      name: `one-${strategy}`,
      strategy,
      models: ["openai/fake-model-a"],
      config: { maxRetries: 0, targetTimeoutMs: 1500, comboTargetTimeoutMs: 1500, timeoutMs: 1500 },
    },
    handleSingleModel: (() => new Promise<Response>(() => {})) as never,
    isModelAvailable: async () => true,
    log: QUIET,
    settings: { comboTargetTimeoutMs: 1500 },
    allCombos: [],
    signal: null,
  } as never)) as Response;
  const text = await response.text();
  check(
    `2. ${strategy}, the only step stopped by the gateway's own limit: the final answer names that limit and does not say that a next step is tried`,
    /The gateway's own limit of \d+ seconds? for a first answer from openai\/fake-model-a was reached/.test(
      text
    ) && !/next step/.test(text),
    `${response.status} ${text.slice(0, 200)}`
  );
}

// ---- 3. every account of a model refused -----------------------------------------------------------
{
  const response = handleNoCredentials(
    {
      allRateLimited: true,
      retryAfter: new Date(Date.now() + 30_000).toISOString(),
      retryAfterHuman: "reset after 30s",
      lastError: "Too many requests, please wait before trying again.",
    },
    "conn-1",
    "kiro",
    "claude-opus-5.5",
    "Too many requests, please wait before trying again.",
    429,
    undefined, // candidate aliases
    false, // not a combo
    null, // no shadowed node
    null, // correlation id
    null, // last error code
    null, // unserved message
    3
  ) as Response;
  const json = await response.json().catch(() => ({}));
  check(
    "3. every account refused: 429 as before, and the answer says how many accounts were tried",
    response.status === 429 &&
      /; 3 accounts tried for this request/.test(String(json?.error?.message)),
    `${response.status} ${json?.error?.message}`
  );
}

if (failed) process.exitCode = 1;
