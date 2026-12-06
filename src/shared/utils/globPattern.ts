/**
 * Shared glob → RegExp conversion.
 *
 * Extracted from `src/lib/db/modelComboMappings.ts` so client-side
 * code (which cannot import that module — it pulls in `getDbInstance` /
 * server-only DB wiring) can reuse the exact same pattern-matching semantics
 * instead of duplicating the regex-building logic (the repo's ReDoS
 * convention warns against duplicated ad-hoc regex construction).
 */

/**
 * Convert a simple glob pattern to a RegExp.
 * Supports `*` (any characters) and `?` (single character).
 * Case-insensitive matching. All regex specials are escaped before the glob
 * wildcards are substituted.
 */
export function globToRegex(pattern: string): RegExp {
  const toSource = (part: string) =>
    part
      .replace(/[.+^${}()|[\]\\]/g, "\\$&") // escape regex specials
      .replace(/\?/g, "."); // ? → .
  const parts = pattern.split("*");
  if (parts.length === 1) return new RegExp(`^${toSource(pattern)}$`, "i");
  // Each text between two `*` is taken at its first place, inside a lookahead that is never
  // backtracked into (`(?=(.*?x))\1`). `^.*x.*$` tried every split of the text, so a long model
  // name that did not match took time that grows with the square of its length. The first place
  // is always a right one, so the answers are the same.
  const middle = parts
    .slice(1, -1)
    .filter(Boolean)
    .map((part, index) => `(?=(.*?${toSource(part)}))\\${index + 1}`)
    .join("");
  const last = toSource(parts[parts.length - 1]);
  return new RegExp(`^${toSource(parts[0])}${middle}.*${last}$`, "i");
}
