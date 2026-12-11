// POST /api/settings/require-login sets the first password (from this computer only) and is the
// one settings write that runs before any sign-in. When the database write fails, the answer
// carries a plain text and not the internal error, which can name files and folders of the
// machine. The normal first-password setup still works. In-process, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-require-login-error.mts
import { randomUUID } from "node:crypto";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

delete process.env.INITIAL_PASSWORD;
// The route trusts the pipeline's locality header only while the socket-stamp token exists, as in
// production (scripts/dev/peer-stamp.mjs sets it at start).
process.env.TROUTEAI_PEER_STAMP_TOKEN = randomUUID();

const { POST } = await import("../../src/app/api/settings/require-login/route.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { getSettings } = await import("../../src/lib/db/settings.ts");

const INTERNAL = "disk I/O error at /var/lib/made-up-g8/storage.sqlite";
const db = getDbInstance() as unknown as { exec: (sql: string) => void };

// The route reads this header (set by the authz pipeline) to know the caller is this computer.
const ask = (body: unknown) =>
  POST(
    new Request("http://localhost:20340/api/settings/require-login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-trouteai-peer-locality": "loopback" },
      body: JSON.stringify(body),
    })
  );

const password = "made-up-" + "first-" + "password";

db.exec(
  `CREATE TRIGGER g8_fail_password BEFORE INSERT ON key_value WHEN NEW.key = 'password' ` +
    `BEGIN SELECT RAISE(ABORT, '${INTERNAL}'); END;`
);
let res = await ask({ password });
let text = await res.text();
check("a failed settings write answers 500", res.status === 500, `status ${res.status}`);
check(
  "the answer does not carry the internal error text",
  !text.includes("made-up-g8") && !text.includes("disk I/O"),
  text.slice(0, 160)
);
db.exec("DROP TRIGGER g8_fail_password");

res = await ask({ password });
text = await res.text();
const stored = (await getSettings()) as Record<string, unknown>;
check(
  "the first password is still set from this computer",
  res.status === 200 && typeof stored.password === "string" && stored.password.length > 0,
  `status ${res.status} ${text.slice(0, 80)}`
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
