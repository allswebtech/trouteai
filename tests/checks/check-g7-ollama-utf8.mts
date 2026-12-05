// Check that the Ollama chat stream (/api/chat) keeps a character whole when its bytes arrive in
// two or more chunks of the upstream event stream. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-ollama-utf8.mts
import { transformToOllama } from "../../open-sse/utils/ollamaTransform.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const encoder = new TextEncoder();

function sseBytes(text: string): Uint8Array {
  const chunk = { choices: [{ index: 0, delta: { content: text } }] };
  return encoder.encode(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
}

/** Split the bytes at the given offsets and send each part as its own chunk. */
function upstream(bytes: Uint8Array, cuts: number[]): Response {
  const parts: Uint8Array[] = [];
  let start = 0;
  for (const cut of [...cuts, bytes.length]) {
    parts.push(bytes.slice(start, cut));
    start = cut;
  }
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < parts.length) controller.enqueue(parts[i++]);
      else controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

async function contentOf(res: Response): Promise<string> {
  const text = await res.text();
  let content = "";
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line);
    content += parsed?.message?.content || "";
  }
  return content;
}

const cases: Array<[string, string]> = [
  ["two-byte character", "café"],
  ["three-byte character", "€ 5"],
  ["four-byte character", "ok \u{1F600}"],
];

for (const [name, text] of cases) {
  const bytes = sseBytes(text);
  // Offset of the last non-ASCII character's first byte inside the event bytes.
  const at = (() => {
    for (let k = bytes.length - 1; k >= 0; k--) {
      if (bytes[k] >= 0xc0) return k;
    }
    return -1;
  })();

  const whole = await contentOf(transformToOllama(upstream(bytes, []), "m"));
  check(`${name}, one chunk: text kept`, whole === text, JSON.stringify(whole));

  const split = await contentOf(transformToOllama(upstream(bytes, [at + 1]), "m"));
  check(`${name}, split inside the character: text kept`, split === text, JSON.stringify(split));

  const bytewise = await contentOf(
    transformToOllama(
      upstream(
        bytes,
        Array.from({ length: bytes.length - 1 }, (_, k) => k + 1)
      ),
      "m"
    )
  );
  check(`${name}, one byte per chunk: text kept`, bytewise === text, JSON.stringify(bytewise));
}

process.exit(failed ? 1 : 0);
