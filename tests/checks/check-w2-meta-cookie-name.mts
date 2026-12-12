// The Meta AI (muse-spark-web) credential field names the cookie the executor sends. Meta renamed
// `abra_sess` to `ecto_1_sess`; the executor and the provider hint use the new name, but the
// field label and placeholder of the add-connection form still asked for `abra_sess=...`, a
// cookie that line passes on unchanged under the retired name.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-meta-cookie-name.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const write = (line: string) => process.stdout.write(`${line}\n`);

const { getWebSessionCredentialRequirement } =
  await import("../../src/shared/providers/webSessionCredentials.ts");
const { WEB_COOKIE_PROVIDERS } = await import("../../src/shared/constants/providers.ts");
const { normalizeMetaAiCookieHeader } = await import("../../open-sse/executors/muse-spark-web.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const requirement = getWebSessionCredentialRequirement("muse-spark-web");
const sentName = normalizeMetaAiCookieHeader("made-up-value").split("=")[0];
const hint = (WEB_COOKIE_PROVIDERS as Record<string, { authHint?: string }>)["muse-spark-web"]
  ?.authHint;

check("the executor sends a bare value as ecto_1_sess", sentName === "ecto_1_sess", sentName);
// The label may name more than that cookie (the WebSocket token goes with it); it must name
// the one the executor sends and never the retired name.
check(
  "the field label names the cookie the executor sends",
  typeof requirement?.credentialName === "string" &&
    requirement.credentialName.split(/[^a-z0-9_]+/i).includes(sentName) &&
    !requirement.credentialName.includes("abra_sess"),
  String(requirement?.credentialName)
);
check(
  "the placeholder shows that cookie name",
  typeof requirement?.placeholder === "string" &&
    requirement.placeholder.startsWith(`${sentName}=`),
  String(requirement?.placeholder)
);
check(
  "the provider hint names the same cookie",
  typeof hint === "string" && hint.includes(sentName),
  String(hint)
);
check(
  "a stored credential under the old key still counts as usable",
  requirement?.kind === "cookie" && requirement.storageKeys.includes("abra_sess")
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
