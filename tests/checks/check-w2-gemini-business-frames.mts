// The Gemini Business answer reader (open-sse/executors/gemini-business.ts parseStreamResponse).
// It uses the StreamGenerate endpoint of Gemini Web, whose wrb.fr frames each carry the whole
// answer so far (open-sse/executors/gemini-web.ts parseStreamResponse says so and keeps the last
// frame). Gemini Business joined every frame, so an answer sent in three frames came out as
// "HelHello, Hello, shop" instead of "Hello, shop". Frames that carry only the new text must
// still be joined. Made-up StreamGenerate bodies only. Run from the repository root:
//   sh tests/checks/run.sh check-w2-gemini-business-frames.mts
import { parseStreamResponse } from "../../open-sse/executors/gemini-business.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// One StreamGenerate body: the guard line, then for each frame its length line and the frame.
function body(frames: string[][]): string {
  const lines = [")]}'"];
  for (const parts of frames) {
    const inner = JSON.stringify([null, null, null, null, [["rc_shop", parts]]]);
    const frame = JSON.stringify([["wrb.fr", null, inner]]);
    lines.push(String(frame.length), frame);
  }
  return lines.join("\n");
}

{
  const got = parseStreamResponse(body([["Hel"], ["Hello, "], ["Hello, shop"]]));
  check(
    "frames that each carry the answer so far give the answer once",
    got === "Hello, shop",
    JSON.stringify(got)
  );
}
{
  const got = parseStreamResponse(body([["Hello, shop"]]));
  check("one frame gives its text as before", got === "Hello, shop", JSON.stringify(got));
}
{
  const got = parseStreamResponse(body([["Hel"], ["lo, "], ["shop"]]));
  check(
    "frames that carry only new text are joined as before",
    got === "Hello, shop",
    JSON.stringify(got)
  );
}
{
  const got = parseStreamResponse(
    body([
      ["Hello, ", "shop"],
      ["Hello, ", "shop", "!"],
    ])
  );
  check("a frame of several text parts is read whole", got === "Hello, shop!", JSON.stringify(got));
}
{
  const got = parseStreamResponse(")]}'\n12\nnot a frame\n");
  check("a body without frames gives no text", got === "", JSON.stringify(got));
}

process.exit(failed > 0 ? 1 : 0);
