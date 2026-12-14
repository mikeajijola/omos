import fs from "node:fs";
import path from "node:path";

export const DEFAULT_FINGERPRINT_CACHE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_FINGERPRINT_MAX_STALE_AGE_MS = 60 * 1000;
export const DEFAULT_STARTUP_PREWARM_DELAY_MS = 1500;
export const DEFAULT_STARTUP_PREWARM_MAX_ACTORS = 32;
export const DEFAULT_STARTUP_PREWARM_CONCURRENCY = 2;
export const DEFAULT_POST_TURN_REFRESH_DELAY_MS = 250;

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
 * Fingerprint-keyed in-memory read cache with a long safety TTL ceiling,
 * stale-while-revalidate (SWR) on Fossil fingerprint changes within a bounded
 * stale window, and single-flight in-flight promise deduping per
 * (scopeKey, fingerprint).
 */
export function createFingerprintReadCache({
  ttlMs = DEFAULT_FINGERPRINT_CACHE_TTL_MS,
  maxStaleAgeMs = DEFAULT_FINGERPRINT_MAX_STALE_AGE_MS,
  staleWhileRevalidate = true,
  maxScopes = 10000,
  now = () => Date.now(),
  onBackgroundError = null,
} = {}) {
  const normalizedTtl =
    Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0
      ? Number(ttlMs)
      : DEFAULT_FINGERPRINT_CACHE_TTL_MS;
  const normalizedMaxStaleAge =
    Number.isFinite(Number(maxStaleAgeMs)) && Number(maxStaleAgeMs) >= 0
      ? Number(maxStaleAgeMs)
      : DEFAULT_FINGERPRINT_MAX_STALE_AGE_MS;
  const defaultAllowStale = Boolean(staleWhileRevalidate);
  const normalizedMaxScopes =
    Number.isFinite(Number(maxScopes)) && Number(maxScopes) > 0
      ? Math.floor(Number(maxScopes))
      : 10000;
  const clock = typeof now === "function" ? now : () => Date.now();

  return {
    scopes: new Map(),
    ttlMs: normalizedTtl,
    maxStaleAgeMs: normalizedMaxStaleAge,
    staleWhileRevalidate: defaultAllowStale,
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
    invalidatePrefix(prefix) {
      if (typeof prefix !== "string" || !prefix) return;
      for (const [key, bucket] of this.scopes.entries()) {
        if (key === prefix || key.startsWith(prefix)) {
          bucket.version += 1;
          bucket.entry = null;
          bucket.inFlight = null;
        }
      }
    },
    markStalePrefix(prefix = null) {
      for (const [key, bucket] of this.scopes.entries()) {
        if (!prefix || key === prefix || key.startsWith(prefix)) {
          if (bucket.entry) {
            bucket.entry.forceRevalidate = true;
          }
        }
      }
    },
    hasChangedFingerprint(scopeKey, fingerprint) {
      const bucket = this.scopes.get(scopeKey);
      if (!bucket?.entry) return false;
      return Boolean(
        bucket.entry.forceRevalidate ||
          bucket.entry.fingerprint !== fingerprint,
      );
    },
    async revalidate({
      scopeKey,
      fingerprint,
      cacheable = true,
      compute,
    }) {
      if (!cacheable || this.ttlMs <= 0) {
        return compute({ fingerprintChanged: true });
      }
      const bucket = this.getScope(scopeKey);
      const currentTime = clock();
      if (
        bucket.entry &&
        !bucket.entry.forceRevalidate &&
        bucket.entry.fingerprint === fingerprint &&
        bucket.entry.expiresAt > currentTime
      ) {
        return bucket.entry.value;
      }
      if (bucket.inFlight && bucket.inFlight.fingerprint === fingerprint) {
        return bucket.inFlight.promise;
      }
      const version = bucket.version;
      const run = Promise.resolve().then(() =>
        compute({ fingerprintChanged: true }),
      );
      let inFlightRecord = null;
      const tracked = run
        .then((value) => {
          const doneAt = clock();
          if (cacheable && this.ttlMs > 0 && bucket.version === version) {
            bucket.entry = {
              value,
              fingerprint,
              createdAt: doneAt,
              lastVerifiedAt: doneAt,
              expiresAt: doneAt + this.ttlMs,
              forceRevalidate: false,
            };
          }
          return value;
        })
        .finally(() => {
          if (inFlightRecord && bucket.inFlight === inFlightRecord) {
            bucket.inFlight = null;
          }
        });
      tracked.catch((err) => {
        if (typeof onBackgroundError === "function") {
          try {
            onBackgroundError(err, { scopeKey, fingerprint });
          } catch {}
        }
      });
      inFlightRecord = { fingerprint, promise: tracked };
      bucket.inFlight = inFlightRecord;
      return tracked;
    },
    async waitForInFlight(scopeKey = null) {
      if (scopeKey !== null && scopeKey !== undefined) {
        const bucket = this.scopes.get(scopeKey);
        if (bucket?.inFlight?.promise) {
          await bucket.inFlight.promise.catch(() => undefined);
        }
        return;
      }
      const pending = [];
      for (const bucket of this.scopes.values()) {
        if (bucket?.inFlight?.promise) {
          pending.push(bucket.inFlight.promise.catch(() => undefined));
        }
      }
      if (pending.length > 0) {
        await Promise.all(pending);
      }
    },
    async getOrCompute({
      scopeKey,
      fingerprint,
      fresh = false,
      cacheable = true,
      allowStale = defaultAllowStale,
      compute,
    }) {
      const bucket = this.getScope(scopeKey);
      const currentTime = clock();
      const canUseCache = !fresh && cacheable && this.ttlMs > 0;

      if (
        canUseCache &&
        bucket.entry &&
        !bucket.entry.forceRevalidate &&
        bucket.entry.fingerprint === fingerprint &&
        bucket.entry.expiresAt > currentTime
      ) {
        bucket.entry.lastVerifiedAt = currentTime;
        return {
          value: bucket.entry.value,
          hit: true,
          stale: false,
          revalidating: false,
          deduped: false,
          fingerprintChanged: false,
        };
      }

      const fingerprintChanged = Boolean(
        bucket.entry &&
          (bucket.entry.fingerprint !== fingerprint ||
            bucket.entry.forceRevalidate),
      );

      const staleEligible =
        canUseCache &&
        Boolean(allowStale) &&
        this.maxStaleAgeMs > 0 &&
        Boolean(bucket.entry) &&
        (fingerprintChanged
          ? currentTime - bucket.entry.lastVerifiedAt < this.maxStaleAgeMs
          : currentTime - bucket.entry.expiresAt < this.maxStaleAgeMs);

      if (staleEligible) {
        const staleValue = bucket.entry.value;
        if (bucket.inFlight && bucket.inFlight.fingerprint === fingerprint) {
          return {
            value: staleValue,
            hit: true,
            stale: true,
            revalidating: true,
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
            const doneAt = clock();
            if (cacheable && this.ttlMs > 0 && bucket.version === version) {
              bucket.entry = {
                value,
                fingerprint,
                createdAt: doneAt,
                lastVerifiedAt: doneAt,
                expiresAt: doneAt + this.ttlMs,
                forceRevalidate: false,
              };
            }
            return value;
          })
          .finally(() => {
            if (inFlightRecord && bucket.inFlight === inFlightRecord) {
              bucket.inFlight = null;
            }
          });
        tracked.catch((err) => {
          if (typeof onBackgroundError === "function") {
            try {
              onBackgroundError(err, { scopeKey, fingerprint });
            } catch {}
          }
        });
        inFlightRecord = { fingerprint, promise: tracked };
        bucket.inFlight = inFlightRecord;

        return {
          value: staleValue,
          hit: true,
          stale: true,
          revalidating: true,
          deduped: false,
          fingerprintChanged,
        };
      }

      if (
        canUseCache &&
        bucket.inFlight &&
        bucket.inFlight.fingerprint === fingerprint
      ) {
        const value = await bucket.inFlight.promise;
        return {
          value,
          hit: false,
          stale: false,
          revalidating: false,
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
          const doneAt = clock();
          if (cacheable && this.ttlMs > 0 && bucket.version === version) {
            bucket.entry = {
              value,
              fingerprint,
              createdAt: doneAt,
              lastVerifiedAt: doneAt,
              expiresAt: doneAt + this.ttlMs,
              forceRevalidate: false,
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
        stale: false,
        revalidating: false,
        deduped: false,
        fingerprintChanged,
      };
    },
  };
}

/**
 * Schedule a non-blocking, bounded, error-isolated cache pre-warm shortly after
 * gateway boot so startup readiness probes are never delayed and the very first
 * user click on /work or /contracts hits warm memory.
 */
export function scheduleStartupCachePrewarm({
  listTargets,
  warmTarget,
  delayMs = DEFAULT_STARTUP_PREWARM_DELAY_MS,
  maxTargets = DEFAULT_STARTUP_PREWARM_MAX_ACTORS,
  concurrency = 1,
  isClosed = () => false,
  onError = null,
} = {}) {
  const normalizedDelay =
    Number.isFinite(Number(delayMs)) && Number(delayMs) >= 0
      ? Number(delayMs)
      : DEFAULT_STARTUP_PREWARM_DELAY_MS;
  const normalizedMax =
    Number.isFinite(Number(maxTargets)) && Number(maxTargets) > 0
      ? Math.floor(Number(maxTargets))
      : DEFAULT_STARTUP_PREWARM_MAX_ACTORS;
  const normalizedConcurrency =
    Number.isFinite(Number(concurrency)) && Number(concurrency) >= 1
      ? Math.floor(Number(concurrency))
      : 1;

  let cancelled = false;
  let timer = null;
  let activeRun = null;

  const runNow = async () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (cancelled || isClosed()) {
      return { warmed: 0, failed: 0, skipped: true };
    }
    if (activeRun) return activeRun;
    activeRun = (async () => {
      let targets = [];
      try {
        const raw = typeof listTargets === "function" ? listTargets() : [];
        targets = Array.isArray(raw) ? raw.slice(0, normalizedMax) : [];
      } catch (err) {
        try {
          onError?.(err, null);
        } catch {}
        return { warmed: 0, failed: 1, skipped: false };
      }
      let warmed = 0;
      let failed = 0;
      let nextIndex = 0;
      const workerCount = Math.min(normalizedConcurrency, targets.length);
      const runWorker = async () => {
        while (nextIndex < targets.length) {
          if (cancelled || isClosed()) break;
          const target = targets[nextIndex];
          nextIndex += 1;
          try {
            await warmTarget(target);
            warmed += 1;
          } catch (err) {
            failed += 1;
            try {
              onError?.(err, target);
            } catch {}
          }
        }
      };
      if (workerCount > 0) {
        await Promise.all(
          Array.from({ length: workerCount }, () => runWorker()),
        );
      }
      return { warmed, failed, skipped: false };
    })();
    try {
      return await activeRun;
    } finally {
      activeRun = null;
    }
  };

  timer = setTimeout(() => {
    timer = null;
    void runNow();
  }, normalizedDelay);
  timer.unref?.();

  return {
    cancel() {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    runNow,
  };
}
