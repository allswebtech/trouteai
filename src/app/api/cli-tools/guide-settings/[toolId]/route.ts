import { NextResponse } from "next/server";
import fs from "fs/promises";
import path from "path";
import os from "os";
import * as yaml from "js-yaml";
import { requireCliToolsAuth } from "@/lib/api/requireCliToolsAuth";
import { getRuntimePorts } from "@/lib/runtime/ports";
import { getCliPrimaryConfigPath, getOpenCodeConfigPath } from "@/shared/services/cliRuntime";
import { mergeOpenCodeConfigText } from "@/shared/services/opencodeConfig";
import { guideSettingsSaveSchema } from "@/shared/validation/schemas";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import { resolveApiKey, getOrCreateApiKey } from "@/shared/services/apiKeyResolver";
import { stripTrailingSlashes } from "@trouteai/open-sse/utils/urlSanitize.ts";
import { sanitizeErrorMessage } from "@trouteai/open-sse/utils/error";
import { guardCliConfigWrite } from "@/lib/api/cliConfigWriteGuard";
import {
  configClobberRefusalResponse,
  parseJsonObject,
  parseYamlObject,
  readExistingConfig,
} from "../../_lib/readExistingConfig";

/**
 * Where each guide tool's config lands, and the host command that writes the
 * same thing when TRouteAI itself runs in a container.
 */
const GUIDE_TOOL_TARGETS: Record<string, { resolve: () => string; hostCommand: string }> = {
  continue: {
    resolve: () => path.join(os.homedir(), ".continue", "config.json"),
    hostCommand: "trouteai setup-continue",
  },
  opencode: {
    resolve: () => getOpenCodeConfigPath(),
    hostCommand: "trouteai setup-opencode",
  },
  hermes: {
    resolve: () =>
      getCliPrimaryConfigPath("hermes") || path.join(os.homedir(), ".hermes", "config.yaml"),
    hostCommand: "trouteai config set hermes",
  },
};

/**
 * POST /api/cli-tools/guide-settings/:toolId
 *
 * Save configuration for guide-based tools that have config files.
 * Currently supports: continue, opencode
 */
export async function GET(request, { params }) {
  // cli-tools routes require the shared management auth guard on every exported handler.
  const authError = await requireCliToolsAuth(request, { alwaysRequireAuth: true });
  if (authError) return authError;
  void params;
  return NextResponse.json({ error: "GET not supported for this tool" }, { status: 400 });
}

export async function POST(request, { params }) {
  const authError = await requireCliToolsAuth(request, { alwaysRequireAuth: true });
  if (authError) return authError;

  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      {
        error: {
          message: "Invalid request",
          details: [{ field: "body", message: "Invalid JSON body" }],
        },
      },
      { status: 400 }
    );
  }

  const { toolId } = await params;
  const validation = validateBody(guideSettingsSaveSchema, rawBody);
  if (isValidationFailure(validation)) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }
  const { baseUrl, model, models, modelLabels, catalog } = validation.data;
  // Extract keyId BEFORE validation — Zod strips unknown fields!
  const apiKeyId = typeof rawBody?.keyId === "string" ? rawBody.keyId.trim() : null;

  // An own property only, so "constructor" or "toString" is an unknown tool too. Both refusals
  // come before the key below: a save that writes nothing must not leave a new key behind.
  const target = Object.hasOwn(GUIDE_TOOL_TARGETS, toolId) ? GUIDE_TOOL_TARGETS[toolId] : null;
  if (!target) {
    return NextResponse.json(
      { error: `Direct config save not supported for: ${toolId}` },
      { status: 400 }
    );
  }
  const refusal = guardCliConfigWrite(target.resolve(), {
    toolLabel: toolId,
    hostCommand: target.hostCommand,
  });
  if (refusal) return refusal;

  // If no keyId provided, auto-create a valid DB-backed key instead of using placeholder
  const apiKey = apiKeyId
    ? await resolveApiKey(apiKeyId, validation.data.apiKey)
    : await getOrCreateApiKey();

  try {
    switch (toolId) {
      case "continue":
        return await saveContinueConfig({ baseUrl, apiKey, model });
      case "opencode":
        // OpenCode config was never saved because only 'continue' was handled here.
        // OpenCode reads opencode.jsonc/opencode.json — update the active native config.
        return await saveOpenCodeConfig({ baseUrl, apiKey, model, models, modelLabels, catalog });
      case "hermes":
        return await saveHermesConfig({ baseUrl, apiKey, model });
      // hermes-agent now uses the dedicated /api/cli-tools/hermes-agent-settings endpoint
      default:
        return NextResponse.json(
          { error: `Direct config save not supported for: ${toolId}` },
          { status: 400 }
        );
    }
  } catch (error) {
    const refusal = configClobberRefusalResponse(error);
    if (refusal) return refusal;
    return NextResponse.json(
      { error: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)) },
      { status: 500 }
    );
  }
}

// `models` is merged into below; a non-array value cannot be merged without
// discarding it, so refuse it like an unparsable file.
function parseContinueConfig(raw: string): Record<string, any> {
  const parsed = parseJsonObject(raw);
  if (parsed.models != null && !Array.isArray(parsed.models)) {
    throw new TypeError("config.json `models` must be an array");
  }
  return parsed;
}

/**
 * Save Continue config to ~/.continue/config.json
 * Merges with existing config if present.
 */
