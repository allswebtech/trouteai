// open-sse/utils/digests.ts: keyedId is HKDF-SHA-256 with the scope's key as salt and the purpose
// as info (pinned here against a separate RFC 5869 computation, because ids written to the
// database must not change by accident); contentDigest is byte for byte createHash("sha256"),
// so digests stored by earlier versions keep matching. Prints the cost of each per call.
import { createHash, createHmac, hkdfSync } from "node:crypto";
import {
  contentDigest,
  contentDigestBytes,
  keyedId,
  keyedIdBytes,
} from "../../open-sse/utils/digests.ts";

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed = true;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}
function throwsWith(run: () => unknown, kind: new (...args: never[]) => Error, words: RegExp) {
  try {
    run();
    return false;
  } catch (error) {
    return error instanceof kind && words.test((error as Error).message);
  }
}

// RFC 5869 by hand: PRK = HMAC(salt, IKM), OKM = HMAC(PRK, info || 0x01) for 32 bytes.
function rfcHkdf(material: string, salt: Buffer, info: string): Buffer {
  const prk = createHmac("sha256", salt).update(Buffer.from(material, "utf8")).digest();
  return createHmac("sha256", prk)
    .update(Buffer.concat([Buffer.from(info, "utf8"), Buffer.from([1])]))
    .digest();
}

// ── contentDigest: the SHA-256 the code used before ─────────────────────────
check(
  "contentDigest of abc is the FIPS 180-2 vector",
  contentDigest("abc") === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
);
check(
  "contentDigest of the empty text is the known vector",
  contentDigest("") === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
);
const samples = ["abc", "", "session:7f3a", "ünïcödé ✓ 東京", "x".repeat(20_000), '{"a":[1,2]}'];
for (const sample of samples) {
  const before = createHash("sha256").update(sample).digest();
  const label = sample.length > 24 ? `${sample.length} chars` : JSON.stringify(sample);
  check(
    `contentDigest hex equals createHash for ${label}`,
    contentDigest(sample) === before.toString("hex")
  );
  check(
    `contentDigest base64url equals createHash for ${label}`,
    contentDigest(sample, "base64url") === before.toString("base64url")
  );
  check(
    `contentDigestBytes equals createHash for ${label}`,
    contentDigestBytes(sample).equals(before)
  );
}
check(
  "bytes and text give the same digest",
  contentDigest(new Uint8Array(Buffer.from("ünïcödé", "utf8"))) === contentDigest("ünïcödé")
);

// ── keyedId with a caller key: the construction itself ──────────────────────
const callerSalt = Buffer.from(
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
  "hex"
);
const textInput = "sample-material-0123456789";
check(
  "keyedIdBytes is HKDF-SHA-256 with the key as salt and the purpose as info (text)",
  keyedIdBytes("unit-test", textInput, { key: callerSalt }).equals(
    rfcHkdf(textInput, callerSalt, "trouteai:keyed-id:v1:unit-test:text")
  )
);
const listInput = ["conn-1", 42, true, null, "a|b"];
check(
  "a list is its JSON array, with its own info (list)",
  keyedIdBytes("unit-test", listInput, { key: callerSalt }).equals(
    rfcHkdf(JSON.stringify(listInput), callerSalt, "trouteai:keyed-id:v1:unit-test:list")
  )
);
check(
  "keyedId is the lower-case hex of keyedIdBytes",
  keyedId("unit-test", textInput, { key: callerSalt }) ===
    keyedIdBytes("unit-test", textInput, { key: callerSalt }).toString("hex")
);
check(
  "length keeps a prefix of the full id",
  keyedId("unit-test", textInput, { key: callerSalt, length: 16 }) ===
    keyedId("unit-test", textInput, { key: callerSalt }).slice(0, 16)
);
check(
  "a string key and the same bytes give the same id",
  keyedId("unit-test", textInput, { key: "caller-salt-text" }) ===
    keyedId("unit-test", textInput, { key: Buffer.from("caller-salt-text", "utf8") })
);
check(
  "two purposes never share an id",
  keyedId("purpose-a", textInput, { key: callerSalt }) !==
    keyedId("purpose-b", textInput, { key: callerSalt })
);
check(
  "a text and a list holding it differ",
  keyedId("unit-test", '["a"]', { key: callerSalt }) !==
    keyedId("unit-test", ["a"], { key: callerSalt })
);
check(
  "list boundaries are kept",
  keyedId("unit-test", ["a", "b"], { key: callerSalt }) !==
    keyedId("unit-test", ["a,b"], { key: callerSalt }) &&
    keyedId("unit-test", ["a", "b"], { key: callerSalt }) !==
      keyedId("unit-test", ["ab"], { key: callerSalt })
);
check(
  "another key gives another id",
  keyedId("unit-test", textInput, { key: callerSalt }) !==
    keyedId("unit-test", textInput, { key: "other" })
);
check(
  "an empty input still has an id",
  /^[0-9a-f]{64}$/.test(keyedId("unit-test", "", { key: callerSalt }))
);

