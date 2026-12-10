"use client";
import { useEffect, useState } from "react";
import { bootstrap } from "../../bridge/client";

export const TOOL_TRACES_STORAGE_KEY = "omos.showToolTraces";
export const TOOL_TRACES_EVENT = "omos:tool-traces-changed";

export function getDefaultShowToolTraces(): boolean {
  return Boolean(
    (bootstrap as { showToolTraces?: boolean } | undefined)?.showToolTraces ??
      false,
  );
}

export function getShowToolTraces(): boolean {
  try {
    const saved =
      typeof window !== "undefined"
        ? window.localStorage?.getItem(TOOL_TRACES_STORAGE_KEY)
        : null;
    if (saved === "true") return true;
    if (saved === "false") return false;
  } catch {
    // Ignore storage errors in restricted environments.
  }
  return getDefaultShowToolTraces();
}

export function setShowToolTraces(enabled: boolean): void {
  const next = Boolean(enabled);
  try {
    if (typeof window !== "undefined") {
      window.localStorage?.setItem(TOOL_TRACES_STORAGE_KEY, String(next));
      window.dispatchEvent(
        new CustomEvent(TOOL_TRACES_EVENT, { detail: { enabled: next } }),
      );
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function useShowToolTraces(): readonly [
  boolean,
  (enabled: boolean) => void,
] {
  const [enabled, setEnabled] = useState<boolean>(getShowToolTraces);

  useEffect(() => {
    const sync = () => setEnabled(getShowToolTraces());
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === TOOL_TRACES_STORAGE_KEY) sync();
    };
    window.addEventListener(TOOL_TRACES_EVENT, sync);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(TOOL_TRACES_EVENT, sync);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const update = (next: boolean) => {
    setEnabled(Boolean(next));
    setShowToolTraces(next);
  };

  return [enabled, update] as const;
}
