import { z } from "zod";

export const CliCatalogEntrySchema = z.object({
  category: z.enum(["code", "agent"]),
  vendor: z.string().min(1),
  baseUrlSupport: z.enum(["full", "partial", "none"]),

  id: z.string().min(1),
  name: z.string().min(1),
  icon: z.string().optional(),
  image: z.string().optional(),
  imageLight: z.string().optional(),
  imageDark: z.string().optional(),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/),
  description: z.string().min(1),
  docsUrl: z.string().min(1).optional(),
  configType: z.enum(["env", "custom", "guide", "custom-builder"]),
  envVars: z.record(z.string(), z.string()).optional(),
  modelAliases: z.array(z.string()).optional(),
  settingsFile: z.string().optional(),
  defaultCommand: z.string().optional(),
  defaultCommands: z.array(z.string()).optional(),
  defaultModels: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        alias: z.string(),
        envKey: z.string().optional(),
        defaultValue: z.string().optional(),
        isTopLevel: z.boolean().optional(),
      })
    )
    .optional(),
  guideSteps: z
    .array(
      z.object({
        step: z.number().int().positive(),
        title: z.string(),
        desc: z.string().optional(),
        value: z.string().optional(),
        copyable: z.boolean().optional(),
        type: z.enum(["apiKeySelector", "modelSelector"]).optional(),
      })
    )
    .optional(),
  codeBlock: z
    .object({ title: z.string().optional(), language: z.string(), code: z.string() })
    .optional(),
  notes: z
    .array(z.object({ type: z.enum(["info", "warning", "error", "cloudCheck"]), text: z.string() }))
    .optional(),
  requiresCloud: z.boolean().optional(),
  modelSelectionMode: z.enum(["single", "multiple"]).optional(),
  hideComboModels: z.boolean().optional(),
  previewConfigMode: z.string().optional(),
});

export type CliCatalogEntry = z.infer<typeof CliCatalogEntrySchema>;

export const CliCatalogSchema = z.record(z.string(), CliCatalogEntrySchema);

/** Cardinalidade obrigatória (Plano §3.1/§3.2 + D15). +1 (crush). */
// +1 (2026-07-02): "codewhale" added as a dual entry alongside "deepseek-tui"
// (CodeWhale is the actively-maintained successor to DeepSeek TUI).
// +1 (grok-build): xAI Grok Build TUI coding agent.
// +1 (zed): Zed editor's built-in agent via an OpenAI-compatible provider (`trouteai setup-zed`).
// +1 (openclaude): OpenClaude (Gitlawb/openclaude) guide card.
export const EXPECTED_CODE_COUNT = 23;
// +2: "omp" (Oh My Pi) and "letta" (Letta CLI) added as agent entries.
// +1: "prime-agent" (PrimeIntellect-ai/prime-agent) added as an agent entry.
// +1: "5dive" (5dive-ai/5dive) added as an agent entry.
// +1: "whycodes" (whycorporation/whycodes) added as an agent entry.
export const EXPECTED_AGENT_COUNT = 11;
