// The DeepSeek web prompt builder (open-sse/executors/deepseek-web.ts messagesToPrompt) removes
// markdown images from the prompt. It did so with /!\[.*?\]\(.*?\)/g, which backtracks over a
// line of "![](" with no ")" after it: 8 000 characters of a client message blocked the server
// for seconds (each doubling of the length took about eight times as long). Each case: the same
// prompt as the old expression on edge cases and random inputs, and the long crafted message
// finishes under a bound. Run from the repository root:
//   sh tests/checks/run.sh check-w2-deepseek-images.mts
import { messagesToPrompt } from "../../open-sse/executors/deepseek-web.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const BOUND_MS = 250;
const oldStrip = (text: string) => text.replace(/!\[.*?\]\(.*?\)/g, "");
const promptOf = (text: string) => messagesToPrompt([{ role: "user", content: text }]);

const edges = [
  "Look at ![a cat](http://example.com/cat.png) here",
  "two ![a](1) and ![b](2) images",
  "![](x)",
  "![a](b](c)",
  "![a![b](c)",
  "![a)b](c)",
  "!![a](b)",
  "![a]\n(b)",
  "![a](b\n)",
  "![a](\r)",
  "![a](b c)",
  "![a](b)\n![c](d)\r\n![e](f",
  "![](",
  "![](![](![](x",
  "no image ] ( ) at all",
  "[link](http://example.com) stays",
  "",
];
for (const text of edges) {
  const got = promptOf(text);
  const want = oldStrip(text.trim());
  check(`same prompt as before for ${JSON.stringify(text)}`, got === want, JSON.stringify(got));
}

// A small seeded random source, so a failure can be repeated.
let seed = 11;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const parts = ["![", "]", "(", ")", "](", "!", "[", "a", " ", "\n", "\r", "x)"];
let mismatches = 0;
let firstMismatch = "";
for (let i = 0; i < 4000; i++) {
  const text = Array.from({ length: 1 + rand(14) }, () => parts[rand(parts.length)]).join("");
  const got = promptOf(`q${text}q`);
  const want = oldStrip(`q${text}q`);
  if (got !== want) {
    mismatches++;
    if (!firstMismatch) firstMismatch = JSON.stringify(text);
  }
}
check("same prompt as before for 4000 random texts", mismatches === 0, firstMismatch);

const crafted = "![](".repeat(2000);
const start = performance.now();
const out = promptOf(crafted);
const ms = performance.now() - start;
check(
  `a message of ${crafted.length} characters of "![](" takes under ${BOUND_MS} ms`,
  ms < BOUND_MS && out === crafted,
  `${ms.toFixed(1)} ms`
);

process.exit(failed > 0 ? 1 : 0);
