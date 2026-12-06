// RTK code-block comment stripping (stripCode). The output with the installed TypeScript 6
// stays byte for byte the same on a set of fixed inputs, and a `typescript` package without
// the parser API (TypeScript 7 answers `require("typescript")` with its version only) is
// treated like a missing one: the code is left as it is and one warning is printed, instead
// of stripCode throwing and the whole RTK step of the request being dropped.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-code-strip.mts
const { stripCode, __setTypeScriptModuleLoaderForTests } =
  await import("../../open-sse/services/compression/engines/rtk/codeStripper.ts");
const { processRtkText } = await import("../../open-sse/services/compression/engines/rtk/index.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const warnings: string[] = [];
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(" "));
};

const run = (text: string, language: string, options: Record<string, unknown>) => {
  try {
    return JSON.stringify(stripCode(text, language as never, options));
  } catch (error) {
    return `threw ${(error as Error)?.constructor?.name}: ${(error as Error)?.message}`;
  }
};

const fn = "/** Adds. */\nfunction add(a: number, b: number) {\n  /* inner */\n  return a + b;\n}";
const fixtures: Array<[string, string, string, Record<string, unknown>, string]> = [
  [
    "line comment removed",
    "const a = 1; // note\nconst b = 2;",
    "typescript",
    { removeComments: true },
    '{"text":"const a = 1;\\nconst b = 2;","strippedLines":0,"language":"typescript"}',
  ],
  [
    "docstring kept, inner comment removed",
    fn,
    "typescript",
    { removeComments: true, preserveDocstrings: true },
    '{"text":"/** Adds. */\\nfunction add(a: number, b: number) {\\n  return a + b;\\n}","strippedLines":1,"language":"typescript"}',
  ],
  [
    "docstring and inner comment removed",
    fn,
    "typescript",
    { removeComments: true, preserveDocstrings: false },
    '{"text":"function add(a: number, b: number) {\\n  return a + b;\\n}","strippedLines":2,"language":"typescript"}',
  ],
  [
    "string, regex and template kept",
    'const url = "http://example.com"; // site\nconst re = /\\/\\/x/g;\nconst t = `a // b`;',
    "javascript",
    { removeComments: true },
    '{"text":"const url = \\"http://example.com\\";\\nconst re = /\\\\/\\\\/x/g;\\nconst t = `a // b`;","strippedLines":0,"language":"javascript"}',
  ],
  [
    "JSX left untouched",
    "const v = <div>{/* keep */}</div>; // tail",
    "javascript",
    { removeComments: true },
    '{"text":"const v = <div>{/* keep */}</div>; // tail","strippedLines":0,"language":"javascript"}',
  ],
  [
    "comments kept when removal is off",
    "const a = 1; // note\n\n\nconst b = 2;   ",
    "typescript",
    {},
    '{"text":"const a = 1; // note\\nconst b = 2;","strippedLines":2,"language":"typescript"}',
  ],
  [
    "python not parsed",
    "# note\ndef f():\n    return 1",
    "python",
    { removeComments: true },
    '{"text":"# note\\ndef f():\\n    return 1","strippedLines":0,"language":"python"}',
  ],
];
for (const [name, text, language, options, expected] of fixtures) {
  const got = run(text, language, options);
  check(`TypeScript 6: ${name}`, got === expected, got === expected ? "" : got);
}

const input = "const a = 1; // note\n\nconst b = 2;";
const untouched =
  '{"text":"const a = 1; // note\\nconst b = 2;","strippedLines":1,"language":"typescript"}';

// The module TypeScript 7.0.2 gives to require("typescript"): its version and nothing else.
__setTypeScriptModuleLoaderForTests(
  () => ({ version: "7.0.2", versionMajorMinor: "7.0" }) as never
);
const first = run(input, "typescript", { removeComments: true });
const second = run(input, "typescript", { removeComments: true });
check("module without parser API: code left as it is", first === untouched, first);
check("module without parser API: same on the next call", second === untouched, second);
check(
  "module without parser API: one warning that names the version",
  warnings.length === 1 && warnings[0].includes("7.0.2") && warnings[0].includes("no parser API"),
  JSON.stringify(warnings)
);
// The RTK step that calls stripCode for fenced code blocks (comment removal switched on).
let rtk: string;
try {
  rtk = processRtkText("Here:\n```ts\nconst a = 1; // note\n\nconst b = 2;\n```\n", {
    config: { applyToCodeBlocks: true, stripCodeComments: true },
  }).text;
} catch (error) {
  rtk = `threw ${(error as Error)?.constructor?.name}: ${(error as Error)?.message}`;
}
check(
  "RTK code-block step with a module without parser API: comments kept, no throw",
  rtk.includes("```ts\nconst a = 1; // note\nconst b = 2;\n```"),
  rtk
);

// No typescript at all: the same answer and the warning text as before.
warnings.length = 0;
__setTypeScriptModuleLoaderForTests(() => null);
const missing = run(input, "typescript", { removeComments: true });
check("module missing: code left as it is", missing === untouched, missing);
check(
  "module missing: the warning says it is not installed",
  warnings.length === 1 &&
    warnings[0] ===
      "[compression/rtk] optional dependency 'typescript' is not installed; " +
        "skipping AST-based code-comment stripping (compression still works). " +
        "Install 'typescript' to re-enable it.",
  JSON.stringify(warnings)
);

// Back to the installed TypeScript: comments are removed again, and no warning.
warnings.length = 0;
__setTypeScriptModuleLoaderForTests(null);
const restored = run(input, "typescript", { removeComments: true });
check(
  "installed TypeScript after the seam is reset: comment removed",
  restored === '{"text":"const a = 1;\\nconst b = 2;","strippedLines":1,"language":"typescript"}',
  restored
);
check("installed TypeScript: no warning", warnings.length === 0, JSON.stringify(warnings));

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
