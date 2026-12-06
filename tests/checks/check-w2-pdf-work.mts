// A PDF in a request is read on the event loop (open-sse/utils/pdfText.ts), so reading it has
// to stay inside the work time limit however the file is built: a file of a few kilobytes must
// not keep the gateway busy for seconds. Each case below is a small file made to hit one slow
// spot; a plain file is read as before. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-pdf-work.mts
import { deflateSync } from "node:zlib";
import { extractPdfPageImages, extractPdfText } from "../../open-sse/utils/pdfText.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

/** The work limit of the reader is 1.5 s; the rest is room for a loaded machine. */
const LIMIT_MS = 3500;

/** A PDF of the given objects, numbered from 1 (the catalog first), as base64. */
const pdfOf = (objects: Array<string | Buffer>): string => {
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  objects.forEach((o, i) => {
    parts.push(Buffer.from(`${i + 1} 0 obj\n`, "latin1"));
    parts.push(typeof o === "string" ? Buffer.from(o, "latin1") : o);
    parts.push(Buffer.from("\nendobj\n", "latin1"));
  });
  parts.push(Buffer.from("trailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1"));
  return Buffer.concat(parts).toString("base64");
};
const streamOf = (dict: string, data: Buffer): Buffer =>
  Buffer.concat([
    Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, "latin1"),
    data,
    Buffer.from("\nendstream", "latin1"),
  ]);
const flate = (data: string, dict = ""): Buffer =>
  streamOf(`${dict} /Filter /FlateDecode`, deflateSync(Buffer.from(data, "latin1"), { level: 9 }));
const plain = (data: string): Buffer => streamOf("", Buffer.from(data, "latin1"));
/** Catalog, page tree and one page (objects 1-3); the page's content is object 4. */
const onePage = (resources: string, contents = "4 0 R") => [
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  `<< /Type /Page /Parent 2 0 R /Contents ${contents} /Resources ${resources} >>`,
];
const FONT_F1 = "<< /Font << /F1 5 0 R >> >>";
const HELLO = "BT /F1 12 Tf (Hello world) Tj ET";
const timed = <T,>(run: () => T): { value: T; ms: number } => {
  const t0 = Date.now();
  const value = run();
  return { value, ms: Date.now() - t0 };
};

// A plain file with a ToUnicode map (single codes, a range, an array range) reads as before.
{
  const cmap =
    "begincmap\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n" +
    "1 beginbfchar\n<01> <0048>\nendbfchar\n" +
    "2 beginbfrange\n<02> <03> <0065>\n<04> <05> [<006C> <006F>]\nendbfrange\nendcmap";
  const { value } = timed(() =>
    extractPdfText(
      pdfOf([
        ...onePage(FONT_F1),
        plain("BT /F1 12 Tf <0102030405> Tj ET"),
        "<< /Type /Font /Subtype /Type1 /ToUnicode 6 0 R >>",
        flate(cmap),
      ])
    )
  );
  check("a plain ToUnicode map reads as before", value?.text === "Heflo", JSON.stringify(value));
}

// ToUnicode ranges that all cover the same 65536 codes: the map never grows past its entry
// limit, so a limit on the map's size never stops the writing.
{
  const cmap = `begincmap\nbeginbfrange\n${"<0000> <FFFF> <0041>\n".repeat(3000)}endbfrange\nendcmap`;
  const b64 = pdfOf([
    ...onePage(FONT_F1),
    plain(HELLO),
    "<< /Type /Font /Subtype /Type1 /ToUnicode 6 0 R >>",
    flate(cmap),
  ]);
  const { value, ms } = timed(() => extractPdfText(b64));
  check(
    `ToUnicode ranges that overlap: read inside the time limit (${Buffer.from(b64, "base64").length} bytes)`,
    ms < LIMIT_MS && value?.pages === 1 && value.text.length === 5,
    `${ms} ms ${JSON.stringify(value?.text)}`
  );
}

// A ToUnicode stream of block openings that never close: each opening was searched to the end.
{
  const cmap = `begincmap\n${"beginbfchar ".repeat(80000)}endcmap`;
  const b64 = pdfOf([
    ...onePage(FONT_F1),
    plain(HELLO),
    "<< /Type /Font /Subtype /Type1 /ToUnicode 6 0 R >>",
    flate(cmap),
  ]);
  const { value, ms } = timed(() => extractPdfText(b64));
  check(
    `ToUnicode blocks without an end: read inside the time limit (${Buffer.from(b64, "base64").length} bytes)`,
    ms < LIMIT_MS && value?.text === "Hello world",
    `${ms} ms ${JSON.stringify(value?.text)}`
  );
}

