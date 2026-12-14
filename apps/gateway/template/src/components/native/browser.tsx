import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { hostFetch, notify } from "../../bridge/client";
import {
  BROWSER_OVERLAY_EVENT,
  isBrowserSurfaceObscured,
} from "../../lib/ui/browser-surface-guard";

type BrowserConnectionState =
  | "connecting"
  | "waking"
  | "connected"
  | "recovering"
  | "offline"
  | "error";

type FramebufferSize = {
  width: number;
  height: number;
};

export const BROWSER_WAKE_POLL_INTERVAL_MS = 1800;

const WAKING_NATIVE_STATUSES = new Set([
  "waking",
  "starting",
  "provisioning",
  "sleeping",
]);
const READY_NATIVE_STATUSES = new Set(["ready", "running"]);

export function classifyNativeBrowserStatus(data: unknown): {
  phase: "ready" | "waking" | "offline";
  ready: boolean;
  waking: boolean;
  message: string;
} {
  const payload =
    data && typeof data === "object"
      ? (data as Record<string, unknown>)
      : null;
  const rawStatus =
    typeof payload?.status === "string"
      ? payload.status.trim().toLowerCase()
      : "";
  const rawMessage =
    typeof payload?.message === "string" ? payload.message.trim() : "";

  if (
    payload?.available === true ||
    (READY_NATIVE_STATUSES.has(rawStatus) && payload?.available !== false)
  ) {
    return {
      phase: "ready",
      ready: true,
      waking: false,
      message: rawMessage || "Workspace browser available",
    };
  }
  if (
    payload?.waking === true ||
    WAKING_NATIVE_STATUSES.has(rawStatus) ||
    payload?.reason === "dedicated_browser_waking"
  ) {
    return {
      phase: "waking",
      ready: false,
      waking: true,
      message: rawMessage || "Waking your private browser...",
    };
  }
  return {
    phase: "offline",
    ready: false,
    waking: false,
    message:
      rawMessage ||
      "The workspace browser is offline. Start BrowserOS neo to reconnect.",
  };
}

function pillClassFor(status: BrowserConnectionState) {
  if (status === "connected") return "admin-console-pill is-active";
  if (status === "connecting" || status === "waking" || status === "recovering")
    return "admin-console-pill is-warn";
  if (status === "offline" || status === "error")
    return "admin-console-pill is-revoked";
  return "admin-console-pill is-sleeping";
}

function pillLabelFor(status: BrowserConnectionState, reconnecting: boolean) {
  if (reconnecting && status !== "waking") return "Reconnecting…";
  switch (status) {
    case "connected":
      return "Connected";
    case "waking":
      return "Waking browser…";
    case "connecting":
      return "Connecting…";
    case "recovering":
      return "Reconnecting…";
    case "offline":
      return "Offline";
    case "error":
      return "Connection issue";
  }
}