// ── scopes ───────────────────────────────────────────────────────────────────
const processId = keyedId("unit-test", textInput);
check("the default scope is the process key, 64 hex characters", /^[0-9a-f]{64}$/.test(processId));
check("the process key gives the same id again", keyedId("unit-test", textInput) === processId);
const shared = (globalThis as unknown as Record<symbol, unknown>)[
  Symbol.for("trouteai.keyedIdProcessKey")
];
check(
  "the process key is the one process-wide value every module copy reads",
  Buffer.isBuffer(shared) &&
    shared.length === 32 &&
    keyedId("unit-test", textInput, { key: shared }) === processId
);

const installSource = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const installSalt = (source: string) =>
  Buffer.from(hkdfSync("sha256", source, "", "trouteai:keyed-id:install-key:v1", 32));
delete process.env.API_KEY_SECRET;
check(
  "the install scope refuses to work without API_KEY_SECRET",
  throwsWith(() => keyedId("unit-test", textInput, { key: "install" }), Error, /API_KEY_SECRET/)
);
process.env.API_KEY_SECRET = "   ";
check(
  "a blank API_KEY_SECRET is refused too",
  throwsWith(() => keyedId("unit-test", textInput, { key: "install" }), Error, /API_KEY_SECRET/)
);
process.env.API_KEY_SECRET = installSource;
const installId = keyedId("unit-test", textInput, { key: "install" });
check(
  "the install key is HKDF of API_KEY_SECRET with its own label",
  installId === keyedId("unit-test", textInput, { key: installSalt(installSource) })
);
check(
  "the install scope gives the same id again",
  keyedId("unit-test", textInput, { key: "install" }) === installId
);
check("install and process ids differ", installId !== processId);
check(
  "the install id is not a value made from API_KEY_SECRET directly",
  installId !== keyedId("unit-test", textInput, { key: installSource })
);
process.env.API_KEY_SECRET = `${installSource.slice(1)}0`;
check(
  "a changed API_KEY_SECRET changes install ids",
  keyedId("unit-test", textInput, { key: "install" }) !== installId
);
process.env.API_KEY_SECRET = installSource;
check(
  "back to the first API_KEY_SECRET, the first id",
  keyedId("unit-test", textInput, { key: "install" }) === installId
);

// ── refusals ─────────────────────────────────────────────────────────────────
check(
  "length 7 is refused",
  throwsWith(() => keyedId("unit-test", "x", { length: 7 }), RangeError, /length/)
);
check(
  "length 65 is refused",
  throwsWith(() => keyedId("unit-test", "x", { length: 65 }), RangeError, /length/)
);
check(
  "a fractional length is refused",
  throwsWith(() => keyedId("unit-test", "x", { length: 12.5 }), RangeError, /length/)
);
check(
  "an empty purpose is refused",
  throwsWith(() => keyedId("", "x"), RangeError, /purpose/)
);
check(
  "an upper-case purpose is refused",
  throwsWith(() => keyedId("Api-Key", "x"), RangeError, /purpose/)
);
check(
  "an empty caller key is refused",
  throwsWith(() => keyedId("unit-test", "x", { key: "" }), RangeError, /empty/)
);
check(
  "an input that is no text and no list is refused",
  throwsWith(() => keyedId("unit-test", 42 as unknown as string), TypeError, /input/)
);
check(
  "a part that is an object is refused",
  throwsWith(() => keyedId("unit-test", [{} as unknown as string]), TypeError, /part/)
);
check(
  "a part that is NaN is refused (JSON would write null)",
  throwsWith(() => keyedId("unit-test", [Number.NaN]), TypeError, /part/)
);

// ── cost per call (information for hot paths, not a pass/fail) ─────────────
function perCallMicros(runs: number, run: () => unknown): string {
  for (let i = 0; i < 2000; i++) run();
  const start = process.hrtime.bigint();
  for (let i = 0; i < runs; i++) run();
  return (Number(process.hrtime.bigint() - start) / runs / 1000).toFixed(2);
}
const shortText = `sk-${"7".repeat(48)}`;
const longText = "y".repeat(20_000);
console.log(
  `INFO per call, ${shortText.length} chars: createHash ${perCallMicros(50_000, () => createHash("sha256").update(shortText).digest("hex"))} us, ` +
    `contentDigest ${perCallMicros(50_000, () => contentDigest(shortText))} us, ` +
    `createHmac ${perCallMicros(50_000, () => createHmac("sha256", callerSalt).update(shortText).digest("hex"))} us, ` +
    `keyedId process ${perCallMicros(50_000, () => keyedId("unit-test", shortText))} us, ` +
    `keyedId install ${perCallMicros(50_000, () => keyedId("unit-test", shortText, { key: "install" }))} us`
);
console.log(
  `INFO per call, 20000 chars: createHash ${perCallMicros(3000, () => createHash("sha256").update(longText).digest("hex"))} us, ` +
    `contentDigest ${perCallMicros(3000, () => contentDigest(longText))} us`
);
console.log(`INFO node ${process.version}`);

process.exit(failed ? 1 : 0);
