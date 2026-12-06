// Audio uploads: the multipart boundary the gateway writes cannot be guessed from the clock,
// so a form value or the audio bytes from a client cannot close a part early and add parts
// (a second model, other options) to the request the provider receives.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-audio-boundary.mts
process.on("warning", () => {});

const { buildMultipartBody } = await import("../../open-sse/handlers/audioTranscription.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// A client that knows roughly when its request is built can name the boundary of that moment.
const FIXED_NOW = 1_765_000_000_000;
const realNow = Date.now;
Date.now = () => FIXED_NOW;
const guessed = "----TRouteAIAudioBoundary" + FIXED_NOW.toString(36);

const parse = async (body: Uint8Array, contentType: string) =>
  new Response(body, { headers: { "content-type": contentType } }).formData();

const audio = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4, 5, 6, 7, 8]);

try {
  // 1. A form value that carries the guessed boundary
  {
    const injected =
      `hello\r\n--${guessed}\r\n` +
      `Content-Disposition: form-data; name="model"\r\n\r\nother-model`;
    const file = new File([audio], "clip.wav", { type: "audio/wav" });
    const { body, contentType } = await buildMultipartBody(file, {
      model: "whisper-1",
      prompt: injected,
    });
    const form = await parse(body, contentType);
    const models = form.getAll("model").map(String);
    check(
      "a form value cannot add a second model part",
      models.length === 1 && models[0] === "whisper-1",
      JSON.stringify(models)
    );
    check("the form value reaches the provider whole", form.get("prompt") === injected);
  }

  // 2. Audio bytes that carry the guessed closing boundary
  {
    const tail = new TextEncoder().encode(
      `\r\n--${guessed}\r\nContent-Disposition: form-data; name="model"\r\n\r\nother-model\r\n--${guessed}--\r\n`
    );
    const bytes = new Uint8Array(audio.length + tail.length);
    bytes.set(audio, 0);
    bytes.set(tail, audio.length);
    const file = new File([bytes], "clip.wav", { type: "audio/wav" });
    const { body, contentType } = await buildMultipartBody(file, { model: "whisper-1" });
    const form = await parse(body, contentType);
    const sent = form.get("file");
    const size = sent instanceof Blob ? sent.size : -1;
    check(
      "audio bytes cannot end the file part early",
      size === bytes.length,
      `${size} of ${bytes.length}`
    );
    check(
      "audio bytes cannot add a model part",
      form.getAll("model").length === 1,
      JSON.stringify(form.getAll("model").map(String))
    );
  }

  // 3. A plain upload still arrives with the same fields, name, type and bytes
  {
    const file = new File([audio], 'my "clip".wav', { type: "audio/wav" });
    const { body, contentType } = await buildMultipartBody(file, {
      model: "whisper-1",
      language: "de",
    });
    check(
      "content type names a boundary",
      /^multipart\/form-data; boundary=\S+$/.test(contentType)
    );
    const form = await parse(body, contentType);
    const sent = form.get("file");
    const sentBytes = sent instanceof Blob ? new Uint8Array(await sent.arrayBuffer()) : null;
    check(
      "plain upload: fields, file name, type and bytes unchanged",
      form.get("model") === "whisper-1" &&
        form.get("language") === "de" &&
        sent instanceof File &&
        sent.name === "my _clip_.wav" &&
        sent.type === "audio/wav" &&
        !!sentBytes &&
        sentBytes.length === audio.length &&
        sentBytes.every((b, i) => b === audio[i])
    );
    const media = await buildMultipartBody(file, { options: "{}" }, "media");
    const mediaForm = await parse(media.body, media.contentType);
    check("a named file field is kept", mediaForm.get("media") instanceof File);
  }
} finally {
  Date.now = realNow;
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
