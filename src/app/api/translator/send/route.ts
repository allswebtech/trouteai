import { NextResponse } from "next/server";
import {
  buildProviderUrl,
  buildProviderHeaders,
  detectFormat,
  getTargetFormat,
} from "@trouteai/open-sse/services/provider.ts";
import { getProviderConnections } from "@/lib/db/providers";
import { isConnectionUnavailableToAuxiliaryActivity } from "@/lib/exclusiveLeaseIsolation";
import { hydrateConnectionProviderSpecificData } from "@/sse/services/compatibleNodeBaseUrl";
import { toJsonErrorPayload } from "@/shared/utils/upstreamError";
import { logTranslationEvent } from "@/lib/translatorEvents";
import { translatorSendSchema } from "@/shared/validation/schemas";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import { safeOutboundFetch } from "@/shared/network/safeOutboundFetch";
import { getProviderOutboundGuard } from "@/shared/network/outboundUrlGuardPolicy";
import { sanitizeErrorMessage, sanitizeUpstreamDetails } from "@trouteai/open-sse/utils/error";
import {
  isDispatchableUrl,
  providerWithoutAddressMessage,
} from "@trouteai/open-sse/config/unknownProvider.ts";

function asProviderSpecificData(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function getProviderBaseUrl(providerSpecificData: unknown): string | undefined {
  if (!providerSpecificData || typeof providerSpecificData !== "object") return undefined;
  const baseUrl = (providerSpecificData as Record<string, unknown>).baseUrl;
  return typeof baseUrl === "string" && baseUrl.trim().length > 0 ? baseUrl : undefined;
}

export async function POST(request) {
  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      {
        success: false,
        error: {
          message: "Invalid request",
          details: [{ field: "body", message: "Invalid JSON body" }],
        },
      },
      { status: 400 }
    );
  }

  try {
    const startedAt = Date.now();
    const validation = validateBody(translatorSendSchema, rawBody);
    if (isValidationFailure(validation)) {
      return NextResponse.json({ success: false, error: validation.error }, { status: 400 });
    }
    const { provider, body, sourceFormat: declaredSourceFormat } = validation.data;

    const sourceFormat = declaredSourceFormat ?? detectFormat(body);
    let targetFormat = getTargetFormat(provider);

    // Get provider credentials from database
    const connections = await getProviderConnections({ provider });
    const connection = (
      await Promise.all(
        connections.map(async (candidate) => ({
          candidate,
          blocked: await isConnectionUnavailableToAuxiliaryActivity(String(candidate.id)),
        }))
      )
    ).find(({ candidate, blocked }) => candidate.isActive !== false && !blocked)?.candidate;

    if (!connection) {
      logTranslationEvent({
        provider,
        model: body.model || "test-model",
        sourceFormat,
        targetFormat,
        status: "error",
        statusCode: 400,
        latency: Date.now() - startedAt,
        endpoint: "/api/translator/send",
      });
      return NextResponse.json(
        {
          success: false,
          error: `No active connection found for provider: ${provider}. Available connections: ${connections.length}`,
        },
        { status: 400 }
      );
    }

    // Completed as the chat path does: an account of a custom node saved without the node's
    // base URL takes it from its node.
    const providerSpecificData = await hydrateConnectionProviderSpecificData({
      provider,
      providerSpecificData: asProviderSpecificData(connection.providerSpecificData) ?? {},
    });
    const credentials = {
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      copilotToken: connection.copilotToken,
      projectId: connection.projectId,
      providerSpecificData,
    };
    targetFormat = getTargetFormat(provider, providerSpecificData);

    // Build URL and headers using provider service
    const url = buildProviderUrl(provider, body.model || "test-model", true, {
      baseUrlIndex: 0,
      baseUrl: getProviderBaseUrl(providerSpecificData),
      providerSpecificData,
    });
    if (!isDispatchableUrl(url)) {
      // An id without a registry entry, or a custom node without its base URL, has no address
      // here: nothing is sent.
      return NextResponse.json(
        { success: false, error: providerWithoutAddressMessage(provider) },
        { status: 400 }
      );
    }
    const headers = buildProviderHeaders(provider, credentials, true, body);

    // Send request to provider: the same outbound guard as model discovery, no redirects
    const response = await safeOutboundFetch(url, {
      guard: getProviderOutboundGuard(),
      pinDns: true,
      allowRedirect: false,
      retry: false,
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errorText = await response.text();
      const normalizedUpstreamError = toJsonErrorPayload(
        errorText,
        `Provider error: ${response.status} ${response.statusText}`
      );
      logTranslationEvent({
        provider,
        model: body.model || "test-model",
        sourceFormat,
        targetFormat,
        status: "error",
        statusCode: response.status,
        latency: Date.now() - startedAt,
        endpoint: "/api/translator/send",
      });
      return NextResponse.json(
        {
          success: false,
          error: sanitizeErrorMessage(
            normalizedUpstreamError.error?.message ||
              `Provider error: ${response.status} ${response.statusText}`
          ),
          details: sanitizeUpstreamDetails(normalizedUpstreamError),
        },
        { status: response.status }
      );
    }

    logTranslationEvent({
      provider,
      model: body.model || "test-model",
      sourceFormat,
      targetFormat,
      status: "success",
      statusCode: 200,
      latency: Date.now() - startedAt,
      endpoint: "/api/translator/send",
    });

    // Return streaming response
    return new Response(response.body, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    console.error("Error sending request:", error);
    return NextResponse.json({ success: false, error: "Failed to send request" }, { status: 500 });
  }
}
