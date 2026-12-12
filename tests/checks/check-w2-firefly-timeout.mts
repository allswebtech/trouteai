// Adobe Firefly image generation: the wait a request names (timeout_ms) stays inside the same
// bound as the other media task polls (open-sse/utils/pollBounds.ts, 30 minutes). Before, a huge
// timeout_ms kept the request open and polling Adobe for as long as the job stayed pending.
// A job that finishes inside the wait still answers with its image URL.
// In-process, fake upstream; the clock is moved forward instead of waited for.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-firefly-timeout.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const write = (line: string) => process.stdout.write(line + "\n");

// The Firefly session id is keyed with the install key, which the server's start makes from
// API_KEY_SECRET; this check calls the handler directly, without that start.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";

const { handleAdobeFireflyImageGeneration } =
  await import("../../open-sse/handlers/imageGeneration/providers/adobeFirefly.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The poll waits 3 s between polls; the check does not.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
  realSetTimeout(fn, ms === 3000 ? 0 : ms, ...rest)) as typeof setTimeout;

const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

// A user access token in the shape the client accepts, built at run time.
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = [
  part({ alg: "none" }),
  part({ user_id: "check-user" + "@AdobeID", type: "access_token" }),
  "s".repeat(48),
].join(".");

const IMAGE_URL = "https://media.example/out/presigned-a.png";

function fakeAdobe(opts: { jumpAfterPolls: number | null; finishAfterPolls: number }) {
  const state = { polls: 0 };
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if ((init?.method || "GET").toUpperCase() === "POST") {
      return json({ links: { result: { href: "https://jobs.example/jobs/result/job-1" } } });
    }
    state.polls++;
    if (opts.jumpAfterPolls !== null && state.polls === opts.jumpAfterPolls) {
      clockOffset += 31 * 60_000;
    }
    if (state.polls >= opts.finishAfterPolls) {
      return json({ status: "COMPLETED", outputs: [{ image: { presignedUrl: IMAGE_URL } }] });
    }
    return json({ status: "RUNNING" });
  }) as typeof fetch;
  return { state, fetchImpl };
}

const generate = (fetchImpl: typeof fetch, timeoutMs: unknown) =>
  handleAdobeFireflyImageGeneration({
    model: "nano-banana",
    provider: "adobe-firefly",
    body: { prompt: "a red square", timeout_ms: timeoutMs },
    credentials: { apiKey: token },
    log: null,
    fetchImpl,
  }) as Promise<{ success: boolean; status?: number; data?: { data?: Array<{ url?: string }> } }>;

try {
  {
    // The job stays pending; 31 minutes pass after the second poll.
    clockOffset = 0;
    const { state, fetchImpl } = fakeAdobe({ jumpAfterPolls: 2, finishAfterPolls: 12 });
    const result = await generate(fetchImpl, 1e12);
    check(
      "a huge timeout_ms ends as timed out once 30 minutes have passed",
      result.success === false && result.status === 504,
      `success=${result.success} status=${result.status} polls=${state.polls}`
    );
    check("no poll is sent after the 30 minutes", state.polls <= 2, `polls=${state.polls}`);
  }

  {
    clockOffset = 0;
    const { state, fetchImpl } = fakeAdobe({ jumpAfterPolls: null, finishAfterPolls: 3 });
    const result = await generate(fetchImpl, 1e12);
    check(
      "a job that finishes inside the wait still answers with its image",
      result.success === true && result.data?.data?.[0]?.url === IMAGE_URL,
      `success=${result.success} polls=${state.polls}`
    );
  }

  {
    clockOffset = 0;
    const { fetchImpl } = fakeAdobe({ jumpAfterPolls: null, finishAfterPolls: 2 });
    const result = await generate(fetchImpl, undefined);
    check(
      "a request without timeout_ms still answers with its image",
      result.success === true && result.data?.data?.[0]?.url === IMAGE_URL,
      `success=${result.success}`
    );
  }
} finally {
  globalThis.setTimeout = realSetTimeout;
  Date.now = realNow;
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
