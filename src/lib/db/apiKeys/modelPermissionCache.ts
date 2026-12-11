const MODEL_PERMISSION_CACHE_TTL = 60 * 1000;

interface ModelPermissionCacheValue {
  allowed: boolean;
  timestamp: number;
  generation: number;
}

// Shared on globalThis with the other key caches (apiKeys.ts): the build may make one copy of this
// module per route bundle, and every copy must read and clear one map. A key group change clears
// it there too (apiKeyGroups.ts).
const _cacheHolder = globalThis as typeof globalThis & {
  __trouteaiApiKeyCaches?: { modelPermission?: Map<string, ModelPermissionCacheValue> };
};
const _modelPermissionCache = ((_cacheHolder.__trouteaiApiKeyCaches ??= {}).modelPermission ??=
  new Map<string, ModelPermissionCacheValue>());

function isFresh(
  entry: ModelPermissionCacheValue,
  now: number,
  currentGeneration: number,
): boolean {
  if (entry.generation !== currentGeneration) return false;
  if (now - entry.timestamp >= MODEL_PERMISSION_CACHE_TTL) return false;
  return true;
}

export function getCachedModelPermission(
  cacheKey: string,
  now: number,
  catalogGeneration: number,
): boolean | undefined {
  const entry = _modelPermissionCache.get(cacheKey);
  if (!entry) return undefined;

  if (!isFresh(entry, now, catalogGeneration)) {
    _modelPermissionCache.delete(cacheKey);
    return undefined;
  }

  return entry.allowed;
}

export function setCachedModelPermission(
  cacheKey: string,
  allowed: boolean,
  now: number,
  catalogGeneration: number,
): void {
  _modelPermissionCache.set(cacheKey, {
    allowed,
    timestamp: now,
    generation: catalogGeneration,
  });
}

export function evictModelPermissionCache(): void {
  if (_modelPermissionCache.size <= 1000) return;
  const entriesToRemove = Math.floor(1000 * 0.2);
  let i = 0;
  for (const key of _modelPermissionCache.keys()) {
    if (i++ >= entriesToRemove) break;
    _modelPermissionCache.delete(key);
  }
}

export function clearModelPermissionCache(): void {
  _modelPermissionCache.clear();
}
