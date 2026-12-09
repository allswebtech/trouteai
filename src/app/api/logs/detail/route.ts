/**
 * GET  /api/logs/detail  — List legacy detailed request logs + current enabled flag
 * POST /api/logs/detail — Enable/disable pipeline capture for unified call log artifacts
 */
import { NextRequest, NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { parseIntegerQueryParam } from "@/lib/api/queryIntegerParam";
import {
  getRequestDetailLogs,
  getRequestDetailLogCount,
  isDetailedLoggingEnabled,
} from "@/lib/db/detailedLogs";
import { getUserDatabaseSettings, updateDatabaseSettings } from "@/lib/db/databaseSettings";
import { updateSettings } from "@/lib/db/settings";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const authError = await requireManagementAuth(req);
  if (authError) return authError;

  const url = new URL(req.url);
  const parsedLimit = parseIntegerQueryParam(url.searchParams, "limit", 50);
  if (parsedLimit.ok === false) return parsedLimit.response;
  const parsedOffset = parseIntegerQueryParam(url.searchParams, "offset", 0);
  if (parsedOffset.ok === false) return parsedOffset.response;
  const limit = Math.max(1, Math.min(parsedLimit.value, 200));
  const offset = Math.max(0, parsedOffset.value);

  const logs = getRequestDetailLogs(limit, offset);
  const total = getRequestDetailLogCount();
  const enabled = await isDetailedLoggingEnabled();

  return NextResponse.json({ enabled, total, logs });
}

export async function POST(req: NextRequest) {
  const authError = await requireManagementAuth(req);
  if (authError) return authError;

  // A body that is not JSON is the caller's mistake: 400, and nothing changes.
  let body: { enabled?: unknown } | null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const enabled = body?.enabled === true || body?.enabled === "1";

  // updateSettings takes the awaited pre-write snapshot before its write; it covers both writes.
  await updateSettings({ call_log_pipeline_enabled: enabled });
  const databaseSettings = getUserDatabaseSettings();
  updateDatabaseSettings({
    logs: {
      ...databaseSettings.logs,
      detailedLogsEnabled: enabled,
      callLogPipelineEnabled: enabled,
    },
  });

  return NextResponse.json({
    success: true,
    enabled,
    message: enabled
      ? "Pipeline capture enabled. New request artifacts will include per-stage payloads."
      : "Pipeline capture disabled.",
  });
}
