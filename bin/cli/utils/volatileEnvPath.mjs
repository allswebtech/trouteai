import { join, sep } from "node:path";

import { parseEnvFile } from "../../../scripts/build/sync-env.mjs";

/**
 * A `.env` inside the installed package directory does not survive an update:
 * `npm i -g` replaces that directory wholesale. The start script reads such a file
 * (it looks in the working folder first, and the `trouteai` command runs from the
 * package folder), and so does Next's own `.env` loader, so values set there work
 * until the next update and then are gone.
 *
 * Returns the warning to print, or null when there is nothing worth saying.
 *
 * Two conditions, both required, so a development checkout never sees this:
 *  - the file sits inside the package root, and that root is inside a
 *    `node_modules` directory — i.e. an installed package, not a checkout;
 *  - the file actually supplied at least one value. A value already set in the
 *    environment (the `trouteai` command loads DATA_DIR/.env into it first) wins,
 *    so a file entirely shadowed by the durable one supplied nothing, and losing it
 *    costs nothing. Values equal to the `.env.example` template's come back with
 *    the template on update too; only values that differ from it are at risk.
 *
 * @param {{ envPath: string, packageRoot: string, durableEnvPath: string, suppliedKeys: boolean, suppliedValues?: Map<string, string | undefined> }} args
 * @returns {string | null}
 */
export function describeVolatileEnvWarning({
  envPath,
  packageRoot,
  durableEnvPath,
  suppliedKeys,
  suppliedValues,
}) {
  if (!suppliedKeys) return null;
  if (envPath === durableEnvPath) return null;
  if (!isInsideInstalledPackage(packageRoot)) return null;
  if (!envPath.startsWith(packageRoot + sep)) return null;
  if (suppliedValues && suppliesOnlyTemplateDefaults(packageRoot, suppliedValues)) return null;

  return (
    `${envPath} lives inside the installed package: updating TRouteAI replaces it. ` +
    `Move the values you set to ${durableEnvPath}, which updates leave alone.`
  );
}

/** True when the path sits under a `node_modules` directory. */
function isInsideInstalledPackage(dir) {
  return typeof dir === "string" && dir.split(sep).includes("node_modules");
}

/** Missing template evidence must never hide an at-risk configuration. */
function suppliesOnlyTemplateDefaults(packageRoot, suppliedValues) {
  const defaults = parseEnvFile(join(packageRoot, ".env.example"));
  if (defaults.size === 0) return false;
  return [...suppliedValues].every(
    ([key, value]) => defaults.has(key) && defaults.get(key) === value
  );
}
