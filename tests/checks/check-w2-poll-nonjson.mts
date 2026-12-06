// The device-code poll of Kiro (AWS sign-in) and Kimi Coding must turn a token answer that is not
// JSON (an HTML error page from the provider or a proxy in between) into the "invalid_response"
// poll error with the text of the answer, as the code intends, instead of throwing and ending the
// poll with a 500. A JSON answer (pending, error, tokens) gives the same result as before.
// In-process, fetch replaced after the imports, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-poll-nonjson.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { kiro } = await import("../../src/lib/oauth/providers/kiro.ts");
const { kimiCoding } = await import("../../src/lib/oauth/providers/kimi-coding.ts");
const { KIMI_CODING_CONFIG } = await import("../../src/lib/oauth/constants/oauth.ts");

// The fake token endpoint answers with whatever the case sets; every request is counted.
let answer: () => Response = () => new Response("{}", { status: 200 });
const seen: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  seen.push(String(input instanceof Request ? input.url : input));
  return answer();
}) as typeof fetch;

const html = "<html><body>502 Bad Gateway</body></html>";
const kiroExtra = {
  _clientId: "client-" + "alpha",
  _clientSecret: "secret-" + "alpha",
  _region: "us-east-1",
};

async function outcome(fn: () => Promise<unknown>) {
  try {
    return { value: (await fn()) as any, thrown: "" };
  } catch (err) {
    return { value: null, thrown: (err as Error)?.message || String(err) };
  }
}

for (const [name, poll] of [
  ["Kiro", () => kiro.pollToken({}, "device-" + "code", null, kiroExtra)],
  ["Kimi Coding", () => kimiCoding.pollToken(KIMI_CODING_CONFIG, "device-" + "code")],
] as const) {
  answer = () => new Response(html, { status: 502, headers: { "content-type": "text/html" } });
  const bad = await outcome(poll);
  check(`${name}: a non-JSON token answer does not throw`, bad.thrown === "", bad.thrown);
  check(
    `${name}: a non-JSON token answer is the invalid_response poll error with its text`,
    bad.value?.ok === false &&
      bad.value?.data?.error === "invalid_response" &&
      bad.value?.data?.error_description === html,
    JSON.stringify(bad.value)
  );

  answer = () =>
    new Response(JSON.stringify({ error: "authorization_pending" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  const pending = await outcome(poll);
  check(
    `${name}: a JSON pending answer is still the pending poll error`,
    pending.thrown === "" &&
      pending.value?.ok === false &&
      pending.value?.data?.error === "authorization_pending",
    pending.thrown || JSON.stringify(pending.value)
  );
}

// Kiro tokens: a JSON success answer still gives the tokens and the client of the device step.
answer = () =>
  new Response(
    JSON.stringify({
      accessToken: "access-" + "value",
      refreshToken: "refresh-" + "value",
      expiresIn: 3600,
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
const ok = await outcome(() => kiro.pollToken({}, "device-" + "code", null, kiroExtra));
check(
  "Kiro: a JSON token answer gives the tokens and the device step client",
  ok.value?.ok === true &&
    ok.value?.data?.access_token === "access-" + "value" &&
    ok.value?.data?.refresh_token === "refresh-" + "value" &&
    ok.value?.data?._clientId === kiroExtra._clientId &&
    ok.value?.data?._region === "us-east-1",
  ok.thrown || JSON.stringify(ok.value)
);
check(
  "every request went to the fake token endpoint",
  seen.length === 5 && seen.every((u) => u.startsWith("https://")),
  seen.join(" ")
);

process.exit(failed ? 1 : 0);
