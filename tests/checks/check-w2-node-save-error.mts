// Provider detail page of a compatible provider (/dashboard/providers/<node id>), "Edit": when the
// route refuses the new settings (here a prefix another provider already uses, answer 409), the page
// must say why. A save the route takes closes the dialog without an error. The hook is called as the
// page calls it, against the real route, in-process. No server, and no request leaves this computer.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-node-save-error.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { createProviderNode, getProviderNodeById } =
  await import("../../src/lib/db/providers/nodes.ts");
const nodeRoute = await import("../../src/app/api/provider-nodes/[id]/route.ts");
const { useNotificationStore } = await import("../../src/store/notificationStore.ts");
// The hook uses no React hook, so the check calls it as a plain function.
const { useProviderNodeActions: makeNodeActions } =
  await import("../../src/app/(dashboard)/dashboard/providers/[id]/hooks/useProviderNodeActions.ts");
await updateSettings({ requireLogin: false });

// Two compatible providers, "alpha" and "beta".
for (const name of ["alpha", "beta"]) {
  await createProviderNode({
    id: `openai-compatible-chat-${name}`,
    type: "openai-compatible",
    name,
    prefix: name,
    apiType: "chat",
    baseUrl: `https://${name}.example.com/v1`,
  });
}

// The page's fetch, answered by the real route; every answer status is kept.
const statuses: number[] = [];
globalThis.fetch = (async (input: string, init?: RequestInit) => {
  const match = /^\/api\/provider-nodes\/([^/]+)$/.exec(input);
  if (!match || init?.method !== "PUT")
    throw new Error(`unexpected fetch ${init?.method} ${input}`);
  const res = await nodeRoute.PUT(new Request(`http://localhost${input}`, init), {
    params: Promise.resolve({ id: decodeURIComponent(match[1]) }),
  });
  statuses.push(res.status);
  return res;
}) as typeof fetch;

let dialogOpen = true;
let shownNode: { name?: string } | null = null;
const t = Object.assign((key: string) => key, { has: () => false });
const { handleUpdateNode } = makeNodeActions({
  providerId: "openai-compatible-chat-beta",
  fetchConnections: async () => {},
  selectedConnection: null,
  setProviderNode: (node: { name?: string }) => {
    shownNode = node;
  },
  setShowEditNodeModal: (open: boolean) => {
    dialogOpen = open;
  },
  setShowEditModal: () => {},
  t,
});
const errorsShown = () =>
  useNotificationStore
    .getState()
    .notifications.filter((n: { type?: string }) => n.type === "error")
    .map((n: { message?: unknown }) => String(n.message));
const form = (prefix: string, name: string) => ({
  name,
  prefix,
  baseUrl: "https://beta.example.com/v1",
  chatPath: "",
  modelsPath: "",
  iconUrl: "",
  apiType: "chat",
});

// The edit dialog runs the hook's save; a save that throws is shown in the dialog with its message
// (EditCompatibleNodeModal: `await onSave(payload)` in a try, `setSaveError(error.message)`).
const thrown: string[] = [];
const saveAsTheDialog = async (data: ReturnType<typeof form>) => {
  try {
    await handleUpdateNode(data);
  } catch (error) {
    thrown.push(error instanceof Error ? error.message : String(error));
  }
};
const shownToTheOwner = () => [...errorsShown(), ...thrown];

// beta takes the prefix of alpha: refused.
await saveAsTheDialog(form("alpha", "beta"));
check(
  "the route refuses the prefix alpha for beta",
  statuses.join(",") === "409",
  statuses.join(",")
);
check(
  "the page says the prefix is already used, and the dialog stays open",
  shownToTheOwner().some((m) => /prefix/i.test(m)) && dialogOpen,
  `errors ${JSON.stringify(shownToTheOwner())}; dialog ${dialogOpen ? "open" : "closed"}`
);
check(
  "beta keeps its prefix",
  (await getProviderNodeById("openai-compatible-chat-beta"))?.prefix === "beta"
);

// beta gets a new name with its own prefix: saved.
statuses.length = 0;
useNotificationStore.getState().clearAll();
thrown.length = 0;
await saveAsTheDialog(form("beta", "beta shop"));
check(
  "a save the route takes closes the dialog, with no error",
  statuses.join(",") === "200" &&
    !dialogOpen &&
    shownNode?.name === "beta shop" &&
    shownToTheOwner().length === 0,
  `${statuses.join(",")}; dialog ${dialogOpen ? "open" : "closed"}; errors ${shownToTheOwner().length}`
);

// The dialog shows the thrown message: its save catches it into saveError, rendered in a Notice.
{
  const fs = await import("node:fs");
  const modal = fs.readFileSync(
    "src/app/(dashboard)/dashboard/providers/[id]/components/modals/EditCompatibleNodeModal.tsx",
    "utf8"
  );
  check(
    "the edit dialog shows the message of a refused save",
    /await onSave\(payload\);\s*\} catch \(error\) \{\s*setSaveError\(\s*error instanceof Error && error\.message\.trim\(\)\s*\? error\.message/.test(
      modal
    ) && /\{saveError && \(\s*<Notice[^>]*>\s*\{saveError\}/.test(modal)
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
