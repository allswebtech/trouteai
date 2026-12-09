import { listProxies } from "@/lib/localDb";
import {
  handleProxyCreate,
  handleProxyDelete,
  handleProxyUpdate,
  resolveProxyLookupResponse,
} from "@/lib/api/proxyRegistryRouteHandlers";
import { createErrorResponseFromUnknown } from "@/lib/api/errorResponse";
import { requireManagementWriteAuth } from "@/app/api/v1/_helpers/managementWriteAuth";
import { parseIntegerQueryParam } from "@/lib/api/queryIntegerParam";

/** limit and offset, or the 400 answer when one is not an integer. */
function toPagination(
  searchParams: URLSearchParams
): { ok: true; limit: number; offset: number } | { ok: false; response: Response } {
  const parsedLimit = parseIntegerQueryParam(searchParams, "limit", 50);
  if (parsedLimit.ok === false) return { ok: false, response: parsedLimit.response };
  const parsedOffset = parseIntegerQueryParam(searchParams, "offset", 0);
  if (parsedOffset.ok === false) return { ok: false, response: parsedOffset.response };
  return {
    ok: true,
    limit: Math.max(1, Math.min(200, parsedLimit.value)),
    offset: Math.max(0, parsedOffset.value),
  };
}

export async function GET(request: Request) {
  const authError = await requireManagementWriteAuth(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const lookupResponse = await resolveProxyLookupResponse(searchParams, "where_used");
    if (lookupResponse) return lookupResponse;

    const pagination = toPagination(searchParams);
    if (pagination.ok === false) return pagination.response;
    const { limit, offset } = pagination;
    const result = await listProxies({ includeSecrets: false, limit, offset });
    return Response.json({
      items: result.items,
      page: { limit, offset, total: result.total },
    });
  } catch (error) {
    return createErrorResponseFromUnknown(error, "Failed to load proxies");
  }
}

export async function POST(request: Request) {
  const authError = await requireManagementWriteAuth(request);
  if (authError) return authError;
  return handleProxyCreate(request);
}

export async function PATCH(request: Request) {
  const authError = await requireManagementWriteAuth(request);
  if (authError) return authError;
  return handleProxyUpdate(request);
}

export async function DELETE(request: Request) {
  const authError = await requireManagementWriteAuth(request);
  if (authError) return authError;
  return handleProxyDelete(request);
}
