// The auth-file ZIP import (Claude, Codex, Antigravity) has limits per file and in total. They must
// hold before an entry is unpacked: a small upload whose entry inflates to many megabytes must be
// refused without that memory ever being taken, and an entry the import ignores (not .json) is
// never unpacked. Valid archives give the same result as before. In-process, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-zip-limits.mts
import { crc32, createDeflateRaw } from "node:zlib";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { extractJsonZip } = await import("../../src/lib/oauth/utils/jsonZipExtract.ts");

type Entry = { name: string; method: 0 | 8; data: Buffer; crc: number; size: number };

const stored = (name: string, text: string): Entry => {
  const data = Buffer.from(text, "utf8");
  return { name, method: 0, data, crc: crc32(data), size: data.length };
};

// Zeros deflated chunk by chunk, so the test itself never holds the unpacked size in memory.
async function deflatedZeros(name: string, total: number): Promise<Entry> {
  const chunk = Buffer.alloc(1 << 20);
  const deflate = createDeflateRaw({ level: 9 });
  const parts: Buffer[] = [];
  deflate.on("data", (b: Buffer) => parts.push(b));
  const ended = new Promise((resolve) => deflate.on("end", resolve));
  let crc = 0;
  for (let i = 0; i < total / chunk.length; i++) {
    crc = crc32(chunk, crc);
    if (!deflate.write(chunk)) await new Promise((resolve) => deflate.once("drain", resolve));
  }
  deflate.end();
  await ended;
  return { name, method: 8, data: Buffer.concat(parts), crc, size: total };
}

function zipOf(entries: Entry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt32LE(e.crc >>> 0, 14);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(e.size, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.method, 10);
    central.writeUInt32LE(e.crc >>> 0, 16);
    central.writeUInt32LE(e.data.length, 20);
    central.writeUInt32LE(e.size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, e.data);
    centrals.push(central, name);
    offset += local.length + name.length + e.data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const MB = 1 << 20;
const peakGrowthMb = (fn: () => void) => {
  const before = process.resourceUsage().maxRSS;
  fn();
  return Math.round((process.resourceUsage().maxRSS - before) / 1024);
};
const errorOf = (fn: () => unknown) => {
  try {
    fn();
    return "";
  } catch (err) {
    return (err as Error).message;
  }
};

const good = stored("alpha.json", JSON.stringify({ claudeAiOauth: { accessToken: "a" } }));
const second = stored("folder/shop.json", JSON.stringify({ ok: true }));
const readme = stored("readme.txt", "not imported");
const ignoredBig = await deflatedZeros("cache.bin", 64 * MB);
const bigJson = await deflatedZeros("big.json", 160 * MB);

// Case 1: a valid archive gives the same entries as always.
{
  const files = extractJsonZip(zipOf([good, readme, second]));
  check(
    "a valid archive gives its .json files by base name, in order, with their text",
    JSON.stringify(files.map((f) => [f.name, f.content])) ===
      JSON.stringify([
        ["alpha.json", good.data.toString("utf8")],
        ["shop.json", second.data.toString("utf8")],
      ]),
    JSON.stringify(files.map((f) => f.name))
  );
}

// Case 2: an entry the import ignores is not unpacked (64 MB of zeros in about 64 KB).
{
  let names = "";
  const growth = peakGrowthMb(() => {
    names = extractJsonZip(zipOf([good, ignoredBig]))
      .map((f) => f.name)
      .join(",");
  });
  check("a non-.json entry is left out of the result", names === "alpha.json", names);
  check(
    "a non-.json entry is never unpacked (peak memory grows < 32 MB)",
    growth < 32,
    `${growth} MB`
  );
}

// Case 3: a .json entry over the per-file limit is refused before it is unpacked.
{
  let message = "";
  const growth = peakGrowthMb(() => {
    message = errorOf(() => extractJsonZip(zipOf([good, bigJson])));
  });
  check(
    "an oversized .json entry is refused with the per-file limit message",
    message === `ZIP entry "big.json" is ${160 * MB} bytes — exceeds 262144 byte limit per file`,
    message
  );
  check(
    "an oversized .json entry is refused before it is unpacked (peak memory grows < 32 MB)",
    growth < 32,
    `${growth} MB`
  );
}

// Case 4: the other refusals keep their messages.
{
  const many = Array.from({ length: 51 }, (_, i) => stored(`a${i}.json`, "{}"));
  check(
    "more than 50 .json files: the count message",
    errorOf(() => extractJsonZip(zipOf(many))) ===
      "ZIP archive contains 51 .json files — max allowed is 50"
  );
  check(
    "no .json file: the no-json message",
    errorOf(() => extractJsonZip(zipOf([readme]))) === "ZIP archive contains no .json files"
  );
  check(
    "an entry path with .. is refused",
    errorOf(() => extractJsonZip(zipOf([stored("../evil.json", "{}")]))).includes("is unsafe")
  );
  check(
    "a buffer that is not a ZIP: the parse message",
    errorOf(() => extractJsonZip(Buffer.from("not a zip at all, just text"))) ===
      "Could not parse ZIP archive — file may be corrupt or not a valid ZIP"
  );
}

process.exit(failed ? 1 : 0);
