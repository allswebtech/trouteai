// The proxy list the page reads has the relay token masked ("***") in the notes. Saving the edit
// form sends those notes back; the stored relay token must stay, not become "***". A new token
// typed by the owner is still saved, and notes of an ordinary proxy are saved as sent.
// In-process, no server:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-relay-notes.mts
import {
  createProxy,
  extractRelayAuth,
  getProxyById,
  listProxies,
  updateProxy,
} from "../../src/lib/db/proxies.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const token = "relay-" + "token-value-one";
const relay = await createProxy({
  name: "shop relay",
  type: "vercel",
  host: "relay.example",
  port: 443,
  notes: JSON.stringify({ relayAuth: token }),
});
const listed = (await listProxies()).items.find((p) => p.id === relay!.id)!;
check("the list masks the relay token", JSON.parse(listed.notes!).relayAuth === "***");

// What the edit form sends: every field as listed, the notes unchanged, a new name.
await updateProxy(relay!.id, {
  name: "shop relay renamed",
  type: listed.type,
  host: listed.host,
  port: listed.port,
  notes: listed.notes,
  status: listed.status,
});
const afterEdit = await getProxyById(relay!.id, { includeSecrets: true });
check("an edit keeps the stored relay token", extractRelayAuth(afterEdit!.notes) === token, String(afterEdit!.notes));
check("and saves the new name", afterEdit!.name === "shop relay renamed");

const encBlob = "enc-" + "blob-value";
const relayEnc = await createProxy({
  name: "alpha relay",
  type: "deno",
  host: "relay-alpha.example",
  port: 443,
  notes: JSON.stringify({ relayAuthEnc: encBlob, region: "eu" }),
});
const listedEnc = (await listProxies()).items.find((p) => p.id === relayEnc!.id)!;
await updateProxy(relayEnc!.id, { notes: listedEnc.notes });
const afterEnc = await getProxyById(relayEnc!.id, { includeSecrets: true });
check(
  "an edit keeps a stored relayAuthEnc and the other notes",
  JSON.parse(afterEnc!.notes!).relayAuthEnc === encBlob && JSON.parse(afterEnc!.notes!).region === "eu",
  String(afterEnc!.notes)
);

const newToken = "relay-" + "token-value-two";
await updateProxy(relay!.id, { notes: JSON.stringify({ relayAuth: newToken }) });
const afterNew = await getProxyById(relay!.id, { includeSecrets: true });
check("a new relay token typed in is saved", extractRelayAuth(afterNew!.notes) === newToken);

const plain = await createProxy({
  name: "plain",
  type: "http",
  host: "proxy.example",
  port: 8080,
  notes: "first note",
});
await updateProxy(plain!.id, { notes: JSON.stringify({ relayAuth: "***" }) });
const afterPlain = await getProxyById(plain!.id, { includeSecrets: true });
check(
  "notes of an ordinary proxy are saved as sent",
  afterPlain!.notes === JSON.stringify({ relayAuth: "***" }),
  String(afterPlain!.notes)
);

process.exit(failed ? 1 : 0);
