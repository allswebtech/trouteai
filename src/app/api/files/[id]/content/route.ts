import { NextResponse } from "next/server";
import { getFile, getFileContent } from "@/lib/localDb";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  const { id } = await params;
  const file = getFile(id);

  if (!file) {
    return NextResponse.json(
      { error: { message: "File not found", type: "invalid_request_error" } },
      { status: 404 }
    );
  }

  const content = getFileContent(id);
  if (!content) {
    return NextResponse.json(
      { error: { message: "File content not found", type: "invalid_request_error" } },
      { status: 404 }
    );
  }

  const filename = file.filename || id;
  // A header value cannot carry a character outside bytes 0-255 or a line break, and a quote
  // would end the parameter. Such a name goes out as a safe name plus the full name in
  // filename* (as in the /v1 twin of this route); a plain name keeps its header as it was.
  const needsEncoding = /[^\x20-\x7e]|["\\]/.test(filename);
  const disposition = needsEncoding
    ? `attachment; filename="${filename.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(filename)}`
    : `attachment; filename="${filename}"`;
  return new Response(content as unknown as BodyInit, {
    headers: {
      "Content-Type": file.mimeType || "application/octet-stream",
      "Content-Disposition": disposition,
    },
  });
}
