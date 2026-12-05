// Bulk-added API keys: a name that collides gets its trailing " <digits>" index replaced in
// linear time, with the same names as the old expression (`/\s+\d+$/` took quadratic time on a
// long name of spaces).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-redos-bulk.mts
const { resolveBulkNameCollisions } = await import("../../src/shared/utils/bulkApiKeyParser.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
let seed = 3;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};

// The old behaviour, written out: strip " <digits>", then take the first free "<base> <n>".
const expected = (name: string, existing: string[]) => {
  const used = new Set(existing.map((n) => n.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  const stripped = name.replace(/\s+\d+$/, "");
  const base = stripped.length > 0 ? stripped : name;
  let idx = 1;
  while (used.has(`${base} ${idx}`.toLowerCase())) idx += 1;
  return `${base} ${idx}`;
};

const parts = [" ", "\t", " ", "1", "2", "Key", "a", "١"];
const names = [
  "Key 1",
  "Key 12",
  "Key",
  " 1",
  "1",
  "Key\t3",
  "Key 1 2",
  ...Array.from({ length: 3000 }, () =>
    Array.from({ length: 1 + rand(6) }, () => parts[rand(parts.length)]).join("")
  ),
];
const diff = names.find((name) => {
  const existing = [name, `${name.replace(/\s+\d+$/, "") || name} 1`];
  const [out] = resolveBulkNameCollisions([{ name }], existing);
  return out.name !== expected(name, existing);
});
check(
  `colliding names: same result as the old expression on ${names.length} names`,
  diff === undefined,
  diff === undefined ? "" : JSON.stringify(diff)
);

const crafted = "a" + " ".repeat(40000) + "a";
const start = performance.now();
resolveBulkNameCollisions([{ name: crafted }], [crafted]);
const ms = performance.now() - start;
check("a colliding name of 40k spaces under 250 ms", ms < 250, `${ms.toFixed(1)} ms`);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
