// Adobe Firefly reference images: a URL in the client's request is downloaded through the
// outbound guard, so a client cannot make the gateway fetch a loopback, private or
// cloud-metadata address. A public address still downloads and uploads as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-firefly-fetch.mts
delete process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS;

const { resolveAdobeSourceImageIds, AdobeFireflyError } =
  await import("../../open-sse/services/adobeFireflyClient.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function makeFetch() {
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    seen.push(url);
    if (url.includes("/v2/storage/image")) {
      return new Response(JSON.stringify({ images: [{ id: "ref-image-1" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

const blocked = [
  "http://127.0.0.1:20160/secret.png",
  "http://169.254.169.254/latest/meta-data/",
  "http://10.0.0.5/internal.png",
  "http://[::1]:20161/x.png",
];

for (const url of blocked) {
  const { fetchImpl, seen } = makeFetch();
  let error: unknown = null;
  try {
    await resolveAdobeSourceImageIds({
      accessToken: "token-for-check",
      body: { image_url: url },
      fetchImpl,
    });
  } catch (err) {
    error = err;
  }
  const fetched = seen.some((u) => u.startsWith(url.slice(0, 18)));
  check(
    `a reference image at ${new URL(url).host} is refused and never requested`,
    error instanceof AdobeFireflyError && (error as { status?: number }).status === 400 && !fetched,
    `error=${error ? (error as Error).message.slice(0, 60) : "none"}, requested=${fetched}`
  );
}

{
  const { fetchImpl, seen } = makeFetch();
  let ids: string[] = [];
  let error: unknown = null;
  try {
    ids = await resolveAdobeSourceImageIds({
      accessToken: "token-for-check",
      body: { image_url: "http://203.0.113.10/picture.png" },
      fetchImpl,
    });
  } catch (err) {
    error = err;
  }
  check(
    "a reference image at a public address is downloaded and uploaded",
    !error &&
      ids.length === 1 &&
      ids[0] === "ref-image-1" &&
      seen[0] === "http://203.0.113.10/picture.png",
    error ? (error as Error).message.slice(0, 80) : `ids=${ids.join(",")}`
  );
}

{
  const { fetchImpl, seen } = makeFetch();
  const ids = await resolveAdobeSourceImageIds({
    accessToken: "token-for-check",
    body: { image: `data:image/png;base64,${PNG.toString("base64")}` },
    fetchImpl,
  });
  check(
    "an inline data URL is uploaded without any download",
    ids.length === 1 && seen.length === 1 && seen[0].includes("/v2/storage/image"),
    `requests=${seen.length}`
  );
}

if (failed) process.exitCode = 1;
