// The Test button of the PII settings card: the body the card sends (built by the card's own
// function) is accepted by the preview endpoint's strict schema, and the endpoint answers it:
// an ordinary pattern on a sample gives 200 with the masked text, a pattern that runs past its
// time limit gives 400 with that plain message. Before, the card sent the whole draft with its
// name and every press answered 400 "Unrecognized key".
// The card's own fetch is read from its source: it sends that function's body and nothing else.
// Run from the repository root:
//   sh tests/checks/run.sh check-pii-pattern-test-route.mts
import { readFileSync } from "node:fs";
import ts from "typescript";

for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { testPiiPatternSchema } = await import("../../src/shared/validation/schemas/piiSettings.ts");
const { piiPatternTestBody } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/piiPatternTestBody.ts");
const testRoute = await import("../../src/app/api/settings/pii/test/route.ts");
const { piiProbeBudgetMs } = await import("../../src/shared/utils/piiCustomPatterns.ts");
const { PII_WALL_CEILING_FACTOR } = await import("../../src/shared/utils/piiPatternBudget.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// The card's draft as the card holds it (its EMPTY_DRAFT shape, filled in by the owner).
const draft = (pattern: string) => ({
  name: "Employee id",
  type: "regex" as const,
  pattern,
  flags: "",
});
const ORDINARY = "\\bEMP-\\d{6}\\b";
const SLOW = "(?:z\\d|\\w1)+$";

// ── The body against the schema ──────────────────────────────────────────────
{
  const body = piiPatternTestBody(draft(ORDINARY), "id EMP-123456 ok");
  const parsed = testPiiPatternSchema.safeParse(JSON.parse(JSON.stringify(body)));
  check(
    "card: the Test button's body is accepted by the preview endpoint's schema",
    parsed.success,
    parsed.success ? "" : parsed.error.issues.map((issue) => issue.message).join("; ")
  );
  const wildcard = piiPatternTestBody({ type: "wildcard", pattern: "EMP-*" }, "EMP-1");
  check(
    "card: a wildcard draft without flags is accepted too",
    testPiiPatternSchema.safeParse(JSON.parse(JSON.stringify(wildcard))).success
  );
  // the schema is strict: the draft as it was sent before is refused, so the check above means
  // something
  check(
    "schema: the whole draft with its name is refused (the endpoint takes no name)",
    !testPiiPatternSchema.safeParse({ ...draft(ORDINARY), sampleText: "x" }).success
  );
}

// ── The card's own Test button ───────────────────────────────────────────────
// The card is not rendered here, so its source is read with the TypeScript parser: every fetch
// to the preview endpoint must send exactly the body the function above builds, and the address
// appears nowhere else. Any other form (the draft spread again, a body built elsewhere, the
// address in a variable, the function not imported from its file) fails this row.
{
  const file = "src/app/(dashboard)/dashboard/settings/components/PiiMaskingCard.tsx";
  const card = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const ADDRESS = "/api/settings/pii/test";
  const BODY = "JSON.stringify(piiPatternTestBody(draft, sample))";
  const plain = (code: string) => code.replace(/\s+/g, "");
  let addresses = 0;
  let imported = false;
  const bodies: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) && node.text === ADDRESS) addresses++;
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "./piiPatternTestBody"
    ) {
      const named = node.importClause?.namedBindings;
      imported =
        !!named &&
        ts.isNamedImports(named) &&
        named.elements.some((el) => el.name.text === "piiPatternTestBody" && !el.propertyName);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(card) === "fetch" &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      node.arguments[0].text === ADDRESS
    ) {
      const init = node.arguments[1];
      const found =
        init && ts.isObjectLiteralExpression(init)
          ? init.properties.filter((p) => !p.name || p.name.getText(card) === "body")
          : [];
      bodies.push(
        found.length === 1 && ts.isPropertyAssignment(found[0])
          ? plain(found[0].initializer.getText(card))
          : `${found.length} body or spread entries`
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(card);
  check(
    "card: its Test button sends the body piiPatternTestBody builds, nothing else",
    imported &&
      bodies.length > 0 &&
      bodies.length === addresses &&
      bodies.every((body) => body === plain(BODY)),
    `imported ${imported}, ${addresses} uses of the address, bodies ${JSON.stringify(bodies)}`
  );
}

// ── The endpoint itself ──────────────────────────────────────────────────────
await updateSettings({ requireLogin: false });
const press = async (pattern: string, sample: string) => {
  const res = await testRoute.POST(
    new Request("http://127.0.0.1/api/settings/pii/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(piiPatternTestBody(draft(pattern), sample)),
    })
  );
  return { status: res.status, body: (await res.json()) as any };
};
{
  const ok = await press(ORDINARY, "id EMP-123456 and EMP-1 ok");
  check(
    "endpoint: an ordinary pattern on a sample answers 200 with the masked text",
    ok.status === 200 &&
      ok.body.valid === true &&
      ok.body.count === 1 &&
      ok.body.preview === "id [CUSTOM_REDACTED] and EMP-1 ok",
    `${ok.status} ${JSON.stringify(ok.body).slice(0, 120)}`
  );
  const start = performance.now();
  const slow = await press(SLOW, `${"z1".repeat(40)}!`);
  const ms = performance.now() - start;
  const message = slow.body?.error?.message;
  // in time: within the ceiling the budget allows on this computer (a slow one stretches it)
  const ceilingMs = piiProbeBudgetMs() * PII_WALL_CEILING_FACTOR + 250;
  check(
    "endpoint: a slow pattern answers 400 with the plain time-limit message, in time",
    slow.status === 400 && message === "Pattern ran past its time limit" && ms < ceilingMs,
    `${slow.status} ${JSON.stringify(message)} in ${ms.toFixed(0)} ms, ceiling ${ceilingMs.toFixed(0)} ms`
  );
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
