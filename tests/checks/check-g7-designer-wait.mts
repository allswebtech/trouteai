// Microsoft Designer image polling: the wait between polls and the whole wait are bounded,
// whatever the request's timeout_ms / poll_interval_ms or the upstream's poll_interval say.
// A huge interval must not turn into a 1 ms loop (a timer above 2^31-1 ms fires at once),
// a huge timeout must not hold the request open past the cap, and the normal flow still works.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-designer-wait.mts
process.on("warning", () => {});

const { handleDesignerWebImageGeneration } =
  await import("../../open-sse/handlers/imageGeneration/providers/designerWeb.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const pending = (pollInterval: number) =>
  new Response(
    JSON.stringify({ polling_response: { polling_meta_data: { poll_interval: pollInterval } } }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
const ready = () =>
  new Response(JSON.stringify({ image_urls_thumbnail: [{ ImageUrl: "https://img.test/a.png" }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const run = (body: Record<string, unknown>, fetchImpl: typeof fetch) =>
  handleDesignerWebImageGeneration({
    model: "dall-e-3",
    provider: "microsoft-designer-web",
    providerConfig: { baseUrl: "https://designer.test/DallE.ashx" },
    body: { prompt: "a cat", ...body },
    credentials: { accessToken: "token-for-check" },
    fetchImpl,
  });

const within = <T,>(ms: number, p: Promise<T>) =>
  Promise.race([p, new Promise<"open">((r) => setTimeout(() => r("open"), ms).unref())]);

// 1. A huge poll interval from the request: few polls in one second, not hundreds.
{
  let polls = 0;
  const p = run({ poll_interval_ms: 1e12, timeout_ms: 1e12 }, (async () => {
    polls++;
    return pending(1e12);
  }) as typeof fetch);
  await within(1000, p);
  check(
    "a huge poll_interval_ms does not poll in a tight loop",
    polls <= 5,
    `${polls} polls in 1 s`
  );
}

// 2. An upstream that asks for a negative interval: still bounded below.
{
  let polls = 0;
  const p = run({}, (async () => {
    polls++;
    return pending(-1);
  }) as typeof fetch);
  await within(1000, p);
  check(
    "an upstream poll_interval below zero does not poll in a tight loop",
    polls <= 5,
    `${polls} polls in 1 s`
  );
}

// 3. A huge timeout from the request: the clock passing the cap ends the wait with 504.
{
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  const p = run({ timeout_ms: 1e12, poll_interval_ms: 300 }, (async () => {
    shift += 10 * 60_000; // ten minutes pass at every poll
    return pending(300);
  }) as typeof fetch);
  const outcome = await within(3000, p);
  Date.now = realNow;
  const status = outcome === "open" ? "still open" : (outcome as { status?: number }).status;
  check(
    "a huge timeout_ms is capped: the wait ends with 504",
    status === 504,
    `outcome: ${status}`
  );
}

// 4. The normal flow: one pending answer, then images.
{
  let polls = 0;
  const outcome = await within(
    5000,
    run({}, (async () => {
      polls++;
      return polls === 1 ? pending(300) : ready();
    }) as typeof fetch)
  );
  const ok =
    outcome !== "open" && (outcome as { success?: boolean }).success === true && polls === 2;
  check("a pending answer then images still succeeds", ok, `polls=${polls}`);
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
