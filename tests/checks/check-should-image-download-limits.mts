// Image downloads: Freepik and Kie fetch the finished file with a 50 MB / 60 s limit, while
// Haiper, Ideogram and Leonardo got the 20 MB / 15 s default, so a large or slow image failed
// there only. The three now download through the bounded upstream-media download with the same
// 50 MB / 60 s, and Freepik's answer-URL download stays on public addresses only. The check reads
// the provider sources and the image limit table.
// Run from the repository root:
//   sh tests/checks/run.sh check-should-image-download-limits.mts
import fs from "node:fs";
import path from "node:path";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const dir = path.join(import.meta.dirname, "../../open-sse/handlers/imageGeneration/providers");
const freepik = fs.readFileSync(path.join(dir, "freepik.ts"), "utf8");
const freepikCall = freepik.match(/fetchRemoteImage\(\w+, \{([^}]*)\}\)/)?.[1] ?? "";
check(
  "Freepik downloads with 50 MB / 60 s (the reference)",
  /maxBytes: 50 \* 1024 \* 1024,/.test(freepikCall) && /timeoutMs: 60_000,/.test(freepikCall),
  freepikCall.replace(/\s+/g, " ").trim()
);
check(
  "Freepik's answer-URL download is public-only with a pinned address",
  /guard: "public-only",/.test(freepikCall) && /pinDns: true,/.test(freepikCall)
);
const media = fs.readFileSync(path.join(dir, "../../../utils/remoteMediaFetch.ts"), "utf8");
const imageMs = Number(media.match(/image: \{ maxBytes: [\d\s*]+, timeoutMs: ([\d_]+) \}/)?.[1].replace(/_/g, "") ?? 0);
check("the shared image limits give 60 s", imageMs === 60_000, `${imageMs} ms`);
const bounded50 =
  /downloadUpstreamMedia\(\w+, \{\s*\.\.\.UPSTREAM_MEDIA_LIMITS\.image,\s*maxBytes: 50 \* 1024 \* 1024,\s*\}\)/g;
for (const name of ["haiper", "ideogram", "leonardo"]) {
  const src = fs.readFileSync(path.join(dir, `${name}.ts`), "utf8");
  const calls = src.match(/downloadUpstreamMedia\(/g)?.length ?? 0;
  const bounded = src.match(bounded50)?.length ?? 0;
  const bare = (src.match(/\bfetch\(\s*imgUrl/g)?.length ?? 0) + (src.match(/fetchRemoteImage\(/g)?.length ?? 0);
  check(
    `${name}: every download passes 50 MB / 60 s`,
    calls > 0 && bounded === calls && bare === 0,
    `${calls} calls, ${bounded} with 50 MB, ${bare} other`
  );
}
process.exit(failed ? 1 : 0);
