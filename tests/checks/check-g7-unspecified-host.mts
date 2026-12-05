// The public-only outbound guard (src/shared/network/outboundUrlGuard.ts and safeOutboundFetch.ts)
// refuses the IPv6 unspecified address "::": a connection to it reaches this computer, the same
// as 0.0.0.0, whether it is written in the URL or comes back from DNS. Public addresses still pass.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-unspecified-host.mts
import dns from "node:dns";

const { isPrivateHost, parseAndValidatePublicUrl } =
  await import("../../src/shared/network/outboundUrlGuard.ts");
const { safeOutboundFetch } = await import("../../src/shared/network/safeOutboundFetch.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const refusedByUrlCheck = (url: string) => {
  try {
    parseAndValidatePublicUrl(url);
    return false;
  } catch {
    return true;
  }
};

// The guard throws before any connection, so no request leaves this process.
async function guardCode(url: string): Promise<string> {
  try {
    await safeOutboundFetch(url, { guard: "public-only", timeoutMs: 1000, retry: false });
    return "answered";
  } catch (error) {
    return String((error as { code?: string }).code ?? "error");
  }
}

for (const host of ["::", "::0", "0:0:0:0:0:0:0:0"]) {
  check(`"${host}" counts as a local address`, isPrivateHost(host) === true);
}
check("http://[::]/ is refused by the URL check", refusedByUrlCheck("http://[::]:20150/"));
check(
  "http://[0:0:0:0:0:0:0:0]/ is refused by the URL check",
  refusedByUrlCheck("http://[0:0:0:0:0:0:0:0]:20150/")
);
const literal = await guardCode("http://[::]:20150/");
check(
  "safeOutboundFetch refuses http://[::]/ before connecting",
  literal === "URL_GUARD_BLOCKED",
  literal
);

// A name whose DNS answer is "::" (the rebinding path).
const realLookup = dns.promises.lookup;
(dns.promises as { lookup: unknown }).lookup = async () => [{ address: "::", family: 6 }];
try {
  const rebound = await guardCode("http://unspecified-answer.example:20150/");
  check("a name that resolves to :: is refused", rebound === "URL_GUARD_BLOCKED", rebound);
} finally {
  (dns.promises as { lookup: unknown }).lookup = realLookup;
}

// What stays as it was.
check('"::1" is still local', isPrivateHost("::1") === true);
check('"0.0.0.0" is still local', isPrivateHost("0.0.0.0") === true);
check("a public IPv6 address is not local", isPrivateHost("2606:4700:4700::1111") === false);
check("a public IPv6 address with a zero run is not local", isPrivateHost("2001:db8::") === false);
check("a public IPv4 address is not local", isPrivateHost("1.1.1.1") === false);
check(
  "a public https URL passes the URL check",
  !refusedByUrlCheck("https://api.example.com/v1/models")
);

if (failed > 0) process.exitCode = 1;
