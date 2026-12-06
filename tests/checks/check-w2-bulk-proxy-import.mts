// Settings, Proxy pool, Bulk import: what the text box turns into before it is sent.
// A password or user name with "@" in it keeps its own text: the host is what follows the last
// "@", as in a URL. A port that is not a whole number is refused on its own line, so the other
// lines still pass the route's schema (one such line made the route refuse the whole import).
// In-process, the parser of the page and the route's own schema; no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-bulk-proxy-import.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { parseBulkImportText } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/parseBulkProxyImport.ts");
const { bulkImportProxiesSchema } = await import("../../src/shared/validation/schemas.ts");

const one = (line: string) => parseBulkImportText(line);
const secret = ["p", "@ss"].join("");

{
  const { entries, errors } = one(`alpha:${secret}@203.0.113.5:8080`);
  const e = entries[0];
  check(
    "a password with @ stays the password; the host is the address",
    errors.length === 0 && e?.host === "203.0.113.5" && e?.password === secret,
    JSON.stringify({ host: e?.host, port: e?.port, errors })
  );
  check(
    "no part of the password reaches the host or the name",
    !!e && !e.host.includes("ss") && !e.name.includes("@"),
    e ? `${e.name} / ${e.host}` : "no entry"
  );
}
{
  const { entries } = one("socks5://me@example.com:pw@proxy.example.com:1080");
  const e = entries[0];
  check(
    "a user name that is an e-mail address stays the user name",
    e?.username === "me@example.com" && e?.password === "pw" && e?.host === "proxy.example.com",
    JSON.stringify({ username: e?.username, host: e?.host })
  );
}
{
  // Lines with one "@" or none are read as before.
  const same = [
    ["alpha:pw@203.0.113.5:8080", "203.0.113.5", 8080, "alpha", "pw"],
    ["http://alpha:pw@proxy.example.com:3128", "proxy.example.com", 3128, "alpha", "pw"],
    ["203.0.113.6:1080:alpha:pw", "203.0.113.6", 1080, "alpha", "pw"],
    ["alpha:pw:203.0.113.7:1080", "203.0.113.7", 1080, "alpha", "pw"],
    ["203.0.113.8:1080", "203.0.113.8", 1080, "", ""],
    ["shop|203.0.113.9|8080|alpha|pw|http|EU|active|note", "203.0.113.9", 8080, "alpha", "pw"],
  ] as const;
  for (const [line, host, port, username, password] of same) {
    const e = one(line).entries[0];
    check(
      `read as before: ${line.split("|")[0].slice(0, 30)}`,
      e?.host === host && e?.port === port && e?.username === username && e?.password === password,
      JSON.stringify(e)
    );
  }
}
{
  const text = ["203.0.113.10:8080.5", "shop|203.0.113.11|80.5", "203.0.113.12:8080"].join("\n");
  const { entries, errors } = parseBulkImportText(text);
  check(
    "a port that is not a whole number is refused on its own line",
    errors.map((e) => e.line).join(",") === "1,2" && entries.length === 1,
    JSON.stringify({ errors, ports: entries.map((e) => e.port) })
  );
  // What the page sends (ProxyRegistryManager handleBulkImportExecute), held to the route schema.
  const payload = {
    items: entries.map((e) => ({
      name: e.name,
      type: e.type,
      host: e.host,
      port: e.port,
      username: e.username || undefined,
      password: e.password || undefined,
      region: e.region || null,
      notes: e.notes || null,
      status: e.status,
    })),
  };
  const valid = bulkImportProxiesSchema.safeParse(payload);
  check(
    "the other lines pass the import route's schema",
    valid.success,
    valid.success ? `${payload.items.length} item(s)` : JSON.stringify(valid.error.issues[0])
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
