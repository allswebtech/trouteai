// "Import providers from file": when the import route refuses the batch (400) or the request does
// not get through, the modal says the import failed instead of going quiet, and the press does
// not end in an unhandled error. A batch that is taken shows its result line as before.
// In-process, no server: the modal is driven by tests/checks/w2-hook-runner.mts and fetch is a stand-in.
// The runner does not draw nested components, so the check reads the result the modal hands to its
// result panel (the panel shows the counts and every error line of that result).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-import-refused.mts
import { elements, hookRunner, settle } from "./w2-hook-runner.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { ImportProvidersFromFileModal } =
  await import("../../src/app/(dashboard)/dashboard/providers/components/ImportProvidersFromFileModal.tsx");

const key = "test-" + "value";
const file = { name: "shop.csv", text: async () => `openai,shop,${key}\nopenai,alpha,${key}` };

async function importWith(fetchStub: unknown) {
  globalThis.fetch = fetchStub as never;
  let imported = 0;
  const modal = hookRunner(ImportProvidersFromFileModal, {
    isOpen: true,
    onClose: () => {},
    onImported: async () => {
      imported++;
    },
  });
  const tree = () => elements(modal.render());
  await tree().find((e) => typeof e.props.onFile === "function")!.props.onFile(file);
  const button = tree().find((e) => e.props.icon === "upload")!;
  let threw = "";
  await Promise.resolve(button.props.onClick()).catch((e: unknown) => {
    threw = String((e as Error)?.message || e);
  });
  await settle();
  const panel = tree().find((e) => e.props.result && typeof e.props.result === "object");
  const result = panel?.props.result as
    | { success: number; failed: number; errors: { message: string }[] }
    | undefined;
  const errorText = (result?.errors ?? []).map((e) => e.message).join(" | ");
  return { result, errorText, threw, imported };
}

const failedResult = (r: Awaited<ReturnType<typeof importWith>>) =>
  !!r.result && r.result.success === 0 && r.result.failed > 0 && r.result.errors.length > 0;

const answer = (status: number, body: unknown) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const refused = await importWith(
  answer(400, { error: { message: "Invalid request", details: [{ field: "entries.0.priority" }] } })
);
check("a refused batch says the import failed", failedResult(refused), JSON.stringify(refused.result));
check("the refusal names what the server said", refused.errorText.includes("Invalid request"), refused.errorText);
check("a refused batch does not count as imported", refused.imported === 0);

const offline = await importWith(async () => {
  throw new TypeError("fetch failed");
});
check("a request that does not get through ends without an unhandled error", offline.threw === "", offline.threw);
check("it says the import failed", failedResult(offline), JSON.stringify(offline.result));

const taken = await importWith(answer(200, { success: 2, failed: 0, total: 2 }));
check(
  "a batch that is taken shows its result and no failure",
  taken.result?.success === 2 && taken.result.failed === 0 && taken.result.errors.length === 0 && taken.imported === 1,
  JSON.stringify(taken.result)
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
