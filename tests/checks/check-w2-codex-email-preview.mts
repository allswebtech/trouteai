// The Codex import window reads the account e-mail from the pasted auth file's id_token and shows
// "Detected: <e-mail>", fills the e-mail field and names bulk entries with it. The page runs in the
// browser, where `Buffer` is the bundler's buffer polyfill (buffer v5, no "base64url" encoding) or
// absent. Buffer.from(part, "base64url") threw there, the catch gave null, and no e-mail was ever
// found. The check runs the window's own function in a context without Node's Buffer.
// In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-w2-codex-email-preview.mts
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import { transformSync } from "esbuild";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const require = createRequire(import.meta.url);
const { Buffer: BrowserBuffer } = require("next/dist/compiled/buffer") as {
  Buffer: typeof Buffer;
};

// A made-up token: header, payload with a made-up e-mail, and a placeholder signature. The note
// makes the payload's base64url text carry "-" or "_", the two characters plain base64 lacks.
const email = ["someone", "example.com"].join("@");
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const payloadPart = part({ email, note: "???>>>~~~" });
const token = [part({ alg: "none" }), payloadPart, "sig"].join(".");
check("the made-up payload uses the URL-safe characters", /[-_]/.test(payloadPart), payloadPart);
check(
  "the browser buffer polyfill has no base64url encoding",
  BrowserBuffer.isEncoding("base64url") === false
);

// The window's own function, types removed, run with the Buffer the page gets.
const PAGE =
  "src/app/(dashboard)/dashboard/providers/[id]/components/modals/ImportCodexAuthModal.tsx";
const source = fs.readFileSync(PAGE, "utf8");
const start = source.indexOf("function extractEmailFromJwtLocal(");
const end = source.indexOf("\n}\n", start);
check("ImportCodexAuthModal.tsx has extractEmailFromJwtLocal", start >= 0 && end > start);
const fn = transformSync(source.slice(start, end + 2), { loader: "ts" }).code;
const run = (globals: Record<string, unknown>) =>
  vm.runInNewContext(`${fn}\nextractEmailFromJwtLocal(token);`, {
    token,
    atob,
    TextDecoder,
    ...globals,
  }) as unknown;

check("with Node's Buffer the e-mail is found", run({ Buffer }) === email, String(run({ Buffer })));
const withPolyfill = run({ Buffer: BrowserBuffer });
check(
  "with the browser buffer polyfill the e-mail is found",
  withPolyfill === email,
  String(withPolyfill)
);
const withoutBuffer = run({});
check("with no Buffer at all the e-mail is found", withoutBuffer === email, String(withoutBuffer));
check(
  "a token that is not three parts still gives no e-mail",
  vm.runInNewContext(`${fn}\nextractEmailFromJwtLocal("not-a-token");`, { atob, TextDecoder }) ===
    null
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
