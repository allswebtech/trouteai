// Prompt compression, ultra mode: the prose around a kept block (a code fence, inline code, a
// URL) keeps its spaces and line breaks at the block's edges, so a fence stays on its own line
// and a word is not glued to a URL. Prose with no kept block is pruned exactly as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-ultra-edges.mts
const { ultraCompressHeuristic } = await import("../../open-sse/services/compression/ultra.ts");
const { pruneByScore } = await import("../../open-sse/services/compression/ultraHeuristic.ts");
const { applyCompression } =
  await import("../../open-sse/services/compression/strategySelector.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const fence = "```js\nconst total = add(1, 2);\nconsole.log(total);\n```";
const text = [
  "Please look at the code below and tell me what it is doing in this case:",
  fence,
  "Then open https://example.com/docs and read the part about the flags.",
  "You can run `npm test` to check it.",
].join("\n");
const ultra = (t: string) =>
  String(ultraCompressHeuristic([{ role: "user", content: t }], {}).messages[0].content);

{
  const out = ultra(text);
  check(
    "the opening fence stays at the start of its own line",
    out.includes("\n```js\n"),
    JSON.stringify(out.slice(0, 160))
  );
  check(
    "the closing fence stays alone on its line",
    out.includes("\n```\n"),
    JSON.stringify(out.slice(out.indexOf("console"), out.indexOf("console") + 60))
  );
  check(
    "a word after a URL keeps its space",
    /https:\/\/example\.com\/docs\s/.test(out),
    JSON.stringify(out.slice(out.indexOf("https"), out.indexOf("https") + 40))
  );
  check(
    "inline code keeps the spaces around it",
    /\s`npm test`\s/.test(out),
    JSON.stringify(out.slice(out.indexOf("`npm") - 8, out.indexOf("`npm") + 20))
  );
  check("the code block itself is kept byte for byte", out.includes(fence));
  check("ultra still shortens the prose", out.length < text.length);
}

{
  const prose = "Please could you really just look at this thing for me and tell me if it is fine";
  check(
    "prose with no kept block is pruned exactly as before",
    ultra(prose) === pruneByScore(prose, 0.5, 0.3),
    JSON.stringify(ultra(prose))
  );
}

{
  const r = applyCompression(
    { messages: [{ role: "user", content: text }] },
    "ultra",
    { config: { enabled: true } as never }
  );
  const out = String((r.body.messages as Array<{ content: unknown }>)[0].content);
  check("ultra mode through applyCompression keeps the fence on its own line", out.includes("\n```js\n"));
}

process.exit(failed ? 1 : 0);
