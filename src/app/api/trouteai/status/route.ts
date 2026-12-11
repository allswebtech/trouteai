import { NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { buildTRouteAIStatus } from "@/lib/trouteaiStatus";

export const dynamic = "force-dynamic";

/** Read-only operational status; never performs an upstream model request. */
export async function GET(request: Request): Promise<Response> {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    return NextResponse.json({
      generatedAt: new Date().toISOString(),
      liveRequestExecuted: false,
      ...(await buildTRouteAIStatus()),
    });
  } catch {
    return NextResponse.json({ error: "Failed to build TRouteAI status" }, { status: 500 });
  }
}
