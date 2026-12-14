import fs from "node:fs";
import path from "node:path";

export const DEFAULT_FINGERPRINT_CACHE_TTL_MS = 5 * 60 * 1000;

function statSignature(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return "0:0:0";
  try {
    const st = fs.statSync(filePath, { bigint: true });
    return `${st.ino}:${st.mtimeNs}:${st.size}`;
  } catch {
    return "0:0:0";
  }
}

/**
 * Compute an O(1) stat fingerprint across an actor's personal Fossil DB (+ WAL),
 * the company Fossil DB (+ WAL), and optional auxiliary files/directories.
 * Missing files (ENOENT) resolve safely to "0:0:0".
 */
export function fossilFingerprint(
  actorHome,
  companyFossilPath = null,
  extraPaths = [],
) {
  const personalPath =
    typeof actorHome === "string" && actorHome.trim()
      ? path.join(actorHome, ".fx", "instances", "personal.fossil")
      : null;
  const personalWalPath = personalPath ? `${personalPath}-wal` : null;
  const resolvedCompanyPath =
    typeof companyFossilPath === "string" && companyFossilPath.trim()
      ? companyFossilPath
      : typeof actorHome === "string" && actorHome.trim()
        ? path.join(actorHome, ".fx", "instances", "company.fossil")
        : null;
  const companyWalPath = resolvedCompanyPath
    ? `${resolvedCompanyPath}-wal`
    : null;

  const parts = [
    `p=${statSignature(personalPath)}`,
    `pw=${statSignature(personalWalPath)}`,
    `c=${statSignature(resolvedCompanyPath)}`,
    `cw=${statSignature(companyWalPath)}`,
  ];
  if (Array.isArray(extraPaths) && extraPaths.length > 0) {
    for (let i = 0; i < extraPaths.length; i += 1) {
      parts.push(`x${i}=${statSignature(extraPaths[i])}`);
    }
  }
  return parts.join("|");
}

/**
 * Fingerprint-keyed in-memory read cache with a long safety TTL ceiling and
 * single-flight in-flight promise deduping per (scopeKey, fingerprint).
 */
export function createFingerprintReadCache({
  ttlMs = DEFAULT_FINGERPRINT_CACHE_TTL_MS,
  maxScopes = 10000,
  now = () => Date.now(),
} = {}) {
  const normalizedTtl =
    Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0
      ? Number(ttlMs)
      : DEFAULT_FINGERPRINT_CACHE_TTL_MS;
  const normalizedMaxScopes =
    Number.isFinite(Number(maxScopes)) && Number(maxScopes) > 0
      ? Math.floor(Number(maxScopes))
      : 10000;
  const clock = typeof now === "function" ? now : () => Date.now();

  return {
    scopes: new Map(),
    ttlMs: normalizedTtl,
    getScope(scopeKey) {
      let bucket = this.scopes.get(scopeKey);
      if (bucket) {
        this.scopes.delete(scopeKey);
        this.scopes.set(scopeKey, bucket);
        return bucket;
      }
      bucket = { entry: null, inFlight: null, version: 0 };
      this.scopes.set(scopeKey, bucket);
      while (this.scopes.size > normalizedMaxScopes) {
        this.scopes.delete(this.scopes.keys().next().value);
      }
      return bucket;
    },
    invalidate(scopeKey = null) {
      if (scopeKey !== null && scopeKey !== undefined) {
        const bucket = this.scopes.get(scopeKey);
        if (bucket) {
          bucket.version += 1;
          bucket.entry = null;
          bucket.inFlight = null;
        }
        return;
      }
      for (const bucket of this.scopes.values()) {
        bucket.version += 1;
        bucket.entry = null;
        bucket.inFlight = null;
      }
    },
    async getOrCompute({
      scopeKey,
      fingerprint,
      fresh = false,
      cacheable = true,
      compute,
    }) {
      const bucket = this.getScope(scopeKey);
      const currentTime = clock();
      const canUseCache = !fresh && cacheable && this.ttlMs > 0;

      if (
        canUseCache &&
        bucket.entry &&
        bucket.entry.fingerprint === fingerprint &&
        bucket.entry.expiresAt > currentTime
      ) {
        return {
          value: bucket.entry.value,
          hit: true,
          deduped: false,
          fingerprintChanged: false,
        };
      }

      const fingerprintChanged = Boolean(
        bucket.entry && bucket.entry.fingerprint !== fingerprint,
      );

      if (
        canUseCache &&
        bucket.inFlight &&
        bucket.inFlight.fingerprint === fingerprint
      ) {
        const value = await bucket.inFlight.promise;
        return {
          value,
          hit: false,
          deduped: true,
          fingerprintChanged,
        };
      }

      const version = bucket.version;
      const run = Promise.resolve().then(() =>
        compute({ fingerprintChanged }),
      );

      let inFlightRecord = null;
      const tracked = run
        .then((value) => {
          if (cacheable && this.ttlMs > 0 && bucket.version === version) {
            bucket.entry = {
              value,
              fingerprint,
              expiresAt: clock() + this.ttlMs,
            };
          }
          return value;
        })
        .finally(() => {
          if (inFlightRecord && bucket.inFlight === inFlightRecord) {
            bucket.inFlight = null;
          }
        });

      if (canUseCache) {
        inFlightRecord = { fingerprint, promise: tracked };
        bucket.inFlight = inFlightRecord;
      }

      const value = await tracked;
      return {
        value,
        hit: false,
        deduped: false,
        fingerprintChanged,
      };
    },
  };
}
