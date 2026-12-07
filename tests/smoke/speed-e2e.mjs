// First-byte timing of the gateway against an instant stand-in upstream (mock-speed.mjs).
// For each shape (plain or streamed, small or about 100 KB) it sends SEQ requests one after
// another and then CONC at once, and prints the time to the first byte: median, average, max.
// With SPEED_ASSERT=1 it fails when twenty at once take longer than twenty single requests one
// after another would (a lock or a queue on the request path).
//
// Usage: node speed-e2e.mjs <base-url> <admin-password> <mock-url> [summary-file]
import fs from "node:fs";

const [base, password, mockUrl, summaryFile] = process.argv.slice(2);
const SEQ = Number(process.env.SPEED_SEQ ?? 10);
const CONC = Number(process.env.SPEED_CONC ?? 20);
const BURSTS = Number(process.env.SPEED_BURSTS ?? 1);
const ASSERT = process.env.SPEED_ASSERT === "1";
const MODEL = "claude-opus-mock";
const BIG = "x".repeat(100_000);

let cookie = "";
async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(base + path, {
    method,
    redirect: "manual",
    headers: {
      origin: base,
      ...(cookie ? { cookie } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, headers: res.headers };
}
function need(name, ok, detail = "") {
  if (!ok) {
    console.log(`FAIL  setup: ${name}  (${detail})`);
    process.exit(1);
  }
}

const login = await api("/api/auth/login", { method: "POST", body: { password } });
cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
need("login", login.status === 200, `status ${login.status}`);
const node = await api("/api/provider-nodes", {
  method: "POST",
  body: {
    name: "Speed Mock",
    prefix: "sm",
    type: "anthropic-compatible",
    baseUrl: mockUrl + "/v1",
  },
});
const nodeId = node.json?.node?.id;
need("node", !!nodeId, `status ${node.status}`);
const conn = await api("/api/providers", {
  method: "POST",
  body: { provider: nodeId, name: "speed", apiKey: "speed" },
});
need("connection", !!conn.json?.connection?.id, `status ${conn.status}`);
const rq = await api("/api/resilience", {
  method: "PATCH",
  body: { requestQueue: { requestsPerMinute: 100000, minTimeBetweenRequestsMs: 0 } },
});
need("raise the queue", rq.status === 200, `status ${rq.status}`);
const keyRes = await api("/api/keys", { method: "POST", body: { name: "speed-key" } });
const apiKey = keyRes.json?.key;
need("api key", !!apiKey);

async function firstByte(url, headers, payload, stream) {
  const t = performance.now();
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
  if (res.status !== 200) {
    await res.text();
    return { ms: NaN, status: res.status };
  }
  const reader = res.body.getReader();
  const first = await reader.read();
  const ms = performance.now() - t;
  // drain the rest so the connection is free
  while (!(await reader.read()).done);
  return { ms: first.done ? NaN : ms, status: res.status };
}
const gwCall = (stream, big) =>
  firstByte(
    base + "/v1/messages",
    { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    {
      model: `sm/${MODEL}`,
      stream,
      max_tokens: 20,
      messages: [{ role: "user", content: big ? BIG : "say hi" }],
    },
    stream
  );
const directCall = (stream, big) =>
  firstByte(
    mockUrl + "/v1/messages",
    { "content-type": "application/json", "x-api-key": "k" },
    {
      model: MODEL,
      stream,
      max_tokens: 20,
      messages: [{ role: "user", content: big ? BIG : "say hi" }],
    },
    stream
  );
const stats = (xs) => {
  const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return { n: 0, bad: xs.length };
  return {
    n: v.length,
    bad: xs.length - v.length,
    median: v[Math.floor(v.length / 2)],
    avg: v.reduce((a, b) => a + b, 0) / v.length,
    min: v[0],
    max: v[v.length - 1],
  };
};
const f = (x) => (x === undefined ? "-" : x.toFixed(1));

await gwCall(false, false); // the first request after start is slower: not part of the numbers
await gwCall(true, false);
const out = [];
let failed = 0;
for (const stream of [false, true]) {
  for (const big of [false, true]) {
    const shape = `${stream ? "stream" : "plain "} ${big ? "100KB" : "small"}`;
    const direct = [];
    for (let i = 0; i < SEQ; i++) direct.push((await directCall(stream, big)).ms);
    const seq = [];
    for (let i = 0; i < SEQ; i++) seq.push((await gwCall(stream, big)).ms);
    const conc = [];
    for (let b = 0; b < BURSTS; b++) {
      const burst = await Promise.all(Array.from({ length: CONC }, () => gwCall(stream, big)));
      conc.push(...burst.map((r) => r.ms));
    }
    const row = { shape, direct: stats(direct), seq: stats(seq), conc: stats(conc) };
    out.push(row);
    console.log(
      `${shape}  direct med ${f(row.direct.median)} | one by one: med ${f(row.seq.median)} avg ${f(row.seq.avg)} max ${f(row.seq.max)} | ${CONC} at once: avg ${f(row.conc.avg)} med ${f(row.conc.median)} max ${f(row.conc.max)} bad ${row.conc.bad}`
    );
    if (ASSERT) {
      // The gateway runs on one event loop, so requests that arrive together cannot finish
      // faster than one after another: CONC times the single request is the floor, set by the
      // work each request takes. What this guards is that they never take LONGER than that
      // (a lock, a queue or a write that holds the others up): the last first byte must come
      // within ASSERT_FACTOR of CONC single requests, plus a flat allowance.
      const bound = Number(process.env.ASSERT_FACTOR ?? 1.25) * CONC * row.seq.median + 100;
      // A shared CI runner can stall one burst: on 7 Dec 2026 one of about 50 CI bursts went
      // 128 ms over the factor part (max 578 at a single-request median of 18, the burst median
      // only 179), while 48 bursts on a quiet and a fully loaded 16-CPU machine stayed within
      // 1.11 of CONC single requests. A lock or a queue slows every burst, a stall only one: a
      // burst over the bound is sent again, at most twice, and the check fails only when all do.
      let conc = row.conc;
      for (let again = 0; again < 2 && !(conc.bad === 0 && conc.max <= bound); again++) {
        console.log(
          `again  ${shape}: last first byte ${f(conc.max)} > ${f(bound)}, bad ${conc.bad}`
        );
        const burst = await Promise.all(Array.from({ length: CONC }, () => gwCall(stream, big)));
        conc = stats(burst.map((r) => r.ms));
      }
      const ok = conc.bad === 0 && conc.max <= bound;
      console.log(
        `${ok ? "PASS" : "FAIL"}  ${shape}: ${CONC} at once, last first byte ${f(conc.max)} <= ${f(bound)}`
      );
      if (!ok) failed++;
    }
  }
}
if (summaryFile) fs.writeFileSync(summaryFile, JSON.stringify(out, null, 2));
process.exit(failed ? 1 : 0);
