// The live dashboard socket reads the sign-in cookie from the upgrade request. A cookie value
// with a broken percent sequence (any client can send one) must read as "no cookie", not throw:
// the throw left the socket open and unanswered, outside the client limit. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-live-cookie.mts
process.env.TROUTEAI_ENABLE_LIVE_WS = "0";
const { getCookieValueFromHeader } = await import("../../src/server/ws/liveServer.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

function read(cookie: string): { value: string | null } | { error: string } {
  try {
    return { value: getCookieValueFromHeader({ cookie }, "auth_token") };
  } catch (error) {
    return { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

let r = read("auth_token=%E0%A4%A");
check("a broken percent sequence does not throw", "value" in r, JSON.stringify(r));
check("and reads as no cookie", "value" in r && r.value === null, JSON.stringify(r));

r = read("theme=dark; auth_token=%ZZ");
check("the same after another cookie", "value" in r && r.value === null, JSON.stringify(r));

r = read("theme=dark; auth_token=abc%2Edef");
check("a well-formed value is still decoded", "value" in r && r.value === "abc.def", JSON.stringify(r));

r = read("theme=dark");
check("no auth_token reads as no cookie", "value" in r && r.value === null, JSON.stringify(r));

process.exit(failed > 0 ? 1 : 0);
