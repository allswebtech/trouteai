import { z } from "zod";
import {
  ACCOUNT_FALLBACK_STRATEGY_VALUES,
  ROUTING_STRATEGY_VALUES,
} from "@/shared/constants/routingStrategies";
import { SUPPORTED_BATCH_ENDPOINTS } from "@/shared/constants/batchEndpoints";
import { MAX_REQUEST_BODY_LIMIT_MB, MIN_REQUEST_BODY_LIMIT_MB } from "@/shared/constants/bodySize";
import { COMBO_CONFIG_MODES } from "@/shared/constants/comboConfigMode";
import { providerAllowsOptionalApiKey } from "@/shared/constants/providers";
import { HIDEABLE_SIDEBAR_ITEM_IDS } from "@/shared/constants/sidebarVisibility";
import { OMP_ROLE_IDS } from "@/shared/constants/ompRoles";
import {
  isForbiddenUpstreamHeaderName,
  isForbiddenCustomHeaderName,
} from "@/shared/constants/upstreamHeaders";
import { MAX_TIMER_TIMEOUT_MS } from "@/shared/utils/runtimeTimeouts";

export const cliBackupMutationSchema = z
  .object({
    tool: z.string().trim().min(1).optional(),
    toolId: z.string().trim().min(1).optional(),
    backupId: z.string().trim().min(1, "tool and backupId are required"),
  })
  .superRefine((value, ctx) => {
    if (!value.tool && !value.toolId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "tool and backupId are required",
        path: ["tool"],
      });
    }
  });

export const envKeySchema = z
  .string()
  .trim()
  .min(1, "Environment key is required")
  .max(120)
  .regex(/^[A-Z_][A-Z0-9_]*$/, "Invalid environment key format");

export const envValueSchema = z
  .union([z.string(), z.number(), z.boolean()])
  .transform((value) => String(value))
  .refine((value) => value.length > 0, "Environment value is required")
  .refine((value) => value.length <= 10_000, "Environment value is too long");

export const cliSettingsEnvSchema = z.object({
  env: z
    .record(envKeySchema, envValueSchema)
    .refine((value) => Object.keys(value).length > 0, "env must contain at least one key"),
});

export const cliModelConfigSchema = z.object({
  baseUrl: z.string().trim().min(1, "baseUrl and model are required"),
  apiKey: z.string().nullable().optional(),
  model: z.string().trim().min(1, "baseUrl and model are required"),
  reasoningEffort: z.enum(["none", "low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
  wireApi: z.enum(["chat", "responses"]).optional(),
  modelMappings: z.record(z.string().trim().min(1), z.string().trim().min(1)).optional(),
});

export const codexContextWindowSchema = z.number().int().positive().max(100_000_000).nullable();

/**
 * Codex variant of `cliModelConfigSchema`. `modelCatalog: true` also writes an
 * TRouteAI `model_catalog_json` so Codex's `/model` picker lists routable ids.
 * A custom context window also needs a catalog entry for the selected model.
 */
export const codexSettingsConfigSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("desktop"),
    baseUrl: z
      .string()
      .trim()
      .pipe(z.url({ protocol: /^https?$/ }))
      .refine((url) => {
        const { username, password } = new URL(url);
        return !username && !password;
      }, "Use TROUTEAI_API_KEY for gateway credentials"),
  }),
  cliModelConfigSchema.extend({
    mode: z.literal("cli").default("cli"),
    modelCatalog: z.boolean().optional(),
    contextWindow: codexContextWindowSchema.optional(),
    /**
     * When true, bare GPT Image ids that Codex also serves are dispatched through
     * the ChatGPT OAuth image route, and Codex subprocesses receive the gateway
     * image env. Omitted leaves the current switch untouched. Qualified ids
     * (`openai/gpt-image-2`, `cx/gpt-image-2`) are never rewritten.
     */
    nativeImages: z.boolean().optional(),
  }),
]);

/**
 * Multi-model variant of `cliModelConfigSchema`. Adds optional `models`
 * (array of strings, takes precedence over `model`) and `activeModel`
 * (string id to promote to first position), for the Factory Droid CLI tool.
 */
export const cliMultiModelConfigSchema = cliModelConfigSchema.extend({
  models: z.array(z.string().trim().min(1)).optional(),
  activeModel: z.string().optional(),
});

export const cliAuthOnlyConfigSchema = z.object({
  baseUrl: z.string().trim().min(1, "baseUrl is required"),
  apiKey: z.string().nullable().optional(),
  overwrite: z.boolean().optional(),
});

/**
 * omp-settings POST body: the auth-only shape plus optional `modelRoles`
 * assignments. Each value is an TRouteAI model id (written as
 * `trouteai/<id>`), or null/"" to unset a role TRouteAI owns.
 */
export const ompSettingsSchema = cliAuthOnlyConfigSchema.extend({
  roles: z
    .partialRecord(
      z.enum(OMP_ROLE_IDS),
      z
        .string()
        .trim()
        .max(256, "model id is too long")
        // Reject newlines/control chars: the id is written verbatim into config.yml.
        .regex(/^[^\u0000-\u001f\u007f]*$/, "model id must be a single line")
        .nullable()
    )
    .optional(),
});
