// `trouteai config` and `trouteai config set` print the settings; people paste that output when
// they ask for help. A URL value with a password (a proxy, a Redis URL) shows its user and host
// and hides the password, a secret name hides the whole value, and every other value, the file
// itself included, stays as it is. Runs the command in its own data folder, no server:
//   sh tests/checks/run.sh check-cli-config-url-password.mts
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("DATA_DIR must be set");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const home = fs.mkdtempSync(path.join(dataDir, "cli-config-"));
const settingsFile = path.join(home, ".env");
const proxyPass = "made-up-" + "proxy-pass";
const redisPass = "made-up-" + "redis-pass";
const envPass = "made-up-" + "env-pass";
const setPass = "made-up-" + "set-pass";
const dbPass = "made-up-" + "db-pass";
fs.writeFileSync(
  settingsFile,
  [
    "PORT=20999",
    `HTTPS_PROXY=http://proxyuser:${proxyPass}@proxy.example:3128`,
    `REDIS_URL=redis://:${redisPass}@cache.example:6379/0`,
    "NEXT_PUBLIC_BASE_URL=https://ai.example.com:8443/base",
    "UPSTREAM_PATH=http://plain.example:8080/a:b@c",
    `DB_PASSWORD=${dbPass}`,
    "",
  ].join("\n")
);

const run = (args: string[], extra: Record<string, string> = {}) => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    const own = ["PORT", "HOST", "HTTPS_PROXY", "REDIS_URL"].includes(k);
    if (typeof v === "string" && !own) env[k] = v;
  }
  Object.assign(env, { DATA_DIR: home, NO_COLOR: "1", TROUTEAI_UPDATE_CHECK: "false" }, extra);
  const res = spawnSync(process.execPath, ["bin/trouteai.mjs", ...args], { env, encoding: "utf8" });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
};

const shown = run(["config"], { HTTPS_PROXY: `http://envuser:${envPass}@other.example:8080` });
const line = (key: string) =>
  shown.out.split("\n").find((l) => l.trim().startsWith(`${key} `)) ?? "";
const valueOf = (key: string) => line(key).trim().split(/\s+/)[1];
check("trouteai config ends without an error", shown.code === 0, `exit ${shown.code}`);
check(
  "a proxy URL keeps its user and host and hides its password",
  line("HTTPS_PROXY").includes("http://proxyuser:********@proxy.example:3128") &&
    !shown.out.includes(proxyPass),
  line("HTTPS_PROXY").trim()
);
check(
  "a Redis URL with an empty user hides its password",
  line("REDIS_URL").includes("redis://:********@cache.example:6379/0") &&
    !shown.out.includes(redisPass),
  line("REDIS_URL").trim()
);
check(
  "the environment value that wins is masked the same way",
  line("HTTPS_PROXY").includes("http://envuser:********@other.example:8080") &&
    !shown.out.includes(envPass),
  line("HTTPS_PROXY").trim()
);
check(
  "a URL without a password and a port is shown as it is",
  valueOf("NEXT_PUBLIC_BASE_URL") === "https://ai.example.com:8443/base" &&
    valueOf("UPSTREAM_PATH") === "http://plain.example:8080/a:b@c",
  `${line("NEXT_PUBLIC_BASE_URL").trim()} | ${line("UPSTREAM_PATH").trim()}`
);
check(
  "a secret name still hides the whole value, other values stay",
  line("DB_PASSWORD").includes("********") &&
    !shown.out.includes(dbPass) &&
    line("PORT").includes("20999"),
  `${line("DB_PASSWORD").trim()} | ${line("PORT").trim()}`
);

const saved = run(["config", "set", "HTTPS_PROXY", `http://setuser:${setPass}@set.example:3128`]);
check(
  "config set prints the saved URL with its password hidden",
  saved.code === 0 &&
    saved.out.includes("Saved HTTPS_PROXY=http://setuser:********@set.example:3128") &&
    !saved.out.includes(setPass),
  saved.out.trim().split("\n")[0]
);
check(
  "the settings file keeps the real values",
  fs
    .readFileSync(settingsFile, "utf8")
    .split("\n")
    .includes(`HTTPS_PROXY=http://setuser:${setPass}@set.example:3128`) &&
    fs.readFileSync(settingsFile, "utf8").includes(`redis://:${redisPass}@cache.example`)
);

process.exit(failed ? 1 : 0);
