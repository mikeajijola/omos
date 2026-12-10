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
  const [config, setConfig] = useState(initial);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const current = useRef(initial);
  const mounted = useRef(true);
  const channel = useRef<BroadcastChannel | null>(null);
  const apply = useCallback((next: OrganisationTime) => {
    if (!mounted.current || next.revision < current.current.revision) return;
    const changed =
      next.revision !== current.current.revision ||
      next.timezone !== current.current.timezone;
    current.current = next;
    setConfig(next);
    if (changed)
      window.dispatchEvent(
        new CustomEvent("omniseedos:timezone-changed", { detail: next }),
      );
  }, []);
  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/timezone", { cache: "no-store" });
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.error || "Unable to load organisation timezone");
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
  }, [apply]);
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
        if (response.status === 409) await refresh();
        throw new Error(result.error || "Unable to save organisation timezone");
      }
      apply(result);
      setError("");
      channel.current?.postMessage({ type: "timezone-changed" });
    },
    [apply, refresh],
  );
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const visibleRefresh = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const unsubscribe = subscribeCompanyEvents(
      ["publication", "authority"],
      (notification) => {
        if (notification.type !== "revoked") visibleRefresh();
      },
    );
    window.addEventListener("focus", visibleRefresh);
    document.addEventListener("visibilitychange", visibleRefresh);
    return () => {
      mounted.current = false;
      unsubscribe();
      window.removeEventListener("focus", visibleRefresh);
      document.removeEventListener("visibilitychange", visibleRefresh);
      channel.current?.close();
      channel.current = null;
    };
  }, [refresh]);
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
