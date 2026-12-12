// The text a client reads from a caught value, and two text clean-ups of the Gemini Web reader.
//  - thrownErrorMessage(): an Error's message (never its stack), an error-like object's message,
//    a thrown primitive's text, the fallback for anything else (an object's own toString is not
//    read: it can return anything, a stack too).
//  - getKieErrorMessage() keeps its fallback for a value with no text.
//  - A Gemini Web table cell: a pipe is escaped and so is each backslash right before it, so a
//    cell cannot end early; other backslashes stay as they are.
//  - The in-page expression: its argument comes back equal after evaluation, with <, >, / and the
//    line separators written as \u escapes.
// No network, no server. Run from the repository root:
//   sh tests/checks/run.sh check-error-text-clean.mts
import vm from "node:vm";

const { thrownErrorMessage } = await import("../../open-sse/utils/error.ts");
const { getKieErrorMessage } = await import("../../open-sse/utils/kieTask.ts");
const { readGeminiDomReply, geminiDomReplyExpression, toInPageExpression } =
  await import("../../open-sse/executors/gemini-web/domReply.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// ── thrownErrorMessage ──────────────────────────────────────────────────────────────────────────
const withStack = new TypeError("bad input");
check("an Error gives its message", thrownErrorMessage(withStack) === "bad input");
check("an Error never gives its stack", !thrownErrorMessage(withStack).includes(" at "));
check(
  "an error-like object gives its message",
  thrownErrorMessage({ message: "plain words" }) === "plain words"
);
check("a thrown string gives itself", thrownErrorMessage("Database closed") === "Database closed");
check("a thrown number gives its text", thrownErrorMessage(42) === "42");
check("null gives the fallback", thrownErrorMessage(null) === "Unknown error");
check("undefined gives the fallback", thrownErrorMessage(undefined) === "Unknown error");
check("an object without a message gives the fallback", thrownErrorMessage({}) === "Unknown error");
const sneaky = { toString: () => withStack.stack ?? "x\n    at y" };
check("an object's own toString is not read", thrownErrorMessage(sneaky) === "Unknown error");
check("an empty message gives the fallback", thrownErrorMessage(new Error(""), "fb") === "fb");
check("the fallback can be empty", thrownErrorMessage({}, "") === "");
check("Kie: an Error gives its message", getKieErrorMessage(new Error("x"), "fb") === "x");
check("Kie: an empty string gives the fallback", getKieErrorMessage("", "fb") === "fb");

// ── Gemini Web table cells ──────────────────────────────────────────────────────────────────────
type FakeNode = {
  nodeType: number;
  nodeValue?: string;
  tagName?: string;
  childNodes: FakeNode[];
  children: FakeNode[];
  textContent: string;
  classList: { contains: () => boolean };
  getAttribute: (name: string) => string | null;
  querySelector: (sel: string) => FakeNode | null;
  querySelectorAll: (sel: string) => FakeNode[];
};
const text = (t: string): FakeNode =>
  ({ nodeType: 3, nodeValue: t, childNodes: [], children: [], textContent: t }) as never;
function el(tag: string, kids: FakeNode[]): FakeNode {
  const all = (n: FakeNode): FakeNode[] => n.children.flatMap((c) => [c, ...all(c)]);
  const node: FakeNode = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    childNodes: kids,
    children: kids.filter((k) => k.nodeType === 1),
    get textContent() {
      return kids.map((k) => k.textContent).join("");
    },
    classList: { contains: () => false },
    getAttribute: () => null,
    querySelector: (sel) => node.querySelectorAll(sel)[0] ?? null,
    querySelectorAll: (sel) => all(node).filter((n) => n.tagName === sel.toUpperCase()),
  };
  return node;
}
const cells = ["a|b", "a\\|b", "C:\\dir"];
const table = el("table", [
  el("tr", [el("th", [text("one")]), el("th", [text("two")]), el("th", [text("three")])]),
  el(
    "tr",
    cells.map((c) => el("td", [text(c)]))
  ),
]);
const doc = {
  querySelectorAll: (sel: string) => (sel === "model-response" ? [response] : []),
};
const response = { querySelector: (sel: string) => (sel.includes(".markdown") ? table : null) };
const wantRow = "| a\\|b | a\\\\\\|b | C:\\dir |";
const direct = readGeminiDomReply(doc as never).text;
check("a pipe in a cell is escaped, a backslash before it too", direct.includes(wantRow), direct);
check("the table keeps three columns", direct.split("\n")[0] === "| one | two | three |", direct);

// The page expression runs in a context of its own whose document is the fake one.
const inPage = vm.runInNewContext(geminiDomReplyExpression(), { document: doc }) as {
  text: string;
};
check("the in-page reader gives the same table", inPage.text === direct, inPage.text);

// A long backslash run without a pipe is read in one pass (the cell is read on every poll).
const longCell = "\\".repeat(100_000);
const longTable = el("table", [el("tr", [el("td", [text(longCell + "a")])])]);
const longDoc = {
  querySelectorAll: (sel: string) =>
    sel === "model-response"
      ? [{ querySelector: (q: string) => (q.includes(".markdown") ? longTable : null) }]
      : [],
};
const t0 = performance.now();
const longText = readGeminiDomReply(longDoc as never).text;
const longMs = performance.now() - t0;
check("a 100k backslash run is read in under 250 ms", longMs < 250, `${longMs.toFixed(0)} ms`);
check("a backslash run without a pipe stays as it is", longText.includes(longCell + "a |"));

// The same cells as the two-step rule (double the run before a pipe, then escape the pipe), on
// every string up to length 7 over a backslash, a pipe and a letter.
const twoStep = (s: string) => s.replace(/(\\*)\|/g, (_, run: string) => run + run + "\\|");
const cellOf = (s: string) => {
  const one = el("table", [el("tr", [el("td", [text(s)])])]);
  const d = {
    querySelectorAll: (sel: string) =>
      sel === "model-response"
        ? [{ querySelector: (q: string) => (q.includes(".markdown") ? one : null) }]
        : [],
  };
  return readGeminiDomReply(d as never).text;
};
let differ = "";
let words = [""];
for (let n = 1; n <= 7 && !differ; n++) {
  words = words.flatMap((w) => ["\\", "|", "a"].map((c) => w + c));
  for (const w of words) {
    const s = "x" + w + "x";
    if (cellOf(s) !== "| " + twoStep(s) + " |\n| --- |") {
      differ = s;
      break;
    }
  }
}
check("every short cell is escaped as by the two-step rule", !differ, differ);

// ── The in-page argument ────────────────────────────────────────────────────────────────────────
const arg = { s: '</script><b>\u2028\u2029 a/b \\ "q"', n: [1, 2] };
const expr = toInPageExpression((a: typeof arg) => a, arg as never);
// The wrapper's arrows hold ">", so the argument's escapes are looked for by their \u form.
check("the argument is written without < or /", !/[</\u2028\u2029]/.test(expr), expr.slice(-80));
check("> is written as its \\u escape", expr.includes("\\u003e"), expr.slice(-80));
check(
  "the argument comes back equal",
  JSON.stringify(vm.runInNewContext(expr, {})) === JSON.stringify(arg),
  expr.slice(-80)
);

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
