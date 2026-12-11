import { NextResponse } from "next/server";
import { POST as postChatCompletion } from "@/app/api/v1/chat/completions/route";
import { handleValidatedEmbeddingRequestBody } from "@/app/api/v1/embeddings/route";
import {
  buildInternalChatRequest,
  extractModelTestResponseText,
  extractProviderErrorMessage,
  resolveModelTestTimeoutMs,
} from "@/lib/api/modelTestRunner";
import { buildComboTestRequestBody } from "@/lib/combos/testHealth";
import { getComboByName, getCombos } from "@/lib/localDb";
import {
  CHAT_PROBE_NOT_ISOLATED_MESSAGE,
  chatProbeLeavesNoConversation,
  isChatProbeRefusal,
} from "@/lib/providers/chatProbePolicy";
import { resolveNestedComboTargets } from "@trouteai/open-sse/services/combo.ts";
import type { ComboLike, ResolvedComboTarget } from "@trouteai/open-sse/services/combo/types.ts";
import { testComboSchema } from "@/shared/validation/schemas";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { sanitizeErrorMessage } from "@trouteai/open-sse/utils/error";
import { isAutoComboId, materializeAutoCombo } from "@/lib/combos/autoVirtual";
import type { ComboRecord } from "@/domain/persistence/comboRepositories";

const COMBO_TEST_TIMEOUT_MS = 60_000;
/**
 * Virtual auto combos can hold every connected model in the pool — probing all
 * of them would create excessive upstream health probes. Cap the smoke test at the
 * highest-weighted candidates; `totalCandidates` in the response reports the
 * unbounded pool size so the UI can explain the truncation.
 */
const AUTO_COMBO_TEST_MAX_PROBES = 8;

type AutoTestComboResolution = { combo: ComboRecord; totalAutoCandidates: number };

function stepWeight(step: unknown): number {
  const weight = (step as { weight?: unknown } | null)?.weight;
  return typeof weight === "number" && Number.isFinite(weight) ? weight : 0;
}

// Built-in auto/* combos have no persisted row — materialize the virtual
// combo the same way request-time routing does, then probe a bounded slice
// of its candidate pool instead of the (potentially huge) full set.
async function resolveAutoTestCombo(
  comboName: string
): Promise<AutoTestComboResolution | NextResponse> {
  if (!isAutoComboId(comboName)) {
    return NextResponse.json({ error: "Combo not found" }, { status: 404 });
  }
  let virtual: Record<string, unknown>;
  try {
    // Spread into a fresh object so the result fits ComboRecord
    // (Record<string, unknown>) — interfaces like VirtualAutoCombo do not
    // get an implicit index signature.
    virtual = { ...(await materializeAutoCombo(comboName)) };
  } catch {
    return NextResponse.json({ error: "Combo not found" }, { status: 404 });
  }
  const pool: unknown[] = Array.isArray(virtual.models) ? virtual.models : [];
  if (pool.length === 0) {
    return NextResponse.json(
      { error: `Auto combo has no connected candidates matching "${comboName}"` },
      { status: 400 }
    );
  }
  return {
    combo: {
      ...virtual,
      models: [...pool]
        .sort((a, b) => stepWeight(b) - stepWeight(a))
        .slice(0, AUTO_COMBO_TEST_MAX_PROBES),
    },
    totalAutoCandidates: pool.length,
  };
}

/** A stored combo row as the target resolver reads it; null when it has no name or no models. */
function toComboLike(combo: ComboRecord): ComboLike | null {
  if (typeof combo.name !== "string" || !Array.isArray(combo.models)) return null;
  return { ...combo, name: combo.name, models: combo.models };
}

type ComboTestResult = {
  model: string;
  provider: string;
  stepId: string;
  executionKey: string;
  connectionId: string | null;
  label: string | null;
  status?: string;
  error?: string;
  statusCode?: number;
  latencyMs?: number;
  responseText?: string;
  isTimeout?: boolean;
};

function buildComboTestResult(
  target: ResolvedComboTarget,
  partial: Partial<ComboTestResult> = {}
): ComboTestResult {
  return {
    model: target.modelStr,
    provider: target.provider,
    stepId: target.stepId,
    executionKey: target.executionKey,
    connectionId: target.connectionId,
    label: target.label,
    ...partial,
  };
}

