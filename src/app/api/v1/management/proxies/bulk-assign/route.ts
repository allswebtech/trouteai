import { handleBulkProxyAssignment } from "@/lib/api/bulkProxyAssignment";
import { requireManagementWriteAuth } from "@/app/api/v1/_helpers/managementWriteAuth";

export async function PUT(request: Request) {
  // A write that rides on the dashboard cookie must come from the dashboard's own page.
  const authError = await requireManagementWriteAuth(request);
  if (authError) return authError;
  return handleBulkProxyAssignment(request);
}