export function Browser() {
  const surface = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wakePollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const [connectionState, setConnectionState] =
    useState<BrowserConnectionState>("connecting");
  const [statusMessage, setStatusMessage] = useState(
    "Connecting to BrowserOS neo…",
  );
  const [reconnecting, setReconnecting] = useState(false);
  const [surfaceReady, setSurfaceReady] = useState(false);
  const [framebuffer, setFramebuffer] = useState<FramebufferSize | null>(null);

  const clearReconnectGuard = useCallback(() => {
    if (reconnectTimer.current !== null) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
  }, []);

  const clearWakePoll = useCallback(() => {
    if (wakePollTimer.current !== null) {
      clearTimeout(wakePollTimer.current);
      wakePollTimer.current = null;
    }
  }, []);

  const probeAvailability = useCallback(async ({ wake = false } = {}) => {
    try {
      const response = await hostFetch(
        wake ? "/api/native/browser?wake=1" : "/api/native/browser",
        {
          cache: "no-store",
        },
      );
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        return {
          phase: "offline" as const,
          available: false,
          ready: false,
          waking: false,
          error: false,
          message:
            (data && typeof data.message === "string" && data.message.trim()) ||
            "The workspace browser is offline. Start BrowserOS neo to reconnect.",
        };
      }
      const classified = classifyNativeBrowserStatus(data);
      return {
        ...classified,
        available: classified.ready,
        error: false,
      };
    } catch (error) {
      return {
        phase: "offline" as const,
        available: false,
        ready: false,
        waking: false,
        error: true,
        message:
          error instanceof Error
            ? error.message
            : "Could not reach the workspace browser service.",
      };
    }
  }, []);

  const pollUntilReady = useCallback(
    (initialWake = false) => {
      clearWakePoll();
      void probeAvailability({ wake: initialWake }).then((result) => {
        if (!mountedRef.current) return;
        if (result.ready) {
          clearWakePoll();
          setSurfaceReady(true);
          setConnectionState((prev) =>
            prev === "connected" ? prev : "connecting",
          );
          setStatusMessage("Connecting to BrowserOS neo…");
          setReconnecting(false);
          return;
        }
        if (result.waking) {
          setSurfaceReady(false);
          setConnectionState("waking");
          setStatusMessage(result.message || "Waking your private browser...");
          setReconnecting(false);
          wakePollTimer.current = setTimeout(() => {
            wakePollTimer.current = null;
            if (!mountedRef.current) return;
            pollUntilReady(false);
          }, BROWSER_WAKE_POLL_INTERVAL_MS);
          return;
        }
        setSurfaceReady(false);
        setConnectionState(result.error ? "error" : "offline");
        setStatusMessage(result.message);
        setReconnecting(false);
      });
    },
    [clearWakePoll, probeAvailability],
  );

  useEffect(() => {
    mountedRef.current = true;
    const onHostEvent = (event: Event) => {
      const detail = (event as CustomEvent)?.detail;
      if (!detail || detail.type !== "browser.status") return;
      const nextStatus = detail.status as BrowserConnectionState;
      if (
        ![
          "connecting",
          "waking",
          "connected",
          "recovering",
          "offline",
          "error",
        ].includes(nextStatus)
      )
        return;
      setConnectionState(nextStatus);
      if (typeof detail.message === "string" && detail.message.trim()) {
        setStatusMessage(detail.message.trim());
      }
      if (
        detail.framebuffer &&
        typeof detail.framebuffer.width === "number" &&
        typeof detail.framebuffer.height === "number" &&
        detail.framebuffer.width > 0 &&
        detail.framebuffer.height > 0
      ) {
        setFramebuffer({
          width: detail.framebuffer.width,
          height: detail.framebuffer.height,
        });
      }
      if (nextStatus === "connected") {
        clearWakePoll();
        clearReconnectGuard();
        setSurfaceReady(true);
        setReconnecting(false);
      } else if (
        nextStatus === "waking" ||
        nextStatus === "offline" ||
        nextStatus === "error"
      ) {
        clearReconnectGuard();
        setReconnecting(false);
      }
    };
    window.addEventListener("omos:host-event", onHostEvent);

    pollUntilReady(true);

    return () => {
      mountedRef.current = false;
      clearWakePoll();
      clearReconnectGuard();
      window.removeEventListener("omos:host-event", onHostEvent);
    };
  }, [clearReconnectGuard, clearWakePoll, pollUntilReady]);

  useEffect(() => {
    if (!surfaceReady) {
      notify("browser.surface", { visible: false });
      return;
    }
    if (!surface.current || !stage.current) return;
    const element = surface.current;
    const container = stage.current;
    let pending = 0;
    let lastHidden = false;
    const syncSurface = () => {
      if (isBrowserSurfaceObscured(document)) {
        cancelAnimationFrame(pending);
        pending = 0;
        if (!lastHidden) {
          lastHidden = true;
          notify("browser.surface", { visible: false });
        }
        return;
      }
      lastHidden = false;
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(() => {
        if (isBrowserSurfaceObscured(document)) {
          lastHidden = true;
          notify("browser.surface", { visible: false });
          return;
        }
        const rect = element.getBoundingClientRect();
        notify("browser.surface", {
          visible: true,
          overlays: Array.from(
            document.querySelectorAll<HTMLElement>("[data-browser-overlay]"),
          )
            .filter((node) => node.getClientRects().length)
            .map((node) => {
              const r = node.getBoundingClientRect();
              const radius =
                node.dataset.browserOverlay === "orb"
                  ? Math.min(r.width, r.height) / 2
                  : parseFloat(getComputedStyle(node).borderTopLeftRadius) || 0;
              return {
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
                radius,
              };
            }),
          rect: {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          },
        });
      });
    };
    const observer = new ResizeObserver(syncSurface);
    observer.observe(element);
    observer.observe(container);
    const mutationObserver =
      typeof MutationObserver === "function"
        ? new MutationObserver(syncSurface)
        : null;
    if (mutationObserver && document.body) {
      mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "hidden", "open"],
      });
    }
    window.addEventListener(BROWSER_OVERLAY_EVENT, syncSurface);
    addEventListener("resize", syncSurface);
    addEventListener("scroll", syncSurface, true);
    syncSurface();
    return () => {
      observer.disconnect();
      mutationObserver?.disconnect();
      cancelAnimationFrame(pending);
      window.removeEventListener(BROWSER_OVERLAY_EVENT, syncSurface);
      removeEventListener("resize", syncSurface);
      removeEventListener("scroll", syncSurface, true);
      notify("browser.surface", { visible: false });
    };
  }, [surfaceReady]);

  async function handleReconnect() {
    if (reconnecting) return;
    clearReconnectGuard();
    clearWakePoll();
    setReconnecting(true);
    setConnectionState("connecting");
    setStatusMessage("Checking workspace browser…");

    const probe = await probeAvailability({ wake: true });
    if (!mountedRef.current) return;
    if (probe.waking) {
      setSurfaceReady(false);
      setConnectionState("waking");
      setStatusMessage(probe.message || "Waking your private browser...");
      setReconnecting(false);
      wakePollTimer.current = setTimeout(() => {
        wakePollTimer.current = null;
        if (!mountedRef.current) return;
        pollUntilReady(false);
      }, BROWSER_WAKE_POLL_INTERVAL_MS);
      return;
    }
    if (!probe.ready) {
      setSurfaceReady(false);
      setConnectionState(probe.error ? "error" : "offline");
      setStatusMessage(probe.message);
      setReconnecting(false);
      return;
    }

    setSurfaceReady(true);
    setStatusMessage("Reconnecting to BrowserOS neo…");
    notify("browser.reconnect", { force: true });

    reconnectTimer.current = setTimeout(() => {
      reconnectTimer.current = null;
      setReconnecting(false);
      setConnectionState((prev) => (prev === "connected" ? prev : "error"));
      setStatusMessage((prev) =>
        prev === "Connected to BrowserOS neo"
          ? prev
          : "Reconnect timed out. Verify BrowserOS neo is running and try again.",
      );
    }, 15000);
  }

  const showErrorNotice =
    connectionState === "offline" || connectionState === "error";
  const showWakingCard = !surfaceReady && connectionState === "waking";
  const stageStyle = framebuffer
    ? ({
        "--browser-aspect": `${framebuffer.width} / ${framebuffer.height}`,
      } as CSSProperties)
    : undefined;

  return (
    <div
      className="admin-page workspace-browser-page"
      data-ui-source="ui/src/components/native/browser.tsx"
    >
      <div className="admin-topline">YOUR WORKSPACE</div>
      <header className="admin-heading workspace-browser-header">
        <div className="workspace-browser-heading-main">
          <div className="workspace-browser-title-row">
            <h1>Browser</h1>
            <span
              className={pillClassFor(connectionState)}
              role="status"
              aria-live="polite"
            >
              <i aria-hidden="true" />
              {pillLabelFor(connectionState, reconnecting)}
            </span>
          </div>
          {statusMessage && connectionState !== "connected" && (
            <p className="workspace-browser-status-text">{statusMessage}</p>
          )}
        </div>
        <button
          type="button"
          className="workspace-button browser-reconnect-btn"
          disabled={reconnecting}
          aria-busy={reconnecting}
          onClick={() => void handleReconnect()}
        >
          {reconnecting ? "Reconnecting…" : "Reconnect"}
        </button>
      </header>
      {showErrorNotice && (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            padding: "10px 14px",
            borderRadius: "10px",
            border: "1px solid var(--border)",
            background: "var(--secondary)",
            fontSize: "12px",
          }}
        >
          <span>{statusMessage}</span>
          <button
            type="button"
            className="workspace-button"
            disabled={reconnecting}
            onClick={() => void handleReconnect()}
          >
            Try again
          </button>
        </div>
      )}
      <div ref={stage} className="workspace-browser-stage" style={stageStyle}>
        <div
          ref={surface}
          className="workspace-browser-surface"
          aria-label="Workspace browser surface"
        >
          {showWakingCard && (
            <div
              className="workspace-browser-waking"
              role="status"
              aria-live="polite"
            >
              <div className="workspace-browser-waking-card">
                <span
                  className="workspace-browser-waking-pulse"
                  aria-hidden="true"
                />
                <p className="workspace-browser-waking-title">
                  Waking your private browser...
                </p>
                <p className="workspace-browser-waking-detail">
                  Your private browser container is starting up. It will connect
                  automatically as soon as it is ready.
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
      <p className="workspace-browser-mobile-note">
        Your private workspace browser stays signed in across tasks. Tap inside
        the viewport to interact or rotate to landscape for a wider desktop
        view.
      </p>
    </div>
  );
}