// A range block of array ranges that never close: each one was searched to the block's end.
{
  const cmap = `begincmap\nbeginbfrange\n${"<0><0>[".repeat(30000)}\nendbfrange\nendcmap`;
  const b64 = pdfOf([
    ...onePage(FONT_F1),
    plain(HELLO),
    "<< /Type /Font /Subtype /Type1 /ToUnicode 6 0 R >>",
    flate(cmap),
  ]);
  const { value, ms } = timed(() => extractPdfText(b64));
  check(
    `ToUnicode array ranges without an end: read inside the time limit (${Buffer.from(b64, "base64").length} bytes)`,
    ms < LIMIT_MS && value?.text === "Hello world",
    `${ms} ms ${JSON.stringify(value?.text)}`
  );
}

// A CID font's width ranges that all cover the same codes (as the ToUnicode ranges above).
{
  const b64 = pdfOf([
    ...onePage(FONT_F1),
    plain(HELLO),
    "<< /Type /Font /Subtype /Type0 /DescendantFonts [6 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType2 /W 7 0 R >>",
    `[${"0 69998 500 ".repeat(3000)}]`,
  ]);
  const { value, ms } = timed(() => extractPdfText(b64));
  check(
    `CID width ranges that overlap: read inside the time limit (${Buffer.from(b64, "base64").length} bytes)`,
    ms < LIMIT_MS && value?.pages === 1,
    `${ms} ms ${JSON.stringify(value?.text)}`
  );
}

// Text arrays with hex strings that never close: each one was searched to the stream's end.
{
  const b64 = pdfOf([
    ...onePage(FONT_F1),
    flate(`BT /F1 12 Tf ${"[<".repeat(200000)}`),
    "<< /Type /Font /Subtype /Type1 >>",
  ]);
  const { value, ms } = timed(() => extractPdfText(b64));
  check(
    `text arrays with unclosed hex strings: read inside the time limit (${Buffer.from(b64, "base64").length} bytes)`,
    ms < LIMIT_MS && value?.pages === 1,
    `${ms} ms ${JSON.stringify(value?.text)}`
  );
}

// One page whose content is the same 32 MB stream six times: the limit is checked inside a
// page too, not only between pages.
{
  const big = " ".repeat(32 * 1024 * 1024 - 1024);
  const b64 = pdfOf([
    ...onePage(FONT_F1, `[${"4 0 R ".repeat(6)}]`),
    flate(big),
    "<< /Type /Font /Subtype /Type1 >>",
  ]);
  const { value, ms } = timed(() => extractPdfText(b64));
  check(
    `a page of 192 MB of content: stopped at the time limit (${Buffer.from(b64, "base64").length} bytes)`,
    ms < LIMIT_MS && value?.pages === 1,
    `${ms} ms ${JSON.stringify(value?.text)}`
  );
}

// Many fonts on one page share one big ToUnicode stream: it was read again for every font.
{
  const fonts = 600;
  const names = Array.from({ length: fonts }, (_, k) => `/F${k + 1} ${k + 7} 0 R`).join(" ");
  const objects: Array<string | Buffer> = [
    ...onePage(`<< /Font << ${names} >> >>`),
    plain(HELLO),
    "<< /Type /Font /Subtype /Type1 >>",
    flate("x".repeat(32 * 1024 * 1024 - 1024)),
  ];
  for (let k = 0; k < fonts; k++)
    objects.push("<< /Type /Font /Subtype /Type1 /ToUnicode 6 0 R >>");
  const b64 = pdfOf(objects);
  const { value, ms } = timed(() => extractPdfText(b64));
  check(
    `${fonts} fonts with one big ToUnicode stream: stopped at the time limit (${Buffer.from(b64, "base64").length} bytes)`,
    ms < LIMIT_MS && value?.pages === 1,
    `${ms} ms ${JSON.stringify(value?.text)}`
  );
}

