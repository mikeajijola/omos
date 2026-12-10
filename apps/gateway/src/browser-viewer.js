// The desktop transport lives independently of workspace React and agent turns.
const desktop = document.getElementById("desktop"),
  retained = document.getElementById("retained"),
  status = document.getElementById("connection");
const endpoint = new URL("./websockify", import.meta.url);
endpoint.protocol = location.protocol === "https:" ? "wss:" : "ws:";
let active = null,
  retryTimer,
  statusTimer,
  stopped = false,
  failures = 0,
  lastFrameAt = 0,
  RFB;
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
  retained.getContext("2d").drawImage(canvas, 0, 0);
  retained.hidden = false;
  lastFrameAt = Date.now();
}
function teardownAttempt(attempt) {
  if (!attempt) return;
  retain(attempt);
  clearTimeout(attempt.deadline);
  cancelAnimationFrame(attempt.paint);
  if (attempt.onResize && typeof removeEventListener === "function")
    removeEventListener("resize", attempt.onResize);
  if (active === attempt) active = null;
  try {
    attempt.rfb?.disconnect();
  } catch {}
  try {
    attempt.stage?.remove();
  } catch {}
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
  stopped = false;
  failures = 0;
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
async function connect() {
  if (stopped || active) return;
  clearTimeout(retryTimer);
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
            stage.style.visibility = "visible";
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
  }
});
addEventListener("online", () => {
  if (!active) void connect();
});
addEventListener("pagehide", () => {
  stopped = true;
  clearTimeout(retryTimer);
  clearTimeout(statusTimer);
  clearTimeout(active?.deadline);
  cancelAnimationFrame(active?.paint);
  active?.rfb?.disconnect();
});
report("connecting", "Connecting to BrowserOS neo…");
void connect();
