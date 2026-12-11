// A server that serves no request holds only what it needs: the production server loads a route
// when it is first asked for, not every route at start; server chunks of a dynamic import list
// only the code the importing chunk lacks (so the build output does not repeat it per route);
// the boot code loads the fetch patch alone, not the whole open-sse index; and the browser
// runtime check (it loads Playwright) runs on the first readiness question, once per browser
// path, not at boot. The readiness probes registered at boot reach every bundled copy of the
// registry. From the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-light-boot.mts
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Every resolution of Playwright, from import() and require() alike.
const playwrightLoads: string[] = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^playwright(-core)?(\/|$)/.test(specifier)) playwrightLoads.push(specifier);
    return nextResolve(specifier, context);
  },
});

// 1. The Next.js config, as the production server and the build read it.
{
  const { PHASE_PRODUCTION_SERVER, PHASE_PRODUCTION_BUILD } = await import("next/constants.js");
  const { default: loadConfig } = await import("../../next.config.mjs");
  for (const phase of [PHASE_PRODUCTION_SERVER, PHASE_PRODUCTION_BUILD]) {
    const config = await loadConfig(phase);
    const experimental = (config.experimental ?? {}) as Record<string, unknown>;
    check(
      `${phase}: routes load when first asked for, not all at start`,
      experimental.preloadEntriesOnStart === false,
      String(experimental.preloadEntriesOnStart)
    );
    check(
      `${phase}: a dynamic import's server chunks leave out what the importer already has`,
      experimental.turbopackServerSideNestedAsyncChunking === true,
      String(experimental.turbopackServerSideNestedAsyncChunking)
    );
  }
}

// 2. The boot code's fetch patch import.
{
  const boot = fs.readFileSync("src/instrumentation-node.ts", "utf8");
  check(
    "boot: loads the fetch patch module",
    /import\("@trouteai\/open-sse\/utils\/proxyFetch(\.ts)?"\)/.test(boot)
  );
  check(
    "boot: does not load the open-sse index",
    !/["']@trouteai\/open-sse(\/index(\.ts)?)?["']/.test(boot)
  );
}

// 3. The no-auth readiness probes. A browser path that exists and is executable, so the check's
// answer is known: yes (Playwright itself is a dependency, so it imports).
const fakeChromium = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "light-boot-")), "chromium");
fs.writeFileSync(fakeChromium, "#!/bin/sh\n", { mode: 0o755 });
process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = fakeChromium;
delete process.env.CLOUDFLARE_PLAYGROUND_CHROME_PATH;
{
  const readiness = await import("../../open-sse/services/autoCombo/noAuthReadiness.ts");
  const { BROWSER_BACKED_NOAUTH_PROVIDER_IDS } =
    await import("../../open-sse/services/autoCombo/emulatedNoAuthAllowlist.ts");
  const { registerNoAuthAutoRoutingReadiness } =
    await import("../../src/lib/providers/noAuthAutoRoutingReadiness.ts");
  const { canSolveDuckDuckGoChallenge } =
    await import("../../open-sse/executors/duckduckgo-web/solverGate.ts");
  const browserIds = [...BROWSER_BACKED_NOAUTH_PROVIDER_IDS];
  const first = browserIds.find((id) => id !== "duckduckgo-web") ?? "";
  check(
    "browser-backed providers: duckduckgo-web and one more",
    browserIds.includes("duckduckgo-web") && first !== "",
    browserIds.join(", ")
  );

  await registerNoAuthAutoRoutingReadiness();
  check(
    "registration: Playwright is not loaded",
    playwrightLoads.length === 0,
    playwrightLoads.join(", ")
  );

  const ready = readiness.isNoAuthProviderReadyForAutoRouting;
  check("first question: not ready while the check runs", ready(first) === false);
  for (let i = 0; i < 100 && !ready(first); i++) await sleep(50);
  check("after the check: ready (the browser path exists)", ready(first) === true);
  const loadsAfterCheck = playwrightLoads.length;
  check("the check loaded Playwright", loadsAfterCheck > 0, String(loadsAfterCheck));
  // duckduckgo-web uses the same browser path (no override of its own), so the same check.
  check(
    "duckduckgo-web on the same browser path: answered at once (with its solver rule)",
    ready("duckduckgo-web") === canSolveDuckDuckGoChallenge()
  );
  for (let i = 0; i < 20; i++) {
    ready(first);
    ready("duckduckgo-web");
  }
  await sleep(200);
  check(
    "later questions start no new check",
    playwrightLoads.length === loadsAfterCheck,
    `${loadsAfterCheck} -> ${playwrightLoads.length}`
  );

  // A second bundled copy of the registry module (the routes' copy, next to the boot code's).
  const copy = await import("../../open-sse/services/autoCombo/noAuthReadiness.ts?routes-copy");
  check("the second copy is another module instance", copy !== readiness);
  check(
    "a probe registered through the boot copy answers in the routes' copy",
    copy.isNoAuthProviderReadyForAutoRouting(first) === true
  );
  readiness.registerNoAuthReadiness("devin-cli-agentic", () => true);
  check(
    "a probe-gated provider the boot copy confirms is ready in the routes' copy",
    copy.isNoAuthProviderReadyForAutoRouting("devin-cli-agentic") === true
  );
  readiness.registerNoAuthReadiness("devin-cli-agentic", () => false);
  check(
    "and not ready there once the boot copy's probe says no",
    copy.isNoAuthProviderReadyForAutoRouting("devin-cli-agentic") === false
  );
}
fs.rmSync(path.dirname(fakeChromium), { recursive: true, force: true });

console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
