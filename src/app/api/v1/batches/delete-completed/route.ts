import { CORS_HEADERS, handleCorsOptions } from "@/shared/utils/cors";
import { deleteBatch, deleteCompletedBatches, getFile, getTerminalBatches } from "@/lib/localDb";
import { NextResponse } from "next/server";
import { getApiKeyRequestScope } from "@/app/api/v1/_helpers/apiKeyScope";

export async function OPTIONS() {
  return handleCorsOptions();
}

// A key removes only the completed batches it could remove one by one (DELETE /v1/batches/{id}):
// its own and those of no key. The dashboard removes them all.
function deleteOwnCompletedBatches(apiKeyId: string) {
  const own = getTerminalBatches().filter(
    (batch) =>
      batch.status === "completed" &&
      (batch.apiKeyId === null || batch.apiKeyId === undefined || batch.apiKeyId === apiKeyId)
  );
  const fileIds = new Set<string>();
  for (const batch of own) {
    for (const fileId of [batch.inputFileId, batch.outputFileId, batch.errorFileId]) {
      if (fileId && getFile(fileId)) fileIds.add(fileId);
    }
  }
  let deletedBatches = 0;
  for (const batch of own) {
    if (deleteBatch(batch.id)) deletedBatches++;
  }
  return { deletedBatches, deletedFiles: fileIds.size };
}

export async function DELETE(request: Request) {
  const scope = await getApiKeyRequestScope(request);
  if (scope.rejection) return scope.rejection;

  // Allow session-authenticated (dashboard) requests; for API-key requests, require a key
  if (!scope.isSessionAuth && !scope.apiKeyId) {
    return NextResponse.json(
      { error: { message: "Authentication required", type: "invalid_request_error" } },
      { status: 401, headers: CORS_HEADERS }
    );
  }

  const result = scope.isSessionAuth
    ? deleteCompletedBatches()
    : deleteOwnCompletedBatches(scope.apiKeyId as string);

  return NextResponse.json(
    { deleted: true, deletedBatches: result.deletedBatches, deletedFiles: result.deletedFiles },
    { headers: CORS_HEADERS }
  );
}
