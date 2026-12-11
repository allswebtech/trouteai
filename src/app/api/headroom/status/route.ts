import { getCachedSettings } from "@/lib/db/settings";
import {
  DEFAULT_HEADROOM_PORT,
  DEFAULT_HEADROOM_URL,
  getHeadroomStatus,
  parsePortFromHeadroomUrl,
} from "@/lib/headroom/detect";
import { getManagedPid } from "@/lib/headroom/process";
import { createErrorResponse } from "@/lib/api/errorResponse";
import { sanitizeErrorMessage } from "@trouteai/open-sse/utils/error";
import { getRequestPeerLocality } from "@/shared/utils/apiAuth";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  try {
    const settings = await getCachedSettings();
    const url =
      typeof settings.headroomUrl === "string" && settings.headroomUrl
        ? settings.headroomUrl
        : DEFAULT_HEADROOM_URL;
    // The binary probes spawn on the host (`which`, `python --version`), but this route
    // stays remote-reachable for the dashboard: only loopback/LAN callers run them
    // (class, call-site gate).
    const allowLocalProbe = getRequestPeerLocality(request) !== "remote";
    const status = await getHeadroomStatus(url, { allowLocalProbe });
    const port = parsePortFromHeadroomUrl(url) ?? DEFAULT_HEADROOM_PORT;
    const managedPid =
      allowLocalProbe && status.localUrl ? await getManagedPid(port, status.running) : null;
    return Response.json({ ...status, url, managedPid });
  } catch (error) {
    return createErrorResponse({
      status: 500,
      message: sanitizeErrorMessage(error),
      type: "server_error",
    });
  }
}
