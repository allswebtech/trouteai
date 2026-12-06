// The CLIProxyAPI address the owner types is refused when it points into a private or internal
// network, also when written as an IPv6 address (the URL keeps IPv6 hosts in brackets) or as an
// IPv4 address inside IPv6. Loopback stays allowed, as before. In-process, no server:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-proxy-url.mts
import { validateProxyUrl } from "../../src/lib/db/upstreamProxy.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const valid = (url: string) => validateProxyUrl(url).valid;

check("a public address is allowed", valid("https://proxy.example:8317"));
check("localhost is allowed", valid("http://localhost:8317"));
check("127.0.0.1 is allowed", valid("http://127.0.0.1:8317"));
check("IPv6 loopback is allowed", valid("http://[::1]:8317"));
check("IPv4 loopback inside IPv6 is allowed", valid("http://[::ffff:127.0.0.1]:8317"));
check("a public IPv6 address is allowed", valid("http://[2001:db8::1]:8317"));
check("the metadata address is refused", !valid("http://169.254.169.254/"));
check("a private IPv4 address is refused", !valid("http://10.0.0.5:8317"));
check("the metadata address inside IPv6 is refused", !valid("http://[::ffff:169.254.169.254]/"));
check("a private IPv4 address inside IPv6 is refused", !valid("http://[::ffff:10.0.0.5]:8317"));
check("a unique-local IPv6 address is refused", !valid("http://[fd00::5]:8317"));
check("a link-local IPv6 address is refused", !valid("http://[fe80::1]:8317"));

process.exit(failed ? 1 : 0);
