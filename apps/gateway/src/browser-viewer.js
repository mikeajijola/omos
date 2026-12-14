// The desktop transport lives independently of workspace React and agent turns.
function installCanvasReadbackHint() {
  for (const Ctor of [
    globalThis.HTMLCanvasElement,
    globalThis.OffscreenCanvas,
  ]) {
    const proto = typeof Ctor === "function" ? Ctor.prototype : null;
    if (
      !proto ||
      typeof proto.getContext !== "function" ||
      proto.getContext.__omosWillReadFrequently
    ) {
      continue;
    }
    const origGetContext = proto.getContext;
    const wrappedGetContext = function getContextWithReadbackHint(
      contextId,
      options,
    ) {
      if (contextId === "2d") {
        if (options && typeof options === "object") {
          if (
            !Object.prototype.hasOwnProperty.call(
              options,
              "willReadFrequently",
            )
          ) {
            return origGetContext.call(this, contextId, {
              willReadFrequently: true,
              ...options,
            });
          }
          return origGetContext.call(this, contextId, options);
        }
        return origGetContext.call(this, contextId, {
          willReadFrequently: true,
        });
      }
      return origGetContext.apply(this, arguments);
    };
    wrappedGetContext.__omosWillReadFrequently = true;
    try {
      proto.getContext = wrappedGetContext;
    } catch {}
  }
}
installCanvasReadbackHint();
const desktop = document.getElementById("desktop"),
  retained = document.getElementById("retained"),
  status = document.getElementById("connection"),
  wakingOverlay =
    typeof document?.getElementById === "function"
      ? document.getElementById("waking")
      : null,
  wakingDetail =
    typeof document?.getElementById === "function"
      ? document.getElementById("waking-detail")
      : null;
const endpoint = new URL("./websockify", import.meta.url);
endpoint.protocol = location.protocol === "https:" ? "wss:" : "ws:";
const statusEndpoint = new URL("./status", import.meta.url);
const WAKE_POLL_MS = 1800;
const OFFLINE_POLL_MS = 3000;
const WAKING_STATUSES = new Set([
  "waking",
  "starting",
  "provisioning",
  "sleeping",
]);
const READY_STATUSES = new Set(["ready", "running"]);
let active = null,
  retryTimer,
  statusTimer,
  stopped = false,
  pausedByHost = false,
  pausedByVisibility = false,
  failures = 0,
  lastFrameAt = 0,
  connectGeneration = 0,
  RFB;

function classifyBrowserStatus(body) {
  if (!body || typeof body !== "object") {
    return {
      phase: "offline",
      message:
        "The workspace browser is offline. Start BrowserOS neo to reconnect.",
    };
  }
  const rawStatus =
    typeof body.status === "string" ? body.status.trim().toLowerCase() : "";
  const rawMessage =
    typeof body.message === "string" ? body.message.trim() : "";
  if (
    body.available === true ||
    (READY_STATUSES.has(rawStatus) && body.available !== false)
  ) {
    return {
      phase: "ready",
      message: rawMessage || "Workspace browser available",
    };
  }
  if (
    body.waking === true ||
    WAKING_STATUSES.has(rawStatus) ||
    body.reason === "dedicated_browser_waking"
  ) {
    return {
      phase: "waking",
      message: rawMessage || "Waking your private browser...",
    };
  }
  return {
    phase: "offline",
    message:
      rawMessage ||
      "The workspace browser is offline. Start BrowserOS neo to reconnect.",
  };
}

