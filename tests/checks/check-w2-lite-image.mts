// Prompt compression, lite mode, a model that does not see: an inline image whose data
// address has no ";" (for example "data:image/svg+xml,...") becomes the short placeholder
// "[image: svg+xml]", not a placeholder that holds the whole picture.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-lite-image.mts
const { applyLiteCompression } = await import("../../open-sse/services/compression/lite.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Part = { type: string; text?: string; image_url?: { url: string } };
const svg = "data:image/svg+xml," + encodeURIComponent("<svg>" + "x".repeat(4000) + "</svg>");
const svgUtf8 = "data:image/svg+xml;utf8,<svg></svg>";
const png = "data:image/png;base64," + "QUJD".repeat(500);
const remote = "https://example.com/picture.png";
const body = (supportsVision: boolean | null) => ({
  body: {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Look." },
          { type: "image_url", image_url: { url: svg } },
          { type: "image_url", image_url: { url: png } },
          { type: "image_url", image_url: { url: svgUtf8 } },
          { type: "image_url", image_url: { url: remote } },
        ] as Part[],
      },
    ],
  },
  supportsVision,
});
const partsOf = (r: { body: Record<string, unknown> }) =>
  (r.body.messages as Array<{ content: Part[] }>)[0].content;

{
  const { body: b, supportsVision } = body(false);
  const parts = partsOf(applyLiteCompression(b, { supportsVision }));
  check(
    "an image address without a ';' becomes a short placeholder",
    parts[1]?.type === "text" && parts[1].text === "[image: svg+xml]",
    JSON.stringify((parts[1]?.text ?? "").slice(0, 60))
  );
  check(
    "a base64 image keeps the placeholder it had",
    parts[2]?.type === "text" && parts[2].text === "[image: png]",
    JSON.stringify(parts[2]?.text)
  );
  check(
    "an svg address with a ';' keeps the placeholder it had",
    parts[3]?.type === "text" && parts[3].text === "[image: svg+xml]",
    JSON.stringify(parts[3]?.text)
  );
  check("a remote image address is left as it is", parts[4]?.image_url?.url === remote);
}

{
  const { body: b, supportsVision } = body(null);
  const r = applyLiteCompression(b, { supportsVision });
  check("an unknown vision answer keeps every image", partsOf(r)[1]?.type === "image_url");
}

process.exit(failed ? 1 : 0);
