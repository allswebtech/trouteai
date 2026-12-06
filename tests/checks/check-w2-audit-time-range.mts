// Audit page: the From and To boxes are <input type="datetime-local">, so they hold a local time
// with no zone ("2026-12-06T10:00"). The audit rows are stored in UTC and the query reads a value
// with no zone as UTC. The page must send the moment the person picked (an ISO time), or the
// range moves by the browser's offset from UTC. In-process, throwaway DATA_DIR, the browser zone
// is set to Tokyo (UTC+9, no summer time).
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-audit-time-range.mts
import fs from "node:fs";

process.env.TZ = "Asia/Tokyo";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const page = fs.readFileSync("src/app/(dashboard)/dashboard/audit/ComplianceTab.tsx", "utf8");

if (!process.env.DATA_DIR) {
  console.log("FAIL  DATA_DIR is set to a throwaway folder");
  process.exit(1);
}
const { logAuditEvent, getAuditLog, countAuditLog } = await import(
  "../../src/lib/compliance/index.ts"
);

// 01:30 UTC is 10:30 in Tokyo: inside "from 10:00 to 11:00" as a person in Tokyo picks it.
logAuditEvent({ action: "settings.update", actor: "alpha", createdAt: "2026-12-06T01:30:00.000Z" });
// 10:30 UTC is 19:30 in Tokyo: outside that range.
logAuditEvent({ action: "settings.update", actor: "alpha", createdAt: "2026-12-06T10:30:00.000Z" });

const pickedFrom = "2026-12-06T10:00";
const pickedTo = "2026-12-06T11:00";
const asIso = (value: string) => new Date(value).toISOString();

const raw = getAuditLog({ from: pickedFrom, to: pickedTo });
check(
  "the query reads a value with no zone as UTC",
  raw.length === 1 && raw[0].timestamp === "2026-12-06T10:30:00.000Z",
  `rows: ${raw.map((r) => r.timestamp).join(",") || "none"}`
);
const iso = getAuditLog({ from: asIso(pickedFrom), to: asIso(pickedTo) });
check(
  "the picked local range as ISO times finds the row inside it, and only that one",
  iso.length === 1 && iso[0].timestamp === "2026-12-06T01:30:00.000Z",
  `rows: ${iso.map((r) => r.timestamp).join(",") || "none"}`
);
check(
  "the count for the paging uses the same range",
  countAuditLog({ from: asIso(pickedFrom), to: asIso(pickedTo) }) === 1
);

const fetchBody = page.slice(page.indexOf("const fetchEntries"), page.indexOf("useEffect("));
const sendsFrom = fetchBody.match(/params\.set\("from", ([A-Za-z]+)\(from\)\)/);
const sendsTo = fetchBody.match(/params\.set\("to", ([A-Za-z]+)\(to\)\)/);
check(
  "the page sends From and To through one conversion",
  !!sendsFrom && !!sendsTo && sendsFrom[1] === sendsTo[1],
  sendsFrom ? "" : "the boxes are sent as typed, with no zone"
);
const helperName = sendsFrom?.[1] ?? "";
const helper = helperName
  ? page.slice(page.indexOf(`function ${helperName}(`), page.indexOf("}\n", page.indexOf(`function ${helperName}(`)) + 2)
  : "";
check(
  "that conversion turns the local time into an ISO time and keeps a value it cannot read",
  /new Date\(value\)/.test(helper) && /\.toISOString\(\)/.test(helper) && /Number\.isNaN/.test(helper)
);
check("an empty box still sends nothing", /if \(from\) params\.set/.test(fetchBody) && /if \(to\) params\.set/.test(fetchBody));

process.exit(failed ? 1 : 0);
