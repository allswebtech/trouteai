// The watsonx base address helper accepts a pasted endpoint address (chat, completions,
// embeddings or models) and cuts the endpoint part off it. When a query or a fragment followed
// the endpoint part, it stayed, and the chat address sent upstream got the chat path twice
// (.../v1/chat/completions/chat/completions). Addresses without a query keep their answers.
// No network.
import {
  WATSONX_DEFAULT_BASE_URL,
  buildWatsonxChatUrl,
  buildWatsonxModelsUrl,
} from "../../open-sse/config/watsonx.ts";

function check(ok: boolean, label: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
}
function same(got: unknown, want: unknown, label: string) {
  check(
    got === want,
    `${label}${got === want ? "" : ` (got ${String(got)}, want ${String(want)})`}`
  );
}

const WX = "https://wx.example.test/ml/gateway/v1";
for (const pasted of [
  `${WX}/chat/completions?project_id=p1`,
  `${WX}/models?x=1`,
  `${WX}/embeddings#top`,
]) {
  same(buildWatsonxChatUrl(pasted), `${WX}/chat/completions`, `watsonx chat address of ${pasted}`);
  same(buildWatsonxModelsUrl(pasted), `${WX}/models`, `watsonx models address of ${pasted}`);
}

// Answers that must not change.
same(buildWatsonxChatUrl(null), `${WATSONX_DEFAULT_BASE_URL}/chat/completions`, "watsonx default");
same(
  buildWatsonxChatUrl(`${WX}/chat/completions`),
  `${WX}/chat/completions`,
  "watsonx chat address"
);
same(buildWatsonxChatUrl(`${WX}/`), `${WX}/chat/completions`, "watsonx base with a slash");
same(buildWatsonxChatUrl(`${WX}?x=1`), `${WX}/chat/completions`, "watsonx base with a query");
same(
  buildWatsonxChatUrl("https://wx.example.test/ml/gateway"),
  `${WX}/chat/completions`,
  "watsonx gateway without v1"
);
same(buildWatsonxChatUrl("https://wx.example.test"), `${WX}/chat/completions`, "watsonx bare host");
same(
  buildWatsonxChatUrl("https://wx.example.test/custom/path"),
  "https://wx.example.test/custom/path/chat/completions",
  "watsonx custom path kept"
);

// A long run of "#" is cut at the first one, as before, and answers at once. With a line break
// after the run, the old pattern backtracked over every "#" (quadratic time).
const RUN = "#".repeat(50_000);
same(
  buildWatsonxChatUrl(`${WX}/chat/completions${RUN}`),
  `${WX}/chat/completions`,
  "watsonx long run of #"
);
{
  const t0 = performance.now();
  const got = buildWatsonxChatUrl(`${WX}${RUN}\nx`);
  const ms = performance.now() - t0;
  same(got, `${WX}/chat/completions`, "watsonx long run of # before a line break");
  check(ms < 100, `watsonx long run of # answers in under 100 ms (${ms.toFixed(1)} ms)`);
}
