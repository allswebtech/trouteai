// Idempotency replay:
// - the calling API key is part of the replay key: two API keys sending the same Idempotency-Key,
//   model and body never get each other's answer; a retry from the same key still replays;
// - the `idempotencyWindowMs` setting (Settings, Cache) sets the replay window when saving with the
//   configured window: a short window expires, the default (unset) is 5 s, a value that is not a
//   positive number falls back to 5 s, and a huge value is held to one hour;
// - the store keeps at most 10,000 live keys, dropping the oldest first;
// - it also keeps at most 32 MiB of answers (oldest first), never keeps one answer over 4 MiB,
//   and its byte count goes back to zero when entries expire or are cleared.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-idempotency.mts
process.on("warning", () => {});

const { checkIdempotencyCache, composeIdempotencyKey } =
  await import("../../open-sse/handlers/chatCore/idempotency.ts");
const layer = await import("../../src/lib/idempotencyLayer.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const body = { model: "m", messages: [{ role: "user", content: "hi" }] };
const ask = (apiKeyId: string | null, key = "idem-1") =>
  checkIdempotencyCache({
    clientRawRequest: { headers: { "idempotency-key": key } },
    provider: "p",
    model: "m",
    body,
    effectiveServiceTier: null,
    startTime: Date.now(),
    log: null,
    apiKeyId,
  });

// ── The calling key is part of the replay key ──
{
  const a = composeIdempotencyKey({
    rawKey: "k",
    provider: "p",
    model: "m",
    messages: [],
    apiKeyId: "A",
  });
  const b = composeIdempotencyKey({
    rawKey: "k",
    provider: "p",
    model: "m",
    messages: [],
    apiKeyId: "B",
  });
  const none = composeIdempotencyKey({ rawKey: "k", provider: "p", model: "m", messages: [] });
  const nul = composeIdempotencyKey({
    rawKey: "k",
    provider: "p",
    model: "m",
    messages: [],
    apiKeyId: null,
  });
  check("two API keys get two replay keys", a !== b && a !== none);
  check("no key and a null key are the same caller", none === nul);
  check(
    "no header key means no replay key",
    composeIdempotencyKey({
      rawKey: null,
      provider: "p",
      model: "m",
      messages: [],
      apiKeyId: "A",
    }) === null
  );

  layer.clearIdempotency();
  const first = await ask("key-A");
  layer.saveIdempotency(first.idempotencyKey, { id: "answer-A" }, 200);
  const other = await ask("key-B");
  const same = await ask("key-A");
  check(
    "another API key with the same header key, model and body is not replayed",
    other.hit === null
  );
  check(
    "the same API key still replays",
    !!same.hit && (await same.hit.response.json()).id === "answer-A"
  );
}

// ── The configured window ──
{
  layer.clearIdempotency();
  check("unset window is the 5 s default", (await layer.getIdempotencyWindowMs()) === 5000);

  await updateSettings({ idempotencyWindowMs: 40 });
  check("the setting is read", (await layer.getIdempotencyWindowMs()) === 40);
  await layer.saveIdempotencyWithConfiguredWindow("w-short", { id: "x" }, 200);
  check("an entry is there right after the save", layer.checkIdempotency("w-short") !== null);
  await sleep(80);
  check("a short window expires", layer.checkIdempotency("w-short") === null);

  await updateSettings({ idempotencyWindowMs: 60_000 });
  await layer.saveIdempotencyWithConfiguredWindow("w-long", { id: "y" }, 201);
  await sleep(80);
  const kept = layer.checkIdempotency("w-long");
  check("a long window keeps the entry with its status", kept?.status === 201);
  check(
    "the stats show the configured window",
    (await layer.getIdempotencyStats()).windowMs === 60_000
  );

  await updateSettings({ idempotencyWindowMs: 10 * 60 * 60 * 1000 });
  check("a huge window is held to one hour", (await layer.getIdempotencyWindowMs()) === 3_600_000);
  for (const bad of [-5, 0, "abc", Number.NaN]) {
    await updateSettings({ idempotencyWindowMs: bad as never });
    const w = await layer.getIdempotencyWindowMs();
    check(`window ${String(bad)} falls back to 5 s`, w === 5000, String(w));
  }
  await layer.saveIdempotencyWithConfiguredWindow(null, { id: "z" }, 200);
  check("no key saves nothing", (await layer.getIdempotencyStats()).activeKeys === 1);
}

// ── Bounded store ──
{
  layer.clearIdempotency();
  for (let i = 0; i <= 10_000; i++) layer.saveIdempotency(`cap-${i}`, { i }, 200);
  const stats = await layer.getIdempotencyStats();
  check(
    "the store keeps at most 10,000 keys",
    stats.activeKeys === 10_000,
    String(stats.activeKeys)
  );
  check("the oldest key went first", layer.checkIdempotency("cap-0") === null);
  check("the newest key is there", layer.checkIdempotency("cap-10000") !== null);
  layer.saveIdempotency("cap-1", { again: true }, 200);
  layer.saveIdempotency("cap-new", {}, 200);
  check("a key saved again counts as new", layer.checkIdempotency("cap-1") !== null);
  check("the next oldest went instead", layer.checkIdempotency("cap-2") === null);
  // A save at the cap drops the oldest key and costs what a save into a nearly empty store costs:
  // nothing in it grows with the number of keys. Both are timed in this thread's CPU time, in
  // turns, so a slow or busy computer slows both alike; the median of seven turns each.
  const cpuMs = () => {
    const used = process.threadCpuUsage();
    return (used.user + used.system) / 1000;
  };
  const usPerSave = (prefix: string, n: number) => {
    const at = cpuMs();
    for (let i = 0; i < n; i++) layer.saveIdempotency(`${prefix}-${i}`, {}, 200);
    return ((cpuMs() - at) / n) * 1000;
  };
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1];
  const atCap: number[] = [];
  const nearlyEmpty: number[] = [];
  for (let turn = 0; turn < 7; turn++) {
    layer.clearIdempotency();
    for (let i = 0; i < 10_000; i++) layer.saveIdempotency(`fill-${turn}-${i}`, {}, 200);
    atCap.push(usPerSave(`cap-${turn}`, 5000));
    layer.clearIdempotency();
    for (let i = 0; i < 100; i++) layer.saveIdempotency(`few-${turn}-${i}`, {}, 200);
    nearlyEmpty.push(usPerSave(`more-${turn}`, 5000));
  }
  const ratio = median(atCap) / median(nearlyEmpty);
  check(
    "a save at the cap costs about what a save into a nearly empty store costs (under 4 times)",
    (await layer.getIdempotencyStats()).activeKeys === 5100 && ratio < 4,
    `${median(atCap).toFixed(2)} us at the cap, ${median(nearlyEmpty).toFixed(2)} us nearly empty, ${ratio.toFixed(2)} times`
  );
  layer.clearIdempotency();
}

