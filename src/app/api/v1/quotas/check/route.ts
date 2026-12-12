import { NextResponse } from "next/server";
import { z } from "zod";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { checkQuota } from "@/lib/db/registeredKeys";

const quotaCheckQuerySchema = z.object({
  provider: z.string().max(80),
  accountId: z.string().max(120),
});

/**
 * GET /api/v1/quotas/check?provider=&accountId=
 *
 * Check if a new registered key can be issued for the given provider/account
 * without actually issuing one. Use this to pre-validate before POST /registered-keys.
 */
export async function GET(request: Request) {
  // Its answer names the operator's issuance limits and active-key counts, so it takes the
  // management credential like the registered-keys routes it pre-checks.
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  const { searchParams } = new URL(request.url);
  const query = quotaCheckQuerySchema.safeParse({
    provider: searchParams.get("provider") ?? "",
    accountId: searchParams.get("accountId") ?? "",
  });
  if (!query.success) {
    return NextResponse.json({ error: { message: "Invalid query" } }, { status: 400 });
  }
  const { provider, accountId } = query.data;

  try {
    const result = checkQuota(provider, accountId);
    return NextResponse.json({
      allowed: result.allowed,
      ...(result.errorCode ? { errorCode: result.errorCode, reason: result.errorMessage } : {}),
      provider: provider || null,
      accountId: accountId || null,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[quotas/check] error:", err);
    return NextResponse.json({ error: "Quota check failed" }, { status: 500 });
  }
}
