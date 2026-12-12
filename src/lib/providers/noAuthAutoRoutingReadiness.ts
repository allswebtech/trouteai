import { registerNoAuthReadiness } from "@trouteai/open-sse/services/autoCombo/noAuthReadiness.ts";
import { BROWSER_BACKED_NOAUTH_PROVIDER_IDS } from "@trouteai/open-sse/services/autoCombo/emulatedNoAuthAllowlist.ts";
import { canSolveDuckDuckGoChallenge } from "@trouteai/open-sse/executors/duckduckgo-web/solverGate.ts";
import {
  hasPlaywrightChromium,
  resolveChromiumOverride,
  resolveCloudflareChromiumOverride,
} from "@trouteai/open-sse/utils/playwrightChromium.ts";
import {
  getBinaryGatedLocalCliProviderIds,
  getUnavailableLocalCliProviderKeys,
} from "@/shared/services/localCliAvailability";
import { peekDevinAgenticAuthStatus } from "./devinAgenticAuthStatus";

/**
 * Registers the app-layer readiness probes consulted by the auto-combo no-auth pool
 * Called once at server boot (`registerNodejs`). The Devin probe is a
 * non-blocking cached read: when the cached status is missing or older than 60 s it
 * starts ONE background `devin auth status` spawn, so `devin-cli-agentic` joins the
 * auto/* pools only after the isolated login has been confirmed.
 *
 * The local CLIs that localCliAvailability can check (auggie, zcode) stay out of every
 * pool, family pools included, while their binary is missing on this host: the same
 * cached verdict that hides them from /v1/models. Providers it does not check
 * (codex-app-server) stay fail-open, because the CLI may run elsewhere. Browser
 * runtime availability is checked once, on the first readiness question for a
 * browser-backed provider, and read from memory after that (see browserRuntimeProbe).
 * duckduckgo-web also needs a challenge solver it may use: the browser pool, or the
 * in-process one the operator opted into (open-sse/executors/duckduckgo-web/solverGate.ts).
 */
export async function registerNoAuthAutoRoutingReadiness(): Promise<void> {
  registerNoAuthReadiness(
    "devin-cli-agentic",
    () => peekDevinAgenticAuthStatus() === "authenticated"
  );
  for (const providerId of getBinaryGatedLocalCliProviderIds()) {
    registerNoAuthReadiness(
      providerId,
      () => !getUnavailableLocalCliProviderKeys().has(providerId)
    );
  }
  for (const providerId of BROWSER_BACKED_NOAUTH_PROVIDER_IDS) {
    const browserReady = browserRuntimeProbe(
      providerId === "cloudflare-playground"
        ? resolveCloudflareChromiumOverride()
        : resolveChromiumOverride()
    );
    registerNoAuthReadiness(
      providerId,
      providerId === "duckduckgo-web"
        ? () => browserReady() && canSolveDuckDuckGoChallenge()
        : browserReady
    );
  }
}

const browserProbes = new Map<string, () => boolean>();

/**
 * Whether Playwright's Chromium runs on this host, for one executable path (the default one
 * or an override). The check loads Playwright, several MB of code, so it does not run at
 * boot: the first readiness question starts it (once per path) and answers false, as every
 * later question does until the check has said yes. A server that never routes to a
 * browser-backed provider never loads Playwright.
 */
function browserRuntimeProbe(executablePath: string | undefined): () => boolean {
  const key = executablePath ?? "";
  const known = browserProbes.get(key);
  if (known) return known;
  let available = false;
  let started = false;
  const probe = () => {
    if (!started) {
      started = true;
      void hasPlaywrightChromium(executablePath).then(
        (ok) => {
          available = ok;
        },
        () => {}
      );
    }
    return available;
  };
  browserProbes.set(key, probe);
  return probe;
}
