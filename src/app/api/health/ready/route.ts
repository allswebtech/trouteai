import { NextResponse } from "next/server";
import { z } from "zod";

import { pingDb } from "@/lib/db/core";
import { getComboByNameInsensitive } from "@/lib/db/combos";
import { getProviderConnections } from "@/lib/db/providers";
import { computeReadiness } from "@/lib/health/readiness";
import { getServerLifecyclePhase } from "@/lib/serverLifecycle";

/**
 * GET /api/health/ready: can the gateway answer a model request now?
 *
 * Costs no model request: it reads the lifecycle, pings the database and looks at the accounts.
 * 200 `{ ready: true, reason: "ok", usableAccounts }` when it can, 503 with the reason when it
 * cannot. `?model=<combo name>` asks about one combo: it is ready when one of its steps names a
 * provider that has a usable account. `?report=1` answers 200 either way (the dashboard reads the
 * reason, and an expected "not ready" is no failed request in the browser); probes leave it out.
 * No sign-in: only counts and a plain reason come out.
 */

export const dynamic = "force-dynamic";

const querySchema = z.object({
  model: z.string().min(1).max(200).optional(),
  report: z.literal("1").optional(),
});

type ComboStep = { provider?: unknown; model?: unknown };

function providersOfCombo(combo: { models?: unknown } | null): string[] | null {
  if (!combo || !Array.isArray(combo.models)) return null;
  const providers: string[] = [];
  for (const step of combo.models as Array<ComboStep | string>) {
    const model = typeof step === "string" ? step : typeof step?.model === "string" ? step.model : "";
    const provider =
      typeof step === "object" && typeof step?.provider === "string"
        ? step.provider
        : model.includes("/")
          ? model.split("/")[0]
          : "";
    if (provider) providers.push(provider);
  }
  return providers.length > 0 ? providers : null;
}

export async function GET(request: Request) {
  const headers = { "Cache-Control": "no-store, no-cache, must-revalidate" };
  try {
    const params = new URL(request.url).searchParams;
    const parsed = querySchema.safeParse({
      model: params.get("model") || undefined,
      report: params.get("report") || undefined,
    });
    if (!parsed.success) {
      return NextResponse.json({ ready: false, reason: "bad-request" }, { status: 400, headers });
    }
    const phase = getServerLifecyclePhase();
    const databaseAlive = phase === "ready" ? pingDb() : false;
    const connections =
      phase === "ready" && databaseAlive ? ((await getProviderConnections()) as never[]) : [];
    let wantedProviders: string[] | null | undefined;
    if (parsed.data.model && phase === "ready" && databaseAlive) {
      const combo = (await getComboByNameInsensitive(parsed.data.model)) as {
        models?: unknown;
      } | null;
      wantedProviders = combo
        ? providersOfCombo(combo)
        : parsed.data.model.includes("/")
          ? [parsed.data.model.split("/")[0]]
          : null;
    }
    const result = computeReadiness({ phase, databaseAlive, connections, wantedProviders });
    const status = result.ready || parsed.data.report ? 200 : 503;
    return NextResponse.json(result, { status, headers });
  } catch (error) {
    console.error("[ready] Unexpected error in GET /api/health/ready:", error);
    return NextResponse.json({ ready: false, reason: "database", usableAccounts: 0 }, { status: 503, headers });
  }
}
