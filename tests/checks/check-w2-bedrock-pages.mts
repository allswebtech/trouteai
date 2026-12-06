// Bedrock model discovery reads the inference profiles page by page while the answer gives a
// nextToken. An answer that kept giving one (the same token again, or a new one each time) made
// the discovery request run without end. The page loop now stops at a fixed number of pages and
// when a token comes back that was already used. In-process: the fetcher is a stub.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-bedrock-pages.mts
process.on("warning", () => {});

const { discoverBedrockNativeModels } = await import("../../open-sse/services/bedrock.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const within = <T,>(ms: number, p: Promise<T>) =>
  Promise.race([p, new Promise<"open">((r) => setTimeout(() => r("open"), ms).unref())]);
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

function fetcherWith(nextToken: (page: number) => string | null) {
  let profilePages = 0;
  const fetcher = async (url: string) => {
    if (url.includes("/foundation-models")) return json({ modelSummaries: [] });
    profilePages++;
    if (profilePages > 5000) throw new Error("too many pages");
    await new Promise((r) => setImmediate(r));
    return json({ inferenceProfileSummaries: [], nextToken: nextToken(profilePages) });
  };
  return { fetcher, pages: () => profilePages };
}

const same = fetcherWith(() => "page-token");
const sameResult = await within(
  3000,
  discoverBedrockNativeModels({ apiKey: "example", fetcher: same.fetcher })
);
check(
  "an answer that repeats its nextToken ends the page loop",
  sameResult !== "open" && same.pages() <= 2,
  `${sameResult === "open" ? "still open" : "ended"} after ${same.pages()} pages`
);

const endless = fetcherWith((page) => `token-${page}`);
const endlessResult = await within(
  3000,
  discoverBedrockNativeModels({ apiKey: "example", fetcher: endless.fetcher })
);
check(
  "an answer with a new nextToken each time stops at the page limit",
  endlessResult !== "open" && endless.pages() <= 100,
  `${endlessResult === "open" ? "still open" : "ended"} after ${endless.pages()} pages`
);

const three = fetcherWith((page) => (page < 3 ? `token-${page}` : null));
const threeResult = await within(
  3000,
  discoverBedrockNativeModels({ apiKey: "example", fetcher: three.fetcher })
);
check(
  "three real pages are all read, as before",
  threeResult !== "open" && three.pages() === 3,
  `${three.pages()} pages`
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
