// Session affinity for Claude Code: its requests carry X-Claude-Code-Session-Id. Two Claude Code
// sessions of one project start with the same CLAUDE.md / system-reminder text, so without the
// header they share the first-message hash and one key (one account, one sticky slot). With it,
// each session has its own key. An explicit session header of ours or of another client still
// comes first; a request without any header keeps the first-message hash. In-process.
// Run from the repository root:
//   sh tests/checks/run.sh check-handoff-src-claude-code-session-affinity.mts
import { createHash } from "node:crypto";
import { extractSessionAffinityKey } from "../../src/sse/services/auth.ts";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const preamble = "<system-reminder>project CLAUDE.md</system-reminder>".repeat(200);
const body = { messages: [{ role: "user", content: [{ type: "text", text: preamble }] }] };
const S1 = "0b5e3c1a-0000-4000-8000-00000000000a";
const S2 = "0b5e3c1a-0000-4000-8000-00000000000b";

const a = extractSessionAffinityKey(body, new Headers({ "X-Claude-Code-Session-Id": S1 }));
const b = extractSessionAffinityKey(body, new Headers({ "x-claude-code-session-id": S2 }));
check("session one is keyed by its id", a === `header:${S1}`, String(a));
check("session two is keyed by its id", b === `header:${S2}`, String(b));
check("two sessions with the same first message get two keys", a !== b);

const hash = `input:sha256:${createHash("sha256").update(preamble.slice(0, 4096)).digest("hex")}`;
check("without the header the first-message hash stays", extractSessionAffinityKey(body) === hash);
check(
  "an empty header is no session id",
  extractSessionAffinityKey(body, new Headers({ "x-claude-code-session-id": "  " })) === hash
);

for (const own of ["x-session-id", "x-trouteai-session", "x-codex-session-id"]) {
  const key = extractSessionAffinityKey(
    { input: "x" },
    new Headers({ [own]: "explicit-session", "x-claude-code-session-id": S1 })
  );
  check(
    `${own} still comes before Claude Code's id`,
    key === "header:explicit-session",
    String(key)
  );
}

// A plain header object (as the Node request headers are) works the same.
const plain = extractSessionAffinityKey(body, {
  get: (n: string) => (n === "x-claude-code-session-id" ? S1 : null),
});
check("a header object with get() works", plain === `header:${S1}`, String(plain));

// An odd value is never used as is: long or unusual ids are hashed.
const odd = extractSessionAffinityKey(
  body,
  new Headers({ "x-claude-code-session-id": "a b/c?" + "x".repeat(300) })
);
check(
  "an odd id is hashed",
  typeof odd === "string" && odd.startsWith("header:sha256:"),
  String(odd)
);

// The header beats the body's own session fields too, like the other session headers.
const withMeta = extractSessionAffinityKey(
  { ...body, metadata: { session_id: "meta-session" } },
  new Headers({ "x-claude-code-session-id": S1 })
);
check("the header comes before metadata.session_id", withMeta === `header:${S1}`, String(withMeta));

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
