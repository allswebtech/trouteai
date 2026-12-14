// TROUTEAI_KIRO_RUNTIME_URL points Kiro's runtime calls at a local fake Kiro (tests/smoke/mock-kiro.mjs).
// The calls the gateway makes by itself went to Amazon anyway: the usage limits (after a 402,
// and for the dashboard), the model list, and the profile and model probes of a new connection.
// A test run then sent its fake tokens to Amazon. Now every one of them takes the local URL; a
// remote URL is still ignored, and without the setting the hosts are Amazon's as before.
// In process, fetch is a stand-in that records each address. Fake data only; no network.
//   sh tests/checks/run.sh check-kiro-runtime-url-background.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const print = (line: string) => process.stdout.write(line + "\n");
const { buildKiroModelsEndpoints } = await import("../../open-sse/services/kiroModels.ts");
const { getKiroUsage } = await import("../../open-sse/services/usage/kiro.ts");
const { KiroService } = await import("../../src/lib/oauth/services/kiro.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  print(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const urls: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  urls.push(String(input instanceof Request ? input.url : input));
  return new Response(JSON.stringify({ message: "stand-in" }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
}) as never;

const MOCK = "http://127.0.0.1:65530";
const PSD = {
  profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST",
  authMethod: "builder-id",
};
const EU_PSD = {
  ...PSD,
  profileArn: "arn:aws:codewhisperer:eu-central-1:000000000000:profile/TEST",
};

/** Every address the gateway's own Kiro calls use, with the setting as it is now. */
async function addresses(): Promise<string[]> {
  urls.length = 0;
  urls.push(...buildKiroModelsEndpoints("us-east-1"), ...buildKiroModelsEndpoints("eu-central-1"));
  await getKiroUsage("fake-access-token", PSD).catch(() => null);
  await getKiroUsage("fake-access-token", EU_PSD).catch(() => null);
  const service = new KiroService();
  await service.listAvailableProfiles("fake-api-key", "us-east-1").catch(() => null);
  await service.listAvailableProfiles("fake-api-key", "eu-central-1").catch(() => null);
  await service.probeApiKeyModels("fake-api-key", "us-east-1");
  return [...urls];
}
const hosts = (list: string[]) => [...new Set(list.map((u) => new URL(u).origin))].join(" ");

// 1. With the local URL set, nothing goes to Amazon.
process.env.TROUTEAI_KIRO_RUNTIME_URL = `${MOCK}/x`;
{
  const list = await addresses();
  check("1. the gateway's own Kiro calls were made", list.length >= 10, `${list.length} calls`);
  const away = list.filter((u) => new URL(u).origin !== MOCK);
  check(
    "1. every one of them goes to the local URL",
    away.length === 0,
    hosts(away) || hosts(list)
  );
  check(
    "1. the model list is asked once, not twice from the same place",
    buildKiroModelsEndpoints("eu-central-1").length === 1,
    buildKiroModelsEndpoints("eu-central-1").join(" ")
  );
}

// 2. A URL on another computer is ignored: the calls keep Amazon's hosts.
process.env.TROUTEAI_KIRO_RUNTIME_URL = "https://evil.example.com";
{
  const list = await addresses();
  const away = list.filter(
    (u) => !/^https:\/\/(codewhisperer|q)\.[a-z0-9-]+\.amazonaws\.com$/.test(new URL(u).origin)
  );
  check("2. a remote URL is never used", away.length === 0, hosts(away) || hosts(list));
}

// 3. Without the setting: the hosts are Amazon's, as before.
delete process.env.TROUTEAI_KIRO_RUNTIME_URL;
{
  const list = await addresses();
  const want = [
    "https://codewhisperer.us-east-1.amazonaws.com",
    "https://q.us-east-1.amazonaws.com",
    "https://q.eu-central-1.amazonaws.com",
  ];
  check(
    "3. without the setting the calls go to Amazon's hosts",
    hosts(list) !== "" &&
      hosts(list)
        .split(" ")
        .every((h) => want.includes(h)) &&
      want.every((h) => hosts(list).includes(h)),
    hosts(list)
  );
  check(
    "3. the model list still falls back to us-east-1 from another region",
    buildKiroModelsEndpoints("eu-central-1").join(" ") ===
      "https://q.eu-central-1.amazonaws.com/ListAvailableModels https://q.us-east-1.amazonaws.com/ListAvailableModels"
  );
}

process.exit(failed > 0 ? 1 : 0);