async function saveContinueConfig({ baseUrl, apiKey, model }) {
  const { apiPort } = getRuntimePorts();
  const configPath = path.join(os.homedir(), ".continue", "config.json");
  const configDir = path.dirname(configPath);

  // Ensure dir exists
  await fs.mkdir(configDir, { recursive: true });

  // Read existing config if any. Only a missing file starts fresh — invalid
  // JSON (or a non-array `models`) is refused (409) instead of being replaced.
  const existingConfig: Record<string, any> =
    (await readExistingConfig(configPath, parseContinueConfig)) ?? {};

  // Build the TRouteAI model entry
  const normalizedBaseUrl = stripTrailingSlashes(String(baseUrl || "").trim());
  const routerModel = {
    apiBase: normalizedBaseUrl,
    title: model,
    model: model,
    provider: "openai",
    apiKey: apiKey || "sk_trouteai",
    trouteaiManaged: true,
  };

  // Merge into existing models array
  const models = existingConfig.models || [];

  function normalizeApiBase(value: unknown): string {
    return stripTrailingSlashes(String(value || "").trim()).toLowerCase();
  }

  // Check if TRouteAI entry already exists and update it, or add new
  const existingIdx = models.findIndex(
    (m) =>
      m &&
      (m.trouteaiManaged === true ||
        normalizeApiBase(m.apiBase) === normalizedBaseUrl.toLowerCase() ||
        normalizeApiBase(m.apiBase).includes("trouteai") ||
        normalizeApiBase(m.apiBase).includes(`localhost:${apiPort}`) ||
        normalizeApiBase(m.apiBase).includes(`127.0.0.1:${apiPort}`) ||
        String(m.apiKey || "")
          .toLowerCase()
          .includes("sk_trouteai"))
  );

  if (existingIdx >= 0) {
    models[existingIdx] = routerModel;
  } else {
    models.push(routerModel);
  }

  existingConfig.models = models;

  // Write back
  await fs.writeFile(configPath, JSON.stringify(existingConfig, null, 2), "utf-8");

  return NextResponse.json({
    success: true,
    message: `Continue config saved to ${configPath}`,
    configPath,
  });
}

/**
 * Save OpenCode config to the active opencode.jsonc/opencode.json on ALL platforms
 * (XDG_CONFIG_HOME aware). OpenCode uses XDG `~/.config` even on Windows
 * (%USERPROFILE%\.config), NOT %APPDATA%.
 *
 * OpenCode was silently failing because this handler was missing.
 */
async function saveOpenCodeConfig({ baseUrl, apiKey, model, models, modelLabels, catalog }) {
  const configPath = getOpenCodeConfigPath();
  const configDir = path.dirname(configPath);

  // Ensure config directory exists
  await fs.mkdir(configDir, { recursive: true });

  const normalizedBaseUrl = stripTrailingSlashes(String(baseUrl || "").trim());

  // Read existing JSONC/JSON text to preserve unrelated config formatting and fields.
  let existingConfigText = "";
  try {
    existingConfigText = await fs.readFile(configPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // File doesn't exist — start fresh.
  }

  const nextConfigText = mergeOpenCodeConfigText(existingConfigText, {
    baseUrl: normalizedBaseUrl,
    apiKey,
    model,
    models,
    modelLabels,
    catalog,
  });

  await fs.writeFile(configPath, nextConfigText, "utf-8");

  return NextResponse.json({
    success: true,
    message: `OpenCode config saved to ${configPath}`,
    configPath,
  });
}

/**
 * Save Hermes config to ~/.hermes/config.yaml
 *
 * Hermes stores its primary routing settings in YAML. Preserve any existing
 * keys, but make sure the TRouteAI provider entry is present and selected.
 */
async function saveHermesConfig({ baseUrl, apiKey, model }) {
  const configPath =
    getCliPrimaryConfigPath("hermes") || path.join(os.homedir(), ".hermes", "config.yaml");
  const configDir = path.dirname(configPath);

  await fs.mkdir(configDir, { recursive: true });

  const normalizedBaseUrl = stripTrailingSlashes(String(baseUrl || "").trim());
  const providerBaseUrl = normalizedBaseUrl.endsWith("/v1")
    ? normalizedBaseUrl
    : `${normalizedBaseUrl}/v1`;

  if (!model) {
    return NextResponse.json({ error: "model is required for Hermes" }, { status: 400 });
  }
  const selectedModel = model;

  // Only a missing file starts fresh. Unparsable YAML, or YAML whose top level
  // is not a mapping, is refused (409) instead of being replaced.
  const existingConfig: Record<string, any> =
    (await readExistingConfig(configPath, parseYamlObject)) ?? {};

  const nextConfig = {
    ...existingConfig,
    model: {
      ...(existingConfig.model || {}),
      default: selectedModel,
      provider: "trouteai",
      base_url: providerBaseUrl,
    },
    providers: {
      ...(existingConfig.providers || {}),
      trouteai: {
        ...((existingConfig.providers && existingConfig.providers.trouteai) || {}),
        base_url: providerBaseUrl,
        api_key:
          apiKey ||
          (existingConfig.providers &&
            existingConfig.providers.trouteai &&
            existingConfig.providers.trouteai.api_key) ||
          "",
      },
    },
  };

  await fs.writeFile(configPath, yaml.dump(nextConfig, { lineWidth: -1 }), "utf-8");

  return NextResponse.json({
    success: true,
    message: `Hermes config saved to ${configPath}`,
    configPath,
  });
}
