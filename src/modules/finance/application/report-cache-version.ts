import type { CacheUtilsService } from '../../../common/cache/cache-utils.service';

/**
 * Every cached figure derived from the ledger or bookings carries this per-tenant version in its key,
 * so one bump after a write makes all of them stale at once.
 */
const versionKey = (tenantId: string): string => `finance:version:${tenantId}`;
const VERSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function getReportCacheVersion(cache: CacheUtilsService, tenantId: string): Promise<string> {
  let version = await cache.get<string>(versionKey(tenantId));
  if (!version) {
    version = Date.now().toString();
    await cache.set(versionKey(tenantId), version, 0); // no expiry
  }
  return version;
}

export async function bumpReportCacheVersion(cache: CacheUtilsService, tenantId: string): Promise<void> {
  await cache.set(versionKey(tenantId), Date.now().toString(), VERSION_TTL_MS);
}
