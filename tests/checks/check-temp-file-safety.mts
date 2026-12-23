// Files the gateway writes or reads in the shared temp folder, where another local user can plant
// a file or a link first.
// - The Volcengine sign-in diagnostic saved the HTML of a signed-in console page under a fixed
//   name in /tmp, readable by every user (0644) and through a link planted at that name. It now
//   goes into a folder of its own (0700), as a new file readable by this user only (0600), and the
//   next miss removes the page before it, so one signed-in page stays, not one per miss.
// - The OpenCode pool-strain marker (/tmp by default) was checked by path and then opened by path
//   again, so a link swapped in between was followed. It is now opened once without following a
//   link, and the checks read the opened file. A link, a FIFO and a file others may write are
//   still refused, and a fresh owner-only marker is still read.
// Files in temporary folders only. Run from the repository root:
//   sh tests/checks/run.sh check-temp-file-safety.mts
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const posix = process.platform !== "win32";
const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
const octal = (m: number) => m.toString(8).padStart(4, "0");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "temp-file-safety-"));

// ── Volcengine diagnostic page dump ──
{
  const { VolcengineConsoleAutoLoginService } =
    await import("../../open-sse/services/volcengineConsoleAutoLogin.ts");
  const service = new VolcengineConsoleAutoLoginService(async () => {
    throw new Error("no browser in this check");
  });
  const sessionId = `${randomUUID().slice(0, 8)}-check`;
  // What the old code wrote to: a fixed name in /tmp. A link planted there must not be written
  // through.
  const fixedName = `/tmp/trouteai-volc-select-identity-${sessionId.slice(0, 8)}.html`;
  const victim = path.join(work, "victim.txt");
  fs.writeFileSync(victim, "untouched");
  let planted = false;
  if (posix) {
    try {
      fs.symlinkSync(victim, fixedName);
      planted = true;
    } catch {
      planted = false;
    }
  }
  const page = { content: async () => "<html>signed in</html>" };
  const dump = (await (
    service as unknown as {
      dumpPageHtml(session: { sessionId: string; page: typeof page }): Promise<string | null>;
    }
  ).dumpPageHtml({ sessionId, page })) as string | null;

  check("the page is saved", typeof dump === "string" && fs.existsSync(dump), String(dump));
  if (dump && fs.existsSync(dump)) {
    check(
      "the saved page has the page's text",
      fs.readFileSync(dump, "utf8") === "<html>signed in</html>"
    );
    check("the page is not under the fixed name in /tmp", dump !== fixedName, dump);
    if (posix) {
      check("the page is readable by this user only", modeOf(dump) === 0o600, octal(modeOf(dump)));
      const dir = path.dirname(dump);
      check(
        "the page's folder is its own and owner-only",
        dir !== os.tmpdir() && dir !== "/tmp" && modeOf(dir) === 0o700,
        `${dir} ${octal(modeOf(dir))}`
      );
    }
  }
  if (planted) {
    check(
      "a link planted at the fixed name is not written through",
      fs.readFileSync(victim, "utf8") === "untouched"
    );
    fs.rmSync(fixedName, { force: true });
  }
  // A second miss (another sign-in) replaces the first page: one signed-in page in the temp
  // folder, not one per miss.
  const secondPage = { content: async () => "<html>signed in again</html>" };
  const second = (await (
    service as unknown as {
      dumpPageHtml(session: { sessionId: string; page: typeof page }): Promise<string | null>;
    }
  ).dumpPageHtml({ sessionId: `${sessionId}-2`, page: secondPage })) as string | null;
  check(
    "a second miss saves its page",
    typeof second === "string" &&
      fs.existsSync(second) &&
      fs.readFileSync(second, "utf8") === "<html>signed in again</html>",
    String(second)
  );
  if (dump && second && dump !== fixedName) {
    const firstDir = path.dirname(dump);
    check(
      "a second miss leaves one saved page in the temp folder (the first page and its folder are gone)",
      dump === second || (!fs.existsSync(dump) && !fs.existsSync(firstDir)),
      `${dump} ${fs.existsSync(dump) ? "still there" : "gone"}`
    );
  }
  // Remove only what this check made: each dump file, and its folder only when it is the dump's
  // own folder (never the shared temp folder, where the old code put the file). Under the fixed
  // name only the one file the code under test wrote there goes, never its folder.
  for (const saved of new Set([dump, second])) {
    if (saved === fixedName && !planted) {
      fs.rmSync(fixedName, { force: true });
    } else if (saved && saved !== fixedName && fs.existsSync(saved)) {
      const dir = path.dirname(saved);
      fs.rmSync(saved, { force: true });
      if (path.basename(dir).startsWith("trouteai-volc-") && dir !== os.tmpdir() && dir !== "/tmp") {
        fs.rmdirSync(dir);
      }
    }
  }
}

// ── OpenCode pool-strain marker ──
{
  const { readPoolStrainMarker } = await import("../../open-sse/executors/opencodeParkResume.ts");
  const now = Date.now();
  const body = JSON.stringify({ since: now, ttl_s: 120 });

  const marker = path.join(work, "marker.json");
  fs.writeFileSync(marker, body, { mode: 0o600 });
  fs.chmodSync(marker, 0o600);
  const fresh = await readPoolStrainMarker(marker, now);
  check("a fresh owner-only marker is read", fresh.fresh === true, JSON.stringify(fresh));

  if (posix) {
    const link = path.join(work, "link.json");
    fs.symlinkSync(marker, link);
    const viaLink = await readPoolStrainMarker(link, now);
    check("a marker reached through a link is refused", viaLink.fresh === false);

    const open = path.join(work, "group-writable.json");
    fs.writeFileSync(open, body);
    fs.chmodSync(open, 0o666);
    const loose = await readPoolStrainMarker(open, now);
    check("a marker others may write is refused", loose.fresh === false);

    const fifo = path.join(work, "fifo.json");
    let haveFifo = false;
    try {
      execFileSync("mkfifo", [fifo]);
      haveFifo = true;
    } catch {
      haveFifo = false;
    }
    if (haveFifo) {
      const started = Date.now();
      const timer = new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 5000));
      const result = await Promise.race([readPoolStrainMarker(fifo, now), timer]);
      check(
        "a FIFO at the marker path is refused within 5 seconds",
        result !== "hung" && result.fresh === false,
        `${Date.now() - started} ms`
      );
    } else {
      write("SKIP  no mkfifo here: the FIFO case was not run");
    }
  }
}

fs.rmSync(work, { recursive: true, force: true });
write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
