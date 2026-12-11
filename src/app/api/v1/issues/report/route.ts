import { NextResponse } from "next/server";
import { z } from "zod";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import { safeOutboundFetch } from "@/shared/network/safeOutboundFetch";
import { sanitizeErrorMessage } from "@trouteai/open-sse/utils/error";

const GITHUB_API_ORIGIN = "https://api.github.com";
// owner/repo as GitHub names them; anything else (a dot segment among them) would change the
// API path.
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9-]{1,39}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

const reportSchema = z.object({
  title: z.string().min(1).max(300),
  provider: z.string().max(80).optional(),
  accountId: z.string().max(120).optional(),
  requestId: z.string().max(200).optional(),
  errorCode: z.string().max(100).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  labels: z.array(z.string().max(50)).optional(),
});

/**
 * POST /api/v1/issues/report
 *
 * Optionally report a quota-exceeded or key-issuance failure event to GitHub.
 *
 * Requires GITHUB_ISSUES_REPO (format: owner/repo) and GITHUB_ISSUES_TOKEN
 * environment variables to be set. If not configured, returns 202 (accepted but
 * logged only).
 *
 * It files the issue with the operator's GITHUB_ISSUES_TOKEN, so it takes the management
 * credential like the registered-keys and limits routes — see ../../registered-keys/route.ts
 * for why the guard is explicit here.
 */
export async function POST(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const validation = validateBody(reportSchema, rawBody);
  if (isValidationFailure(validation)) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  const {
    title,
    provider,
    accountId,
    requestId,
    errorCode,
    details,
    labels = [],
  } = validation.data;

  const repo = process.env.GITHUB_ISSUES_REPO;
  const token = process.env.GITHUB_ISSUES_TOKEN;

  // ── Structured body for the GitHub issue ──
  const issueBody = [
    `## ${errorCode ?? "Key Issuance Event"}`,
    "",
    "| Field | Value |",
    "|-------|-------|",
    provider ? `| Provider | \`${provider}\` |` : null,
    accountId ? `| Account ID | \`${accountId}\` |` : null,
    requestId ? `| Request ID | \`${requestId}\` |` : null,
    errorCode ? `| Error Code | \`${errorCode}\` |` : null,
    `| Reported At | ${new Date().toISOString()} |`,
    "",
    details ? "### Details\n```json\n" + JSON.stringify(details, null, 2) + "\n```" : null,
    "",
    "_Auto-reported by TRouteAI Registered Key Issuer_",
  ]
    .filter(Boolean)
    .join("\n");

  // ── Log locally regardless ──
  console.log(
    `[issues/report] title="${title}" errorCode=${errorCode ?? "—"} provider=${provider ?? "—"} accountId=${accountId ?? "—"}`
  );

  if (repo && !GITHUB_REPO_PATTERN.test(repo)) {
    return NextResponse.json(
      { logged: true, githubIssueCreated: false, reason: "GITHUB_ISSUES_REPO is not owner/repo" },
      { status: 202 }
    );
  }

  if (!repo || !token) {
    // No GitHub config — log only
    return NextResponse.json(
      {
        logged: true,
        githubIssueCreated: false,
        reason: !repo ? "GITHUB_ISSUES_REPO not configured" : "GITHUB_ISSUES_TOKEN not configured",
      },
      { status: 202 }
    );
  }

  // ── Create GitHub issue ──
  try {
    const ghRes = await safeOutboundFetch(new URL(`/repos/${repo}/issues`, GITHUB_API_ORIGIN), {
      method: "POST",
      timeoutMs: 15000,
      allowRedirect: false,
      retry: false,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: `[Key Issuer] ${title}`,
        body: issueBody,
        labels: ["key-issuer", "automated", ...labels],
      }),
    });

    if (!ghRes.ok) {
      const errText = await ghRes.text().catch(() => "");
      console.error(
        `[issues/report] GitHub API error ${ghRes.status}: ${sanitizeErrorMessage(errText.slice(0, 500))}`
      );
      return NextResponse.json(
        { logged: true, githubIssueCreated: false, githubError: ghRes.status },
        { status: 207 }
      );
    }

    const ghData = await ghRes.json();
    return NextResponse.json({
      logged: true,
      githubIssueCreated: true,
      githubIssueUrl: ghData.html_url,
      githubIssueNumber: ghData.number,
    });
  } catch (err) {
    console.error(
      "[issues/report] GitHub fetch failed:",
      sanitizeErrorMessage(err instanceof Error ? err.message : String(err))
    );
    return NextResponse.json(
      { logged: true, githubIssueCreated: false, error: "GitHub request failed" },
      { status: 207 }
    );
  }
}
