// Microsoft Copilot (web): the access token read from what the user pasted. A pasted cookie line
// gives its access_token value, also when the line is long (a browser cookie line usually is);
// a bare token and a "Bearer ..." line stay as they were. Pure calls only; no network. Run from
// the repository root:
//   sh tests/checks/run.sh check-w2-copilot-token.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { extractAccessToken } = await import("../../open-sse/executors/copilot-web.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const token = "ey" + "made-up-copilot-token-value";
const longToken = "ey" + "x".repeat(150);
const filler = "MUID=" + "0".repeat(40) + "; _EDGE_S=" + "1".repeat(40) + "; SRCHD=AF=example";

check("a bare token stays as it is", extractAccessToken(token) === token);
check("a long bare token stays as it is", extractAccessToken(longToken) === longToken);
check(
  "a short cookie line gives its access_token",
  extractAccessToken(`access_token=${token}; other=1`) === token
);
const longLine = `${filler}; access_token=${token}; theme=dark`;
check(
  "a long cookie line (over 100 characters) gives its access_token, not the whole line",
  longLine.length > 100 && extractAccessToken(longLine) === token,
  String(extractAccessToken(longLine)).slice(0, 60)
);
check("a Bearer line gives the token", extractAccessToken(`Bearer ${token}`) === token);
const longBearer = `Bearer ${longToken}`;
check(
  "a long Bearer line (over 100 characters) gives the token, not the whole line",
  extractAccessToken(longBearer) === longToken,
  String(extractAccessToken(longBearer)).slice(0, 40)
);
check("an empty paste gives nothing", extractAccessToken("") === null);

if (failed) process.exitCode = 1;
