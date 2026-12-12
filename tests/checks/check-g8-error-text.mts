// A page shows an API error as text also when the route answers with an error object
// (`{ error: { message, ... } }`: a failed validation, a signed-out session). React throws on an
// object child and the whole page stops, so each page reads the message through
// extractApiErrorMessage. A string error stays the same text. In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-g8-error-text.mts
import fs from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Json = any;

// A password is set, so a request without a session or key is refused.
process.env.INITIAL_PASSWORD = ["check", "pass", "word"].join("-");
const { extractApiErrorMessage } = await import("../../src/shared/http/apiErrorMessage.ts");
const { errorMessageFromBody } = await import("../../src/shared/utils/fetchError.ts");
const codexImport = await import("../../src/app/api/providers/codex-auth/import/route.ts");
const codexConnect = await import("../../src/app/api/codex/connect/[token]/route.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");

const renders = (value: unknown) => {
  try {
    return { html: renderToStaticMarkup(createElement("p", null, value as never)), error: "" };
  } catch (e) {
    return { html: "", error: String((e as Error)?.message || e).slice(0, 80) };
  }
};
const post = (url: string, body: unknown) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const answer = async (res: Response) => ({ status: res.status, body: (await res.json()) as Json });

// What reaches the pages: three real answers with an error object.
const reached: Array<{ name: string; status: number; body: Json }> = [];
{
  const r = await answer(
    await codexImport.POST(
      post("http://localhost/api/providers/codex-auth/import", {
        source: { kind: "json", json: {} },
      })
    )
  );
  reached.push({ name: "signed out: the Codex import answers 401", ...r });
}
await updateSettings({ requireLogin: false });
{
  // The "Account email" field of the import modal is sent as typed.
  const r = await answer(
    await codexImport.POST(
      post("http://localhost/api/providers/codex-auth/import", {
        source: { kind: "json", json: {} },
        email: "bob",
      })
    )
  );
  reached.push({ name: "an email that is not one: the Codex import answers 400", ...r });
}
{
  const r = await answer(
    await codexConnect.POST(
      post("http://localhost/api/codex/connect/x", { access_token: "a", expires_in: 1.5 }),
      { params: Promise.resolve({ token: "x" }) }
    )
  );
  reached.push({
    name: "a token answer the schema refuses: the Codex link page answers 400",
    ...r,
  });
}
for (const r of reached) {
  const asIs = renders(r.body.error);
  check(
    `${r.name} with an error object, which React cannot render`,
    r.status >= 400 && typeof r.body.error === "object" && !!asIs.error,
    `${r.status} ${JSON.stringify(r.body.error).slice(0, 80)}; render: ${asIs.error || asIs.html}`
  );
  const text = extractApiErrorMessage(r.body, "fallback");
  const shown = renders(text);
  check(
    `${r.name}: the helper gives its message as text`,
    typeof text === "string" && text.length > 0 && text !== "fallback" && !shown.error,
    text
  );
  const other = errorMessageFromBody(r.body, "fallback");
  check(
    `${r.name}: errorMessageFromBody gives its message as text`,
    typeof other === "string" && other.length > 0 && other !== "fallback" && !renders(other).error,
    other
  );
}

// No visible change for a string error, an empty body, or a body that is not JSON.
check(
  "a string error stays the same text",
  extractApiErrorMessage({ error: "This link is invalid, already used, or expired." }, "f") ===
    "This link is invalid, already used, or expired."
);
check("no body: the page's own text", extractApiErrorMessage(null, "f") === "f");
check("an empty body: the page's own text", extractApiErrorMessage({}, "f") === "f");
check("an array body: the page's own text", extractApiErrorMessage([], "f") === "f");

// Every page that showed `data.error` from an API answer reads it through a helper now:
// extractApiErrorMessage, or errorMessageFromBody (src/shared/utils/fetchError.ts), which
// reads a string or an error object the same way.
const PAGES = [
  "src/app/connect/codex/[token]/CodexConnectClient.tsx",
  "src/app/(dashboard)/dashboard/providers/[id]/components/modals/ImportGrokCliAuthModal.tsx",
  "src/app/(dashboard)/dashboard/providers/[id]/components/modals/ImportCodexAuthModal.tsx",
  "src/shared/components/KiroAuthModal.tsx",
  "src/shared/components/CursorAuthModal.tsx",
  "src/shared/components/KiroSocialOAuthModal.tsx",
  "src/shared/components/OAuthModal.tsx",
  "src/app/(dashboard)/dashboard/logs/page.tsx",
  "src/app/(dashboard)/dashboard/audit/ComplianceTab.tsx",
  "src/app/(dashboard)/dashboard/runtime/components/ModelCooldownsCard.tsx",
];
// `data.error ||`, `json?.error ||`, `data.error?.message || data.error ||` and the like.
const RAW = /\b(data|json|body|payload)\??\.error(\?\.message)?\s*(\|\||\?\?)/g;
for (const page of PAGES) {
  const source = fs.readFileSync(page, "utf8");
  const all = source.split("\n");
  const lines = all
    .map((line, i) =>
      // OAuthModal's exchange reads an error object itself (`errorObject`) before this branch.
      line.match(RAW) && !all.slice(Math.max(0, i - 3), i).some((l) => l.includes("errorObject"))
        ? i + 1
        : 0
    )
    .filter(Boolean);
  check(
    `${page.split("/").pop()}: no API error value shown as it is`,
    lines.length === 0 &&
      (source.includes("extractApiErrorMessage") || source.includes("errorMessageFromBody")),
    lines.length ? `lines ${lines.join(", ")}` : ""
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
