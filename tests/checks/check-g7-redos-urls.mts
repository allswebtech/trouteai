// Provider base URLs in key validation: trailing slashes and the Azure deployment chat path are
// removed in linear time with the same result as the old expressions (`/\/+$/` and
// `/\/openai\/deployments\/[^/]+\/chat\/completions.*$/i` took quadratic time on long input).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-redos-urls.mts
import fs from "node:fs";

const helpers = (await import("../../src/lib/providers/validation/urlHelpers.ts")) as Record<
  string,
  unknown
>;
const { getAwsPollyBaseUrl } =
  await import("../../src/lib/providers/validation/audioMiscProviders.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const timeMs = (fn: () => unknown) => {
  const start = performance.now();
  fn();
  return performance.now() - start;
};
const BOUND_MS = 250;
let seed = 11;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const fuzz = (parts: string[], count: number, maxParts = 8) =>
  Array.from({ length: count }, () =>
    Array.from({ length: 1 + rand(maxParts) }, () => parts[rand(parts.length)]).join("")
  );

// ── Trailing slashes ─────────────────────────────────────────────────────────
const trim = helpers.trimTrailingSlashes as ((s: string) => string) | undefined;
check("urlHelpers exports a linear trimTrailingSlashes", typeof trim === "function");
if (trim) {
  const inputs = [
    "",
    "/",
    "//",
    "a",
    "a/",
    "a//",
    "/a/",
    ...fuzz(["/", "a", "b", "\n", " "], 2000),
  ];
  const diff = inputs.find((s) => s.replace(/\/+$/, "") !== trim(s));
  check(
    `trimTrailingSlashes: same result as /\\/+$/ on ${inputs.length} inputs`,
    diff === undefined,
    diff === undefined ? "" : JSON.stringify(diff)
  );
}
{
  const crafted = "/".repeat(40000) + "x";
  const ms = timeMs(() => getAwsPollyBaseUrl({ baseUrl: crafted }, "us-east-1"));
  check(
    `AWS Polly base URL with 40k slashes under ${BOUND_MS} ms`,
    ms < BOUND_MS,
    `${ms.toFixed(1)} ms`
  );
  check(
    "AWS Polly base URL keeps its result",
    getAwsPollyBaseUrl({ baseUrl: "https://polly.test///" }, "us-east-1") ===
      "https://polly.test" &&
      getAwsPollyBaseUrl({}, "eu-west-1") === "https://polly.eu-west-1.amazonaws.com"
  );
}
{
  const source = fs.readFileSync("src/lib/providers/validation/openaiFormat.ts", "utf8");
  check(
    "openaiFormat.ts joins a custom models path without the quadratic trailing-slash expression",
    !source.includes('baseUrl.replace(/\\/+$/, "")') &&
      source.includes("trimTrailingSlashes(baseUrl)")
  );
}

// ── Azure deployment chat path ───────────────────────────────────────────────
{
  const normalize = helpers.normalizeAzureOpenAIBaseUrl as (s: string) => string;
  const old = (s: string) =>
    (helpers.normalizeBaseUrl as (s: string) => string)(s)
      .replace(/\/openai$/i, "")
      .replace(/\/openai\/deployments\/[^/]+\/chat\/completions.*$/i, "");
  const edges = [
    "https://r.openai.azure.com",
    "https://r.openai.azure.com/openai",
    "https://r.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=1",
    "https://r.openai.azure.com/OPENAI/Deployments/gpt/Chat/Completions",
    "https://r/openai/deployments//chat/completions",
    "https://r/openai/deployments/a\nb/chat/completions",
    "https://r/openai/deployments/a/chat/completions\nx",
    "https://r/openai/deployments/a/chat/completions/openai/deployments/b/chat/completions",
  ];
  const inputs = [
    ...edges,
    ...fuzz(
      ["/openai/deployments/", "/OpenAI", "/chat/completions", "a", "/", "\n", " ", "?x", "#"],
      3000
    ),
  ];
  const diff = inputs.find((s) => old(s) !== normalize(s));
  check(
    `Azure base URL: same result as the old expressions on ${inputs.length} inputs`,
    diff === undefined,
    diff === undefined ? "" : JSON.stringify(diff)
  );
  const crafted = "/openai/deployments/a/chat/completions".repeat(8000) + "\nx";
  const ms = timeMs(() => normalize(crafted));
  check(
    `Azure base URL on ${crafted.length} crafted chars under ${BOUND_MS} ms`,
    ms < BOUND_MS,
    `${ms.toFixed(1)} ms`
  );
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
