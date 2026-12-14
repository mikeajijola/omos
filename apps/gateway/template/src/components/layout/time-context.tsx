"use client";
import { subscribeCompanyEvents } from "@/lib/company-stream/client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

export interface OrganisationTime {
  timezone: string;
  revision: number;
  updatedAt: string;
  canEdit: boolean;
}
export function formatOrganisationDate(
  value: string | number | Date,
  timezone: string,
  options: Intl.DateTimeFormatOptions = {},
  recordedTimezone?: string,
) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Unknown date";
  const formatting = Object.keys(options).length
    ? options
    : { dateStyle: "medium" as const, timeStyle: "short" as const };
  try {
    const formatted = new Intl.DateTimeFormat("en-GB", {
      ...formatting,
      timeZone: recordedTimezone ?? timezone,
    }).format(date);
    return recordedTimezone && recordedTimezone !== timezone
      ? `${formatted} · ${recordedTimezone}`
      : formatted;
  } catch {
    // Historical graph metadata is untrusted. An invalid zone must not break a page.
    return new Intl.DateTimeFormat("en-GB", {
      ...formatting,
      timeZone: timezone,
    }).format(date);
  }
}
export function recordedTimezoneFor(node: {
  metadata?: Record<string, unknown>;
}) {
  const context = node.metadata?.recordedTimeContext;
  return context &&
    typeof context === "object" &&
    "timezone" in context &&
    typeof context.timezone === "string"
    ? context.timezone
    : undefined;
}
const initial: OrganisationTime = {
  timezone: "UTC",
  revision: -1,
  updatedAt: "",
  canEdit: false,
};

type TimezoneFetcher = (
  input: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

let cachedTimezone: OrganisationTime | null = null;
let inflightTimezonePromise: Promise<OrganisationTime> | null = null;
let dispatchingTimezoneEvent = false;

export function getCachedTimezone(): OrganisationTime | null {
  return cachedTimezone;
}

export function primeTimezoneCache(next: OrganisationTime): void {
  if (!cachedTimezone || next.revision >= cachedTimezone.revision) {
    cachedTimezone = next;
  }
}

export function invalidateTimezoneCache(): void {
  cachedTimezone = null;
  inflightTimezonePromise = null;
}

export function handleTimezoneChangedEvent(): void {
  if (dispatchingTimezoneEvent) return;
  invalidateTimezoneCache();
}

export async function fetchOrganisationTimezone({
  force = false,
  fetcher = fetch,
}: {
  force?: boolean;
  fetcher?: TimezoneFetcher;
} = {}): Promise<OrganisationTime> {
  if (!force && cachedTimezone) {
    return cachedTimezone;
  }
  if (!force && inflightTimezonePromise) {
    return inflightTimezonePromise;
  }
  if (force) {
    cachedTimezone = null;
  }
  const request = (async () => {
    const response = await fetcher("/api/timezone", { cache: "no-store" });
    const result = (await response.json()) as OrganisationTime & {
      error?: string;
    };
    if (!response.ok) {
      throw new Error(result?.error || "Unable to load organisation timezone");
    }
    primeTimezoneCache(result);
    return result;
  })();
  inflightTimezonePromise = request;
  try {
    return await request;
  } finally {
    if (inflightTimezonePromise === request) {
      inflightTimezonePromise = null;
    }
  }
}

export async function saveOrganisationTimezone(
  timezone: string,
  {
    expectedRevision,
    fetcher = fetch,
  }: {
    expectedRevision?: number;
    fetcher?: TimezoneFetcher;
  } = {},
): Promise<OrganisationTime> {
  const response = await fetcher("/api/timezone", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      timezone,
      ...(typeof expectedRevision === "number" && expectedRevision > 0
        ? { expectedRevision }
        : {}),
    }),
  });
  const result = (await response.json()) as OrganisationTime & {
    error?: string;
  };
  if (!response.ok) {
    throw new Error(result?.error || "Unable to save organisation timezone");
  }
  invalidateTimezoneCache();
  primeTimezoneCache(result);
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function"
  ) {
    dispatchingTimezoneEvent = true;
    try {
      window.dispatchEvent(
        new CustomEvent("omniseedos:timezone-changed", { detail: result }),
      );
    } finally {
      dispatchingTimezoneEvent = false;
    }
  }
  return result;
}