// ── Byte budget ──
{
  layer.clearIdempotency();
  const answer = (kb: number) => ({
    id: "r",
    choices: [{ message: { role: "assistant", content: "x".repeat(kb * 1024) } }],
  });
  layer.saveIdempotency("huge", answer(5 * 1024), 200);
  check("an answer over 4 MiB is not kept", layer.checkIdempotency("huge") === null);
  check("and adds no bytes", (await layer.getIdempotencyStats()).storedBytes === 0);
  layer.saveIdempotency("swap", answer(10), 200);
  layer.saveIdempotency("swap", answer(5 * 1024), 200);
  check(
    "a key saved again with a too-large answer drops the old one",
    layer.checkIdempotency("swap") === null && (await layer.getIdempotencyStats()).storedBytes === 0
  );
  for (let i = 0; i < 12; i++) layer.saveIdempotency(`mb-${i}`, answer(3 * 1024), 200);
  const stats = await layer.getIdempotencyStats();
  check(
    "the store holds at most 32 MiB of answers",
    stats.storedBytes <= 32 * 1024 * 1024 && stats.activeKeys === 10,
    `${stats.activeKeys} keys, ${stats.storedBytes} bytes`
  );
  check(
    "the oldest answers went first",
    layer.checkIdempotency("mb-0") === null &&
      layer.checkIdempotency("mb-1") === null &&
      layer.checkIdempotency("mb-11") !== null
  );
  layer.saveIdempotency("short", answer(1), 200, 20);
  const before = (await layer.getIdempotencyStats()).storedBytes;
  await sleep(40);
  layer.checkIdempotency("short");
  check(
    "an expired entry gives its bytes back",
    (await layer.getIdempotencyStats()).storedBytes < before
  );
  layer.clearIdempotency();
  check("clear resets the byte count", (await layer.getIdempotencyStats()).storedBytes === 0);
  // Sizing an answer on save reads the lengths of its strings, it does not serialize it: a save
  // of a 200 KB answer costs about what a save of a 2 KB one costs. Both are timed in this
  // thread's CPU time, in turns, the fastest of seven each (a slow or busy computer slows both
  // alike). 150 saves of 200 KB stay under the byte cap, so nothing is dropped in either; a turn
  // is 40 of them, long enough for a CPU clock that moves in steps of a scheduler tick.
  const cpuMs = () => {
    const used = process.threadCpuUsage();
    return (used.user + used.system) / 1000;
  };
  const usPerSaveOf = (kb: number) => {
    const one = answer(kb);
    const at = cpuMs();
    for (let round = 0; round < 40; round++) {
      layer.clearIdempotency();
      for (let i = 0; i < 150; i++) layer.saveIdempotency(`size-${kb}-${i}`, one, 200);
    }
    return ((cpuMs() - at) / 6000) * 1000;
  };
  let small = Infinity;
  let large = Infinity;
  for (let turn = 0; turn < 7; turn++) {
    small = Math.min(small, usPerSaveOf(2));
    large = Math.min(large, usPerSaveOf(200));
  }
  const growth = large / small;
  check(
    "sizing an answer on save does not grow with its size (200 KB under 3 times 2 KB)",
    growth < 3,
    `${small.toFixed(2)} us for 2 KB, ${large.toFixed(2)} us for 200 KB, ${growth.toFixed(2)} times`
  );
  layer.clearIdempotency();
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
