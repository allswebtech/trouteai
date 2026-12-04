/**
 * Models an upstream said do not exist (404), with its own words, per provider. While the model
 * is locked for that (accountFallback lockModel "model_not_found"), a request for it answers the
 * same 404 with these words, never a usage limit: the cause is the model name.
 */
const missing = new Map<string, { message: string; until: number }>();
const MAX_ENTRIES = 500;

const key = (provider: string, model: string) => `${provider}\u0000${model}`;

export function noteMissingModel(
  provider: string | null | undefined,
  model: string | null | undefined,
  message: string,
  ttlMs: number
): void {
  if (!provider || !model) return;
  if (missing.size >= MAX_ENTRIES) {
    const oldest = missing.keys().next().value;
    if (oldest !== undefined) missing.delete(oldest);
  }
  missing.set(key(provider, model), { message: String(message || ""), until: Date.now() + ttlMs });
}

/** The upstream's words for a model it said does not exist, while that still holds. */
export function missingModelMessage(
  provider: string | null | undefined,
  model: string | null | undefined
): string | null {
  if (!provider || !model) return null;
  const entry = missing.get(key(provider, model));
  if (!entry) return null;
  if (entry.until <= Date.now()) {
    missing.delete(key(provider, model));
    return null;
  }
  return entry.message;
}

/** The client's text for it: the upstream's words, said as a missing model. */
export function missingModelSentence(model: string, upstreamMessage: string | null): string {
  const said = String(upstreamMessage || "").trim();
  if (said && /model/i.test(said) && /(not found|does not exist|not exist|model:)/i.test(said)) {
    return said;
  }
  return said
    ? `Model not found: ${model} (the provider said: ${said})`
    : `Model not found: ${model} does not exist at the provider`;
}
