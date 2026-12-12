/**
 * A model id is part of the upstream URL for many providers (`.../models/{id}:generateContent`,
 * `.../deployments/{id}/chat/completions`, ...), so it must not be able to change that path. The
 * URL parser folds `%2e%2e` into a dot-segment, ends the path at `#` and starts a query at `?`,
 * which lets a caller aim a request that carries the operator's credential at another endpoint of
 * the provider, or swap the model for one their key is not allowed to use while the name they
 * sent still matches an allow-list pattern.
 *
 * Returns true when `modelId` contains a query or fragment delimiter, a backslash, a
 * percent-encoded dot, slash, backslash, `#`, `?` or NUL, or a `.` / `..` path segment. Slashes,
 * colons, `@`, brackets and dots inside names are ordinary in model ids and are allowed.
 */
export function hasUnsafeModelIdSyntax(modelId: string): boolean {
  if (/[?#\\]/.test(modelId)) return true;
  if (/%(?:2e|2f|5c|23|3f|00)/i.test(modelId)) return true;
  return modelId.split("/").some((segment) => segment === "." || segment === "..");
}

/**
 * The stricter form for a model id that is the whole tail of a provider URL's path
 * (`<fixed host>/.../<model>`): `/`-separated segments of letters, digits and `_ . - + @ : ~`,
 * each starting with anything but a dot, so no `.` or `..` segment, no `%`, `?`, `#`, `\` or
 * space. The pattern is anchored and has no class that matches "anything else", so static
 * analysis sees it as the check it is; segments are split by `/`, so it runs in linear time.
 *
 * @returns the id unchanged, or null when it is not such a plain model path
 */
const MODEL_URL_PATH =
  /^[A-Za-z0-9_@+:~-][A-Za-z0-9_.@+:~-]*(?:\/[A-Za-z0-9_@+:~-][A-Za-z0-9_.@+:~-]*)*$/;

export function modelIdUrlPath(modelId: unknown): string | null {
  if (typeof modelId !== "string" || !MODEL_URL_PATH.test(modelId)) return null;
  return modelId;
}
