// Playground > API tab, endpoint "Web search" (POST /v1/search). Search has no provider, model or
// account to pick, so the tab hides those selects; the Send button sat inside the same guard and
// was hidden too, and its disabled rule asked for a model. The search request could not be sent
// at all. Send must show for search and must not wait for a model there; for the other endpoints
// the rule stays as it was (a body and a model, or a file for transcription).
// In-process: the tab source. No server.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-api-tab-search.mts
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const source = fs.readFileSync(
  path.join(
    import.meta.dirname,
    "../../src/app/(dashboard)/dashboard/playground/components/tabs/ApiTab.tsx"
  ),
  "utf8"
);

/** Index just past the bracket that closes the one opened at `open`. */
function closeOf(text: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

const send = source.indexOf('icon="send"');
check("the Send button is found", send >= 0);

const GUARD = "{!isSearchEndpoint && (";
const hiddenFor: string[] = [];
for (let at = source.indexOf(GUARD); at >= 0; at = source.indexOf(GUARD, at + 1)) {
  const end = closeOf(source, at);
  if (send > at && send < end) hiddenFor.push(`guard at offset ${at}`);
}
check(
  "the Send button is shown for the search endpoint",
  hiddenFor.length === 0,
  hiddenFor.join(", ")
);

const disabledAt = source.indexOf("disabled={", send);
const exprEnd = closeOf(source, disabledAt + "disabled=".length);
const expr = source.slice(disabledAt + "disabled={".length, exprEnd - 1);
const disabled = (
  requestBody: string,
  selectedModel: string,
  isTranscriptionEndpoint: boolean,
  isSearchEndpoint: boolean
) =>
  Boolean(
    vm.runInNewContext(expr, {
      requestBody,
      selectedModel,
      isTranscriptionEndpoint,
      isSearchEndpoint,
    })
  );

const SEARCH_BODY = JSON.stringify({ query: "latest AI developments", max_results: 5 });
check("search with its default body can be sent", disabled(SEARCH_BODY, "", false, true) === false);
check("search with an empty body cannot be sent", disabled("", "", false, true) === true);
check("chat without a model still cannot be sent", disabled("{}", "", false, false) === true);
check(
  "chat with a model and a body can be sent",
  disabled("{}", "oa/model-x", false, false) === false
);
check("transcription needs no body or model, as before", disabled("", "", true, false) === false);

process.exit(failed ? 1 : 0);