// An object stream whose offsets go back and forth (the format wants them rising): every
// second object's text ran to the end of the stream, and the page tree read each one.
{
  const count = 4000;
  const filler = "x".repeat(8 * 1024 * 1024);
  const header = Array.from(
    { length: count },
    (_, k) => `${k + 10} ${k % 2 ? filler.length : 0}`
  ).join(" ");
  const data = `${header} ${filler}`;
  const kids = Array.from({ length: count }, (_, k) => `${k + 10} 0 R`).join(" ");
  const b64 = pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [3 0 R ${kids}] /Count 1 >>`,
    `<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources ${FONT_F1} >>`,
    plain(HELLO),
    "<< /Type /Font /Subtype /Type1 >>",
    flate(data, `/Type /ObjStm /N ${count} /First ${header.length + 1}`),
  ]);
  const { value, ms } = timed(() => extractPdfText(b64));
  check(
    `an object stream with offsets out of order: read inside the time limit (${Buffer.from(b64, "base64").length} bytes)`,
    ms < LIMIT_MS && value?.text === "Hello world",
    `${ms} ms ${JSON.stringify(value?.text)}`
  );
}

// A fax image 32768 columns wide whose rows change colour at every pixel: each code looked
// for its reference element from the start of the line above.
{
  const rows = 16;
  const bits: number[] = [];
  const put = (code: string) => {
    for (const ch of code) bits.push(ch === "1" ? 1 : 0);
  };
  // Row 1: horizontal mode pairs, a white run of 1 and a black run of 1, across the line.
  for (let k = 0; k < 16384; k++) put("001000111010");
  // Every later row: vertical mode 0 at each changing element of the row above.
  for (let r = 1; r < rows; r++) for (let k = 0; k < 32768; k++) put("1");
  const data = Buffer.alloc(Math.ceil(bits.length / 8));
  bits.forEach((b, k) => {
    if (b) data[k >> 3] |= 0x80 >> (k & 7);
  });
  const b64 = pdfOf([
    ...onePage("<< /XObject << /Im1 5 0 R >> >>"),
    plain(""),
    streamOf(
      "/Type /XObject /Subtype /Image /Width 32768 /Height 16 /ColorSpace /DeviceGray " +
        "/BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 32768 /Rows 16 >>",
      data
    ),
  ]);
  const { value, ms } = timed(() => extractPdfPageImages(b64, [1]));
  check(
    `a fax image with a change at every pixel: decoded inside the time limit (${Buffer.from(b64, "base64").length} bytes)`,
    ms < LIMIT_MS && value?.images.length === 1 && value.images[0].mediaType === "image/png",
    `${ms} ms images=${value?.images.length} unreadable=${JSON.stringify(value?.unreadable)}`
  );
}

// A fax image one row high whose Rows says 65536, every row black: rows below the image's
// height were decoded and painted (and a buffer of 256 MB was made) for nothing.
{
  const bits: number[] = [];
  const put = (code: string) => {
    for (const ch of code) bits.push(ch === "1" ? 1 : 0);
  };
  // Row 1, horizontal mode: a white run of 0, a black run of 32768 (12 x 2560, 2048, 0).
  put("001");
  put("00110101");
  for (let k = 0; k < 12; k++) put("000000011111");
  put("000000010011");
  put("0000110111");
  // Every later row: vertical mode 0 twice, the same black line again.
  for (let r = 1; r < 65536; r++) put("11");
  const data = Buffer.alloc(Math.ceil(bits.length / 8));
  bits.forEach((b, k) => {
    if (b) data[k >> 3] |= 0x80 >> (k & 7);
  });
  const b64 = pdfOf([
    ...onePage("<< /XObject << /Im1 5 0 R >> >>"),
    plain(""),
    streamOf(
      "/Type /XObject /Subtype /Image /Width 32768 /Height 1 /ColorSpace /DeviceGray " +
        "/BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 32768 /Rows 65536 >>",
      data
    ),
  ]);
  const { value, ms } = timed(() => extractPdfPageImages(b64, [1]));
  check(
    `a fax image with Rows far above its Height: decoded inside the time limit (${Buffer.from(b64, "base64").length} bytes)`,
    ms < LIMIT_MS && value?.images.length === 1,
    `${ms} ms images=${value?.images.length} unreadable=${JSON.stringify(value?.unreadable)}`
  );
}

const FULL_PNG_SHA = [
  "d9df0c77",
  "7e33f0c3",
  "6d49748c",
  "26ce19de",
  "4b6d6953",
  "6f2e96ca",
  "0e8438c8",
  "5d5402f0",
].join("");
const CUT_PNG_SHA = [
  "d3f4683f",
  "3130b3eb",
  "b8c06ddf",
  "66ac53d8",
  "ce265fe0",
  "eed39737",
  "9c4d6a6d",
  "a11e283b",
].join("");

// A Flate image with a PNG predictor that says 7745 x 7745 CMYK at 16 bits but holds one row:
// the row buffer was made for the size the image says (about 480 MB), not for the data.
{
  const data = deflateSync(Buffer.alloc(4096), { level: 9 });
  const b64 = pdfOf([
    ...onePage("<< /XObject << /Im1 5 0 R >> >>"),
    plain(""),
    streamOf(
      "/Type /XObject /Subtype /Image /Width 7745 /Height 7745 /ColorSpace /DeviceCMYK " +
        "/BitsPerComponent 16 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 4 " +
        "/BitsPerComponent 16 /Columns 7745 >>",
      data
    ),
  ]);
  const before = process.memoryUsage().arrayBuffers;
  let peak = before;
  const { value, ms } = timed(() => {
    const out = extractPdfPageImages(b64, [1]);
    peak = Math.max(peak, process.memoryUsage().arrayBuffers);
    return out;
  });
  const grownMb = Math.round((peak - before) / 1048576);
  check(
    `a predictor image far larger than its data: no buffer for the declared size (${Buffer.from(b64, "base64").length} bytes)`,
    grownMb < 128 && value?.images.length === 1 && value.images[0].mediaType === "image/png",
    `${ms} ms, ${grownMb} MB more held after the read, images=${value?.images.length}`
  );
}

// The same kind of image with all its rows: the picture is the same as before the change.
{
  const width = 6;
  const height = 4;
  const rows: number[] = [];
  for (let y = 0; y < height; y++) {
    rows.push(y % 5); // filter types 0 to 4
    for (let x = 0; x < width * 3; x++) rows.push((x * 37 + y * 91) & 255);
  }
  const data = deflateSync(Buffer.from(rows));
  const b64 = pdfOf([
    ...onePage("<< /XObject << /Im1 5 0 R >> >>"),
    plain(""),
    streamOf(
      `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB ` +
        "/BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 3 " +
        `/Columns ${width} >>`,
      data
    ),
  ]);
  const short = pdfOf([
    ...onePage("<< /XObject << /Im1 5 0 R >> >>"),
    plain(""),
    streamOf(
      `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB ` +
        "/BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 3 " +
        `/Columns ${width} >>`,
      deflateSync(Buffer.from(rows.slice(0, 2 * (width * 3 + 1))))
    ),
  ]);
  const full = extractPdfPageImages(b64, [1])?.images[0];
  const cut = extractPdfPageImages(short, [1])?.images[0];
  const sha = async (text: string | undefined) =>
    text ? (await import("node:crypto")).createHash("sha256").update(text).digest("hex") : "";
  // Hashes of the PNG files the code made before this change, for these two images.
  check(
    "a full predictor image gives the same PNG as before",
    (await sha(full?.data)) === FULL_PNG_SHA,
    await sha(full?.data)
  );
  check(
    "a predictor image cut after two rows gives the same PNG as before",
    (await sha(cut?.data)) === CUT_PNG_SHA,
    await sha(cut?.data)
  );
}

// The same text arrays over 30 MB of content: each array searched the rest of the stream for a
// ">" that is not there, and the time limit is only looked at every few thousand steps.
{
  const b64 = pdfOf([
    ...onePage(FONT_F1),
    flate("[<".repeat(15 * 1024 * 1024)),
    "<< /Type /Font /Subtype /Type1 >>",
  ]);
  const { value, ms } = timed(() => extractPdfText(b64));
  check(
    `30 MB of text arrays with unclosed hex strings: stopped at the time limit (${Buffer.from(b64, "base64").length} bytes)`,
    ms < LIMIT_MS && value?.pages === 1,
    `${ms} ms ${JSON.stringify(value?.text)}`
  );
}

if (failed) process.exitCode = 1;
