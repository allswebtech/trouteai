// The form choices of the media example cards (Dashboard > Media providers > a provider) must be
// requests the gateway accepts. The Web fetch card offered crawl depth 3, and POST
// /api/v1/web/fetch only takes 0, 1 or 2, so Run with depth 3 always answered 400.
// In-process: the card sources and the route schema. No server.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-media-cards.mts
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { v1WebFetchSchema } from "../../src/shared/validation/schemas/apiV1.ts";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const CARDS_DIR = path.join(
  import.meta.dirname,
  "../../src/app/(dashboard)/dashboard/media-providers/components"
);
const read = (file: string) => fs.readFileSync(path.join(CARDS_DIR, file), "utf8");

const fetchCard = read("WebFetchExampleCard.tsx");
const depthMatch = /const DEPTH_OPTIONS = \[([^\]]*)\];/.exec(fetchCard);
check("WebFetchExampleCard: the depth choices are found", depthMatch !== null);
const depths = depthMatch ? depthMatch[1].split(",").map((d) => Number(d.trim())) : [];
for (const depth of depths) {
  const ok = v1WebFetchSchema.safeParse({
    url: "https://example.com",
    format: "markdown",
    depth,
  }).success;
  check(`WebFetchExampleCard: depth ${depth} is accepted by /api/v1/web/fetch`, ok);
}

// The cURL snippet hides the key until "Reveal key" is pressed. The mask pattern looked for
// "Authorization': Bearer", and buildCurl writes "-H 'Authorization: Bearer ...'", so the key was
// never hidden and the Reveal/Hide button changed nothing.
const { buildCurl } =
  await import("../../src/app/(dashboard)/dashboard/providers/utils/buildCurl.ts");
const cardSource = read("PlaygroundCard.tsx");
const maskMatch = /curlSnippet\.replace\(\/(.+)\/g, "([^"]*)"\)/.exec(cardSource);
check("PlaygroundCard: the key mask is found", maskMatch !== null);
if (maskMatch) {
  const mask = new RegExp(maskMatch[1], "g");
  const key = "sk-" + "made-up-value-1234";
  const curl = buildCurl({
    endpoint: "http://localhost:20017/api/v1/embeddings",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: { model: "m", input: "hello" },
  });
  const shown = curl.replace(mask, maskMatch[2]);
  check("PlaygroundCard: the shown cURL hides the key", !shown.includes(key), shown.split("\n")[1]);
  check(
    "PlaygroundCard: the shown cURL keeps the header name",
    shown.includes("Authorization: Bearer ")
  );
  check(
    "PlaygroundCard: the rest of the cURL is unchanged",
    shown.split("\n").slice(2).join("\n") === curl.split("\n").slice(2).join("\n")
  );
}

// The Web search card sits on one provider's page, and its request named no provider: POST
// /api/v1/search then picks any configured search provider by cost, so the card of one provider
// could answer with another one's results. The body names the page's provider, as the Web
// fetch card already does, for every provider the page lists under Web search.
const { AI_PROVIDERS } = await import("../../src/shared/constants/providers.ts");
const { resolveProviderServiceKinds } = await import("../../open-sse/config/mediaServiceKinds.ts");
const { v1SearchSchema } = await import("../../src/shared/validation/schemas/apiV1.ts");
const searchCard = read("WebSearchExampleCard.tsx");
const bodyMatch = /const buildBody = \(\) => \((\{[^}]*\})\);/.exec(searchCard);
check("WebSearchExampleCard: the request body is found", bodyMatch !== null);
const searchProviders = Object.values(
  AI_PROVIDERS as Record<string, { id: string; serviceKinds?: string[] }>
)
  .filter((p) => resolveProviderServiceKinds(p.id, p.serviceKinds).includes("webSearch"))
  .map((p) => p.id);
check("the media pages list web search providers", searchProviders.length > 0);
if (bodyMatch) {
  const buildBody = (query: string, numResults: number, providerId: string) =>
    structuredClone(
      vm.runInNewContext(`(${bodyMatch[1]})`, { query, numResults, providerId })
    ) as Record<string, unknown>;
  for (const id of searchProviders) {
    const body = buildBody("latest news", 5, id);
    check(
      `WebSearchExampleCard on ${id}: the request names ${id}`,
      body.provider === id,
      JSON.stringify(body)
    );
    check(
      `WebSearchExampleCard on ${id}: the request is accepted by /api/v1/search`,
      v1SearchSchema.safeParse(body).success
    );
  }
}

process.exit(failed ? 1 : 0);