if (
  typeof window !== "undefined" &&
  typeof window.addEventListener === "function"
) {
  window.addEventListener(
    "omniseedos:timezone-changed",
    handleTimezoneChangedEvent,
  );
}

interface TimeContext {
  config: OrganisationTime;
  loading: boolean;
  error: string;
  refresh: () => Promise<void>;
  save: (timezone: string) => Promise<void>;
  format: (
    value: string | number | Date,
    options?: Intl.DateTimeFormatOptions,
    recordedTimezone?: string,
  ) => string;
}
const Context = createContext<TimeContext | null>(null);
export function useOptionalOrganisationTime() {
  return useContext(Context);
}
export function useOrganisationTime() {
  const context = useContext(Context);
  if (!context)
    throw new Error("Organisation time requires the application shell");
  return context;
}
export function OrganisationTimeProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [config, setConfig] = useState<OrganisationTime>(
    () => cachedTimezone ?? initial,
  );
  const [loading, setLoading] = useState(() => cachedTimezone === null);
  const [error, setError] = useState("");
  const current = useRef<OrganisationTime>(cachedTimezone ?? initial);
  const mounted = useRef(true);
  const channel = useRef<BroadcastChannel | null>(null);
  const apply = useCallback((next: OrganisationTime) => {
    if (!mounted.current || next.revision < current.current.revision) return;
    const changed =
      next.revision !== current.current.revision ||
      next.timezone !== current.current.timezone;
    current.current = next;
    primeTimezoneCache(next);
    setConfig(next);
    if (changed) {
      dispatchingTimezoneEvent = true;
      try {
        window.dispatchEvent(
          new CustomEvent("omniseedos:timezone-changed", { detail: next }),
        );
      } finally {
        dispatchingTimezoneEvent = false;
      }
    }
  }, []);
  const loadTimezone = useCallback(
    async (force = false) => {
      try {
        const result = await fetchOrganisationTimezone({ force });
        apply(result);
        if (mounted.current) setError("");
      } catch (cause) {
        if (mounted.current)
          setError(
            cause instanceof Error
              ? cause.message
              : "Unable to load organisation timezone",
          );
      } finally {
        if (mounted.current) setLoading(false);
      }
    },
    [apply],
  );
  const refresh = useCallback(async () => {
    await loadTimezone(true);
  }, [loadTimezone]);
  const save = useCallback(
    async (timezone: string) => {
      const response = await fetch("/api/timezone", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          timezone,
          expectedRevision: current.current.revision,
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        if (response.status === 409) {
          invalidateTimezoneCache();
          await loadTimezone(true);
        }
        throw new Error(result.error || "Unable to save organisation timezone");
      }
      invalidateTimezoneCache();
      apply(result);
      setError("");
      channel.current?.postMessage({ type: "timezone-changed" });
    },
    [apply, loadTimezone],
  );
  useEffect(() => {
    mounted.current = true;
    void loadTimezone(false);
    const visibleRefresh = () => {
      if (document.visibilityState === "visible") void loadTimezone(false);
    };
    const onTimezoneChanged = () => {
      if (dispatchingTimezoneEvent) return;
      invalidateTimezoneCache();
      void loadTimezone(true);
    };
    const unsubscribe = subscribeCompanyEvents(
      ["publication", "authority"],
      (notification) => {
        if (notification.type === "revoked") {
          invalidateTimezoneCache();
        } else {
          visibleRefresh();
        }
      },
    );
    window.addEventListener("focus", visibleRefresh);
    window.addEventListener("omniseedos:timezone-changed", onTimezoneChanged);
    document.addEventListener("visibilitychange", visibleRefresh);
    return () => {
      mounted.current = false;
      unsubscribe();
      window.removeEventListener("focus", visibleRefresh);
      window.removeEventListener(
        "omniseedos:timezone-changed",
        onTimezoneChanged,
      );
      document.removeEventListener("visibilitychange", visibleRefresh);
      channel.current?.close();
      channel.current = null;
    };
  }, [loadTimezone]);
  const value = useMemo(
    () => ({
      config,
      loading,
      error,
      refresh,
      save,
      format: (
        date: string | number | Date,
        options?: Intl.DateTimeFormatOptions,
        recordedTimezone?: string,
      ) =>
        formatOrganisationDate(
          date,
          config.timezone,
          options,
          recordedTimezone,
        ),
    }),
    [config, loading, error, refresh, save],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
