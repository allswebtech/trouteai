import { NextResponse } from "next/server";
import { getProviderConnections } from "@/lib/localDb";
import { isApiKeyRevealEnabled, maskStoredApiKey } from "@/lib/apiKeyExposure";
import { sanitizeProviderSpecificDataForResponse } from "@/lib/providers/requestDefaults";

// GET /api/providers/client - List all connections for the dashboard's account lists. The pages
// read names, providers, status and plan fields, never a credential, so secrets are masked the
// same way as in GET /api/providers.
export async function GET() {
  try {
    const connections = await getProviderConnections();
    const revealKeys = isApiKeyRevealEnabled();

    const clientConnections = connections.map((c) => ({
      ...c,
      apiKey: revealKeys ? c.apiKey : c.apiKey ? maskStoredApiKey(c.apiKey) : undefined,
      accessToken: undefined,
      refreshToken: undefined,
      idToken: undefined,
      providerSpecificData: c.providerSpecificData
        ? sanitizeProviderSpecificDataForResponse(c.providerSpecificData)
        : undefined,
    }));

    return NextResponse.json({ connections: clientConnections });
  } catch (error) {
    console.log("Error fetching providers for client:", error);
    return NextResponse.json({ error: "Failed to fetch providers" }, { status: 500 });
  }
}