/**
 * A target the conversation-isolation policy kept off a signed-in account. It carries no
 * status code: it was never sent, so it must not count as a removable failure.
 */
function skippedTarget(target: ResolvedComboTarget): ComboTestResult {
  return buildComboTestResult(target, {
    status: "error",
    error: CHAT_PROBE_NOT_ISOLATED_MESSAGE,
    latencyMs: 0,
  });
}

/**
 * Run one combo step in-process, the same way the provider page's model test does
 * (src/lib/api/modelTestRunner.ts). Calling our own /v1 over HTTP needed a client API
 * key, so with REQUIRE_API_KEY on and no key created every step failed with 401.
 * This route is already protected by management auth.
 */
function runComboStep(
  testBody: Record<string, unknown> & { model: string },
  isEmbedding: boolean,
  connectionId: string | null | undefined,
  signal: AbortSignal
): Promise<Response> {
  return isEmbedding
    ? handleValidatedEmbeddingRequestBody(testBody, { connectionId: connectionId || undefined })
    : postChatCompletion(buildInternalChatRequest(testBody, signal, connectionId || undefined));
}

class ComboTestDeadline extends Error {}

async function testComboTarget(
  target: ResolvedComboTarget,
  parentSignal: AbortSignal | null = null
): Promise<ComboTestResult> {
  const startTime = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let timeoutMs = COMBO_TEST_TIMEOUT_MS;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  try {
    // Combo entries with a malformed/missing modelStr surfaced
    // as `e.startsWith is not a function` / similar TypeError 500s. Coerce
    // defensively at the boundary so the test path returns a clean error
    // instead of crashing the request handler.
    const modelStr = typeof target?.modelStr === "string" ? target.modelStr : "";
    if (!modelStr) {
      return buildComboTestResult(target, {
        status: "error",
        error: "Combo step is missing a model id (modelStr). Re-save the combo to refresh it.",
        latencyMs: 0,
      });
    }
    // The policy the chat pipeline enforces, asked before anything is sent.
    if (!(await chatProbeLeavesNoConversation(String(target.provider ?? "")))) {
      return skippedTarget(target);
    }
    const modelLower = modelStr.toLowerCase();
    const isEmbedding =
      modelLower.includes("embedding") ||
      modelLower.includes("bge-") ||
      modelLower.includes("text-embed");
    const testBody = buildComboTestRequestBody(modelStr, isEmbedding, { stream: !isEmbedding });
    const provider = target.provider || modelStr.split("/")[0];
    timeoutMs = resolveModelTestTimeoutMs(
      provider,
      modelStr,
      provider === "nvidia" ? 180_000 : COMBO_TEST_TIMEOUT_MS
    );

    if (parentSignal?.aborted) throw new ComboTestDeadline();
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    // One stop for the whole probe: the deadline or the client leaving. It also bounds the
    // body read, since an in-process answer does not always end when its signal aborts.
    const stop = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new ComboTestDeadline());
      }, timeoutMs);
      controller.signal.addEventListener("abort", () => reject(new ComboTestDeadline()), {
        once: true,
      });
    });
    stop.catch(() => {});

    const res = await Promise.race([
      runComboStep(testBody, isEmbedding, target.connectionId, controller.signal),
      stop,
    ]);

    if (res.ok) {
      const parsed = await Promise.race([extractModelTestResponseText(res, !isEmbedding), stop]);
      const latencyMs = Date.now() - startTime;
      if (parsed.error) {
        return buildComboTestResult(target, {
          status: "error",
          statusCode: parsed.error.statusCode,
          error: sanitizeErrorMessage(parsed.error.message),
          latencyMs,
        });
      }
      if (!parsed.text) {
        return buildComboTestResult(target, {
          status: "error",
          statusCode: res.status,
          error: "Provider returned HTTP 200 but no text content.",
          latencyMs,
        });
      }
      return buildComboTestResult(target, { status: "ok", latencyMs, responseText: parsed.text });
    }

    let errorMsg = "";
    try {
      const errBody = await Promise.race([res.json(), stop]);
      // A target that reached a non-isolated provider indirectly (a nested combo or alias).
      if (isChatProbeRefusal(errBody)) return skippedTarget(target);
      errorMsg = extractProviderErrorMessage(errBody, res.statusText);
    } catch (error) {
      if (error instanceof ComboTestDeadline) throw error;
      errorMsg = res.statusText;
    }

    return buildComboTestResult(target, {
      status: "error",
      statusCode: res.status,
      error: sanitizeErrorMessage(errorMsg),
      latencyMs: Date.now() - startTime,
    });
  } catch (error) {
    const latencyMs = Date.now() - startTime;
    let errorMessage: string;
    if (parentSignal?.aborted) {
      errorMessage = "Client disconnected";
    } else if (timedOut) {
      errorMessage = `No model output within ${Math.round(timeoutMs / 1000)}s`;
    } else if ((error as Error | null)?.name === "AbortError") {
      errorMessage = "Model test aborted";
    } else {
      errorMessage = sanitizeErrorMessage((error as Error | null)?.message);
    }
    return buildComboTestResult(target, {
      status: "error",
      error: errorMessage,
      ...(timedOut && !parentSignal?.aborted ? { statusCode: 504, isTimeout: true } : {}),
      latencyMs,
    });
  } finally {
    if (timer) clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

async function probeComboTargets(
  targets: ResolvedComboTarget[],
  signal: AbortSignal | null
): Promise<ComboTestResult[]> {
  const results: ComboTestResult[] = [];
  for (const target of targets) {
    // Client disconnects surface through signal (from request.signal at the
    // call site). Stop instead of starting another doomed probe.
    if (signal?.aborted) break;
    results.push(await testComboTarget(target, signal));
  }
  return results;
}

function buildComboTestResponse(
  comboName: string,
  combo: ComboRecord,
  results: ComboTestResult[],
  totalAutoCandidates: number | null
) {
  const resolvedResult = results.find((result) => result.status === "ok") || null;
  return {
    comboName,
    strategy: combo.strategy || "priority",
    testMode: "target-health-check",
    resolvedBy: resolvedResult?.model || null,
    resolvedByExecutionKey: resolvedResult?.executionKey || null,
    resolvedByTarget: resolvedResult
      ? {
          model: resolvedResult.model,
          provider: resolvedResult.provider,
          stepId: resolvedResult.stepId,
          executionKey: resolvedResult.executionKey,
          connectionId: resolvedResult.connectionId,
          label: resolvedResult.label,
        }
      : null,
    ...(totalAutoCandidates !== null
      ? { comboType: "auto", totalCandidates: totalAutoCandidates }
      : {}),
    results,
    testedAt: new Date().toISOString(),
  };
}

/**
 * POST /api/combos/test - Quick test a combo
 * Sends a real chat completion request through each model in the combo, one after
 * another, and only reports success when the model returns usable text content.
 */
export async function POST(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      {
        error: {
          message: "Invalid request",
          details: [{ field: "body", message: "Invalid JSON body" }],
        },
      },
      { status: 400 }
    );
  }

  try {
    const validation = validateBody(testComboSchema, rawBody);
    if (isValidationFailure(validation)) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }
    const { comboName } = validation.data;

    let combo = await getComboByName(comboName);
    let totalAutoCandidates: number | null = null;
    if (!combo) {
      const resolution = await resolveAutoTestCombo(comboName);
      if (resolution instanceof NextResponse) return resolution;
      combo = resolution.combo;
      totalAutoCandidates = resolution.totalAutoCandidates;
    }

    const comboLike = toComboLike(combo);
    const allCombos = await getCombos();
    const targets = comboLike ? resolveNestedComboTargets(comboLike, allCombos) : [];

    if (targets.length === 0) {
      return NextResponse.json({ error: "Combo has no models" }, { status: 400 });
    }

    const results = await probeComboTargets(targets, request.signal ?? null);
    return NextResponse.json(
      buildComboTestResponse(comboName, combo, results, totalAutoCandidates)
    );
  } catch (error) {
    console.log("Error testing combo:", error);
    return NextResponse.json({ error: "Failed to test combo" }, { status: 500 });
  }
}