function setWakingOverlay(visible, detailText) {
  if (!wakingOverlay) return;
  wakingOverlay.hidden = !visible;
  if (visible && wakingDetail && typeof detailText === "string" && detailText) {
    wakingDetail.textContent = detailText;
  }
}
const openVideoFrames = new Set();
const trackedVideoDecoders = new Set();
function closeHandle(value) {
  if (!value || typeof value !== "object") return;
  openVideoFrames.delete(value);
  if (typeof value.close === "function") {
    try {
      if (value.state !== "closed") value.close();
    } catch {}
  }
}
function resetAndCloseDecoder(decoder) {
  if (!decoder || typeof decoder !== "object") return;
  trackedVideoDecoders.delete(decoder);
  if (typeof decoder.reset === "function") {
    try {
      if (decoder.state !== "closed") decoder.reset();
    } catch {}
  }
  closeHandle(decoder);
}
function installWebCodecsGuard() {
  if (
    typeof globalThis.VideoFrame === "function" &&
    typeof globalThis.VideoFrame.prototype?.close === "function" &&
    !globalThis.VideoFrame.prototype.close.__omosTracked
  ) {
    const origFrameClose = globalThis.VideoFrame.prototype.close;
    const wrappedFrameClose = function closeTrackedVideoFrame() {
      openVideoFrames.delete(this);
      return origFrameClose.apply(this, arguments);
    };
    wrappedFrameClose.__omosTracked = true;
    try {
      globalThis.VideoFrame.prototype.close = wrappedFrameClose;
    } catch {}
  }
  if (
    typeof globalThis.VideoDecoder === "function" &&
    !globalThis.VideoDecoder.__omosTracked
  ) {
    const NativeVideoDecoder = globalThis.VideoDecoder;
    class TrackedVideoDecoder extends NativeVideoDecoder {
      constructor(init) {
        const ownerAttempt = active;
        let decoderClosed = false;
        const wrappedInit =
          init && typeof init === "object"
            ? {
                ...init,
                output: (frame) => {
                  if (
                    decoderClosed ||
                    stopped ||
                    !active ||
                    active.disposed ||
                    (ownerAttempt && ownerAttempt !== active)
                  ) {
                    closeHandle(frame);
                    return;
                  }
                  if (frame && typeof frame.close === "function") {
                    openVideoFrames.add(frame);
                  }
                  try {
                    return init.output?.(frame);
                  } catch (err) {
                    closeHandle(frame);
                    throw err;
                  }
                },
              }
            : init;
        super(wrappedInit);
        this.__omosMarkClosed = () => {
          decoderClosed = true;
        };
        trackedVideoDecoders.add(this);
      }
      reset() {
        try {
          return super.reset();
        } finally {
          for (const frame of [...openVideoFrames]) {
            if (stopped || !active || active.disposed) closeHandle(frame);
          }
        }
      }
      close() {
        this.__omosMarkClosed?.();
        trackedVideoDecoders.delete(this);
        return super.close();
      }
    }
    TrackedVideoDecoder.__omosTracked = true;
    try {
      globalThis.VideoDecoder = TrackedVideoDecoder;
    } catch {}
  }
}
installWebCodecsGuard();
function sweepDecoderObject(decoder, visited) {
  if (!decoder || typeof decoder !== "object" || visited.has(decoder)) return;
  visited.add(decoder);
  resetAndCloseDecoder(decoder._decoder);
  resetAndCloseDecoder(decoder.decoder);
  resetAndCloseDecoder(decoder._videoDecoder);
  for (const key of ["_frames", "_pendingFrames", "_queue"]) {
    const arr = decoder[key];
    if (Array.isArray(arr)) {
      for (const frame of arr) closeHandle(frame);
      arr.length = 0;
    }
  }
  for (const key of ["frame", "_frame", "_lastFrame", "img", "image"]) {
    if (decoder[key]) {
      closeHandle(decoder[key]);
      try {
        decoder[key] = null;
      } catch {}
    }
  }
  for (const ctxKey of ["_contexts", "contexts"]) {
    const contexts = decoder[ctxKey];
    if (contexts && typeof contexts === "object") {
      const ctxList =
        contexts instanceof Map ? contexts.values() : Object.values(contexts);
      for (const ctx of ctxList) sweepDecoderObject(ctx, visited);
    }
  }
}
function closeTrackedMediaHandles() {
  for (const decoder of [...trackedVideoDecoders]) {
    try {
      decoder.__omosMarkClosed?.();
    } catch {}
    resetAndCloseDecoder(decoder);
  }
  trackedVideoDecoders.clear();
  for (const frame of [...openVideoFrames]) {
    closeHandle(frame);
  }
  openVideoFrames.clear();
}
function releaseMediaHandles(
  rfb,
  { sealDisplay = false, includeGlobal = true } = {},
) {
  if (includeGlobal) closeTrackedMediaHandles();
  if (!rfb || typeof rfb !== "object") return;
  try {
    const queue = rfb._display?._renderQ;
    if (Array.isArray(queue)) {
      for (const item of queue) {
        if (!item || typeof item !== "object") continue;
        closeHandle(item);
        for (const value of Object.values(item)) {
          closeHandle(value);
        }
      }
      queue.length = 0;
      if (sealDisplay && !queue.__omosSealed) {
        queue.__omosSealed = true;
        queue.push = (...items) => {
          for (const item of items) {
            closeHandle(item);
            if (item && typeof item === "object") {
              for (const value of Object.values(item)) closeHandle(value);
            }
          }
          return 0;
        };
      }
    }
    if (sealDisplay && rfb._display && typeof rfb._display === "object") {
      for (const fnName of ["videoFrame", "drawImage", "imageRect"]) {
        if (typeof rfb._display[fnName] === "function") {
          rfb._display[fnName] = (...args) => {
            for (const arg of args) closeHandle(arg);
          };
        }
      }
    }
  } catch {}
  try {
    const decoders = rfb._decoders;
    if (decoders && typeof decoders === "object") {
      const visited = new Set();
      const list =
        decoders instanceof Map ? decoders.values() : Object.values(decoders);
      for (const decoder of list) {
        sweepDecoderObject(decoder, visited);
      }
    }
  } catch {}
  try {
    if (typeof rfb._display?.flush === "function") {
      rfb._display.flush();
    }
  } catch {}
  if (includeGlobal) closeTrackedMediaHandles();
}
function closeRfbSocketCleanly(rfb) {
  const sock = rfb?._sock;
  const ws = sock?._websocket;
  if (!ws || typeof ws !== "object") return;
  const readyState = ws.readyState;
  if (readyState === 1) {
    // OPEN: send an explicit RFC 6455 Normal Closure (1000) frame so upstream
    // websockify closes cleanly without emitting a reserved 1005/1006 status.
    try {
      ws.close(1000, "viewer paused");
    } catch {}
    return;
  }
  if (readyState === 0) {
    // CONNECTING: detach from RFB and close cleanly once the handshake opens
    // so Chromium does not emit "closed before the connection is established".
    try {
      sock._websocket = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.onopen = () => {
        try {
          ws.close(1000, "viewer paused");
        } catch {}
      };
      setTimeout(() => {
        try {
          if (ws.readyState === 1) ws.close(1000, "viewer paused");
        } catch {}
      }, 2000);
    } catch {}
  }
}
function clearCanvas(canvas) {
  if (!canvas || typeof canvas !== "object") return;
  try {
    if (canvas.width) canvas.width = 0;
    if (canvas.height) canvas.height = 0;
  } catch {}
}
function report(state, message, extra = {}) {
  clearTimeout(statusTimer);
  status.textContent = message;
  if (state === "connected") status.hidden = true;
  else
    statusTimer = setTimeout(
      () => {
        status.hidden = false;
      },
      lastFrameAt ? 1500 : 0,
    );
  parent.postMessage(
    {
      type: "omos.browser.status",
      status: state,
      message,
      lastFrameAt,
      framebuffer: lastFrameAt
        ? { width: retained.width, height: retained.height }
        : undefined,
      ...extra,
    },
    location.origin,
  );
}
function retain(attempt) {
  const canvas = attempt?.canvas;
  if (!canvas?.width || !canvas.height) return;
  retained.width = canvas.width;
  retained.height = canvas.height;
  retained.getContext("2d", { willReadFrequently: true }).drawImage(canvas, 0, 0);
  retained.hidden = false;
  lastFrameAt = Date.now();
}
function teardownAttempt(attempt, { retainFrame = true } = {}) {
  if (!attempt) return;
  attempt.disposed = true;
  if (retainFrame) retain(attempt);
  clearTimeout(attempt.deadline);
  cancelAnimationFrame(attempt.paint);
  if (attempt.onResize && typeof removeEventListener === "function")
    removeEventListener("resize", attempt.onResize);
  if (active === attempt) active = null;
  const rfb = attempt.rfb;
  attempt.rfb = null;
  releaseMediaHandles(rfb, { sealDisplay: true });
  closeRfbSocketCleanly(rfb);
  try {
    rfb?.disconnect();
  } catch {}
  releaseMediaHandles(rfb, { sealDisplay: true });
  const drainStale = () =>
    releaseMediaHandles(rfb, {
      sealDisplay: true,
      includeGlobal: stopped || !active || Boolean(active.disposed),
    });
  if (typeof queueMicrotask === "function") {
    queueMicrotask(drainStale);
  }
  setTimeout(drainStale, 50);
  clearCanvas(attempt.sample);
  attempt.sample = null;
  if (!retainFrame) clearCanvas(attempt.canvas);
  attempt.canvas = null;
  try {
    attempt.stage?.remove();
  } catch {}
}
function pauseViewer({ dispose = false } = {}) {
  stopped = true;
  connectGeneration += 1;
  clearTimeout(retryTimer);
  clearTimeout(statusTimer);
  if (active) teardownAttempt(active, { retainFrame: !dispose });
  if (dispose) {
    clearCanvas(retained);
    retained.hidden = true;
  }
}
function resumeViewer() {
  if (!stopped && active) return;
  stopped = false;
  failures = 0;
  clearTimeout(retryTimer);
  void connect();
}
function recover(attempt) {
  if (attempt !== active || stopped) return;
  teardownAttempt(attempt);
  report(
    "recovering",
    lastFrameAt
      ? "Reconnecting · showing the last browser frame"
      : failures >= 3
        ? "BrowserOS neo is unreachable · retrying…"
        : "Connecting to BrowserOS neo…",
  );
  // Renew the existing host cookie after a host restart, without reloading UI.
  parent.postMessage({ type: "omos.browser.reauthorize" }, location.origin);
  clearTimeout(retryTimer);
  retryTimer = setTimeout(
    connect,
    Math.min(2000, 150 * 2 ** Math.min(failures++, 4)),
  );
}
function forceReconnect(requestId) {
  pausedByHost = false;
  pausedByVisibility = false;
  stopped = false;
  failures = 0;
  connectGeneration += 1;
  clearTimeout(retryTimer);
  if (active) teardownAttempt(active);
  parent.postMessage({ type: "omos.browser.reauthorize" }, location.origin);
  report(
    "connecting",
    "Reconnecting to BrowserOS neo…",
    requestId ? { requestId } : {},
  );
  void connect();
}
async function probeBrowserReadiness() {
  if (typeof fetch !== "function") {
    return { phase: "ready", message: "Workspace browser available" };
  }
  try {
    const res = await fetch(statusEndpoint.href, {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (res.status === 401 || res.status === 403) {
      return {
        phase: "reauthorize",
        message: "Restoring workspace session...",
      };
    }
    if (!res.ok) {
      return {
        phase: "waking",
        message: "Waking your private browser...",
      };
    }
    const body = await res.json().catch(() => null);
    return classifyBrowserStatus(body);
  } catch {
    return {
      phase: "retry",
      message: "Checking workspace browser...",
    };
  }
}
async function connect() {
  if (stopped || active) return;
  clearTimeout(retryTimer);
  const myGen = ++connectGeneration;
  const readiness = await probeBrowserReadiness();
  if (stopped || active || myGen !== connectGeneration) return;
  if (readiness.phase === "waking") {
    failures = 0;
    setWakingOverlay(
      true,
      readiness.message || "Waking your private browser...",
    );
    report("waking", readiness.message || "Waking your private browser...");
    status.hidden = true;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, WAKE_POLL_MS);
    return;
  }
  if (readiness.phase === "offline") {
    setWakingOverlay(false);
    report(
      "offline",
      readiness.message ||
        "The workspace browser is offline. Start BrowserOS neo to reconnect.",
    );
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, OFFLINE_POLL_MS);
    return;
  }
  if (readiness.phase === "reauthorize") {
    parent.postMessage({ type: "omos.browser.reauthorize" }, location.origin);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, WAKE_POLL_MS);
    return;
  }
  if (readiness.phase === "retry") {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, WAKE_POLL_MS);
    return;
  }
  setWakingOverlay(false);
  const stage = document.createElement("div");
  stage.className = "desktop-attempt";
  stage.style.visibility = "hidden";
  desktop.append(stage);
  const attempt = { stage, rfb: null, canvas: null, paint: 0 };
  active = attempt;
  attempt.deadline = setTimeout(() => recover(attempt), 12000);
  try {
    RFB ||= (await import("./rfb.js")).default;
    if (active !== attempt || stopped) return;
    const rfb = new RFB(stage, endpoint.href);
    attempt.rfb = rfb;
    rfb.scaleViewport = true;
    const syncResizeMode = () => {
      // Dynamically resize the remote desktop to fill desktop/tablet viewports,
      // while scaling cleanly on narrow phone screens without shrinking Xvnc to mobile width.
      const w = typeof innerWidth === "number" ? innerWidth : 1440;
      const h = typeof innerHeight === "number" ? innerHeight : 900;
      rfb.resizeSession = w >= 700 && h >= 500;
    };
    syncResizeMode();
    if (typeof addEventListener === "function") {
      attempt.onResize = syncResizeMode;
      addEventListener("resize", syncResizeMode);
    }
    rfb.viewOnly = false;
    rfb.addEventListener("connect", () => {
      // A connected socket is not yet a painted desktop. Keep the retained
      // frame above the new attempt until framebuffer pixels have arrived.
      const connectedAt = performance.now();
      const sample = document.createElement("canvas");
      sample.width = sample.height = 16;
      attempt.sample = sample;
      const context = sample.getContext("2d", { willReadFrequently: true });
      const painted = () => {
        if (active !== attempt || stopped) return;
        const canvas = stage.querySelector("canvas");
        if (canvas?.width && canvas.height) {
          attempt.canvas = canvas;
          context.drawImage(canvas, 0, 0, 16, 16);
          const pixels = context.getImageData(0, 0, 16, 16).data;
          const nonblack = pixels.some(
            (value, index) => index % 4 !== 3 && value,
          );
          if (nonblack || performance.now() - connectedAt > 1500) {
            clearTimeout(attempt.deadline);
            retain(attempt);
            clearCanvas(sample);
            attempt.sample = null;
            stage.style.visibility = "visible";
            setWakingOverlay(false);
            failures = 0;
            report("connected", "Connected to BrowserOS neo");
            return;
          }
        }
        attempt.paint = requestAnimationFrame(painted);
      };
      attempt.paint = requestAnimationFrame(painted);
    });
    rfb.addEventListener("disconnect", () => recover(attempt));
    rfb.addEventListener("securityfailure", () => recover(attempt));
  } catch {
    recover(attempt);
  }
}
addEventListener("message", (event) => {
  if (event.source !== parent || event.origin !== location.origin) return;
  if (event.data?.type === "omos.browser.reconnect") {
    forceReconnect(event.data.requestId);
  } else if (event.data?.type === "omos.browser.pause") {
    pausedByHost = true;
    pauseViewer({ dispose: false });
  } else if (event.data?.type === "omos.browser.dispose") {
    pausedByHost = true;
    pauseViewer({ dispose: true });
  } else if (event.data?.type === "omos.browser.resume") {
    pausedByHost = false;
    pausedByVisibility = false;
    resumeViewer();
  }
});
addEventListener("online", () => {
  if (!active && !stopped && !pausedByHost && !pausedByVisibility)
    void connect();
});
addEventListener("pagehide", () => {
  pauseViewer({ dispose: true });
});
addEventListener("beforeunload", () => {
  pauseViewer({ dispose: true });
});
if (typeof document?.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (!stopped) {
        pausedByVisibility = true;
        pauseViewer({ dispose: false });
      }
    } else if (
      document.visibilityState === "visible" &&
      pausedByVisibility &&
      !pausedByHost
    ) {
      pausedByVisibility = false;
      resumeViewer();
    }
  });
}
report("connecting", "Connecting to BrowserOS neo…");
void connect();
