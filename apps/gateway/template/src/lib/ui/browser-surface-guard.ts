export const BROWSER_OVERLAY_EVENT = "omniseed:overlay-visibility";

const activeOverlaySources = new Set<string>();

const BLOCKING_OVERLAY_SELECTORS = [
  ".sidebar.is-open",
  ".nav-scrim",
  "#global-chat.is-popup:not([hidden])",
  ".contracts-drawer-backdrop",
  ".contracts-modal-backdrop",
  ".admin-modal-backdrop",
  "dialog[open]",
].join(", ");

function syncGlobalRegistry() {
  if (typeof window === "undefined") return;
  try {
    (
      window as unknown as { __OMOS_ACTIVE_OVERLAYS__?: string[] }
    ).__OMOS_ACTIVE_OVERLAYS__ = Array.from(activeOverlaySources);
  } catch {
    // Ignore read-only window shims in non-browser test environments.
  }
}

export function setBrowserOverlayOpen(source: string, open: boolean): void {
  const key = String(source || "").trim();
  if (!key) return;
  const had = activeOverlaySources.has(key);
  if (open) {
    activeOverlaySources.add(key);
  } else {
    activeOverlaySources.delete(key);
  }
  const changed = had !== open;
  syncGlobalRegistry();
  if (changed && typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(
        new CustomEvent(BROWSER_OVERLAY_EVENT, {
          detail: {
            source: key,
            open,
            activeCount: activeOverlaySources.size,
            obscured: activeOverlaySources.size > 0,
          },
        }),
      );
    } catch {
      // Fallback for minimal window shims without CustomEvent.
      window.dispatchEvent(new Event(BROWSER_OVERLAY_EVENT));
    }
  }
}

export function hasBlockingDomOverlay(
  doc: Document | null | undefined = typeof document !== "undefined"
    ? document
    : null,
): boolean {
  if (!doc || typeof doc.querySelector !== "function") return false;
  try {
    return doc.querySelector(BLOCKING_OVERLAY_SELECTORS) !== null;
  } catch {
    return false;
  }
}

export function isBrowserSurfaceObscured(
  doc: Document | null | undefined = typeof document !== "undefined"
    ? document
    : null,
): boolean {
  return activeOverlaySources.size > 0 || hasBlockingDomOverlay(doc);
}

export function resetBrowserOverlaySources(): void {
  activeOverlaySources.clear();
  syncGlobalRegistry();
}
