import http from "node:http";
import fs from "node:fs/promises";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  APK_TEMP_DIR,
  DEFAULT_DEVICE_ID,
  ValidationError,
  createAdbClient,
  downloadAndVerifyApk,
  readPngDimensions,
  validateApkDownloadUrl,
  validateDeviceId,
  validatePackageName,
  validateSha256Hex,
} from "./adb.mjs";

const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1000;
const MIN_SESSION_TTL_SECONDS = 30;
const MAX_SESSION_TTL_SECONDS = 1800;
const DEFAULT_INSTALL_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_INSTALLS = 32;
const MAX_INSTALL_HISTORY = 256;
const MAX_JSON_BODY_BYTES = 4096;
const MAX_ACTIVE_SESSIONS = 64;
const MAX_TOMBSTONES = 512;
const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
const INSTALL_REQUEST_ID_RE = /^inst_[a-f0-9]{24}$/;

function sha256Buffer(value) {
  return createHash("sha256").update(String(value)).digest();
}

function sha256Hex(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function parseBearerToken(req) {
  const header = String(req?.headers?.authorization || "");
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return match ? match[1] : null;
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function baseSecurityHeaders() {
  return {
    "cache-control": "no-store, no-cache, must-revalidate, private",
    pragma: "no-cache",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
  };
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    ...baseSecurityHeaders(),
    "content-type": "application/json; charset=utf-8",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const err = new Error("Request body is too large");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ValidationError("Request body must be a JSON object");
    }
    return parsed;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError("Invalid JSON request body");
  }
}

function renderViewerHtml({ nonce, screenWidth, screenHeight, expiresAtIso }) {
  const safeWidth = Number.isInteger(screenWidth) && screenWidth > 0 ? screenWidth : 720;
  const safeHeight = Number.isInteger(screenHeight) && screenHeight > 0 ? screenHeight : 1280;
  const safeExpiresIso = String(expiresAtIso).replace(/[^0-9A-Za-z:.\-+]/g, "");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
  <meta name="referrer" content="no-referrer" />
  <title>Android Phone Bridge</title>
  <style nonce="${nonce}">
    :root {
      --bg: #0b0e14;
      --panel: #141923;
      --panel-2: #1c2331;
      --border: #2a3346;
      --text: #e6edf7;
      --muted: #93a1b8;
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --danger: #ef4444;
      --ok: #22c55e;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      height: 100%;
    }
    .app {
      min-height: 100%;
      max-width: 520px;
      margin: 0 auto;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 8px 12px;
      font-size: 13px;
    }
    .status-group {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 600;
    }
    .dot {
      width: 9px;
      height: 9px;
      border-radius: 999px;
      background: var(--ok);
      box-shadow: 0 0 8px rgba(34, 197, 94, 0.7);
    }
    .dot.warn { background: #f59e0b; box-shadow: none; }
    .dot.dead { background: var(--danger); box-shadow: none; }
    .timer {
      color: var(--muted);
      font-variant-numeric: tabular-nums;
      font-size: 12px;
    }
    .stage-wrap {
      position: relative;
      display: flex;
      justify-content: center;
      align-items: center;
      background: #05070b;
      border: 1px solid var(--border);
      border-radius: 16px;
      overflow: hidden;
      padding: 6px;
      touch-action: none;
    }
    .screen-box {
      position: relative;
      display: inline-block;
      max-height: 68vh;
      max-width: 100%;
      user-select: none;
    }
    #screen {
      display: block;
      max-height: 68vh;
      max-width: 100%;
      width: auto;
      height: auto;
      border-radius: 10px;
      cursor: crosshair;
      background: #0d1118;
      touch-action: none;
    }
    .ripple {
      position: absolute;
      width: 24px;
      height: 24px;
      border-radius: 999px;
      border: 2px solid var(--accent);
      background: rgba(59, 130, 246, 0.25);
      transform: translate(-50%, -50%);
      pointer-events: none;
      animation: pulse 360ms ease-out forwards;
    }
    @keyframes pulse {
      from { opacity: 1; transform: translate(-50%, -50%) scale(0.6); }
      to { opacity: 0; transform: translate(-50%, -50%) scale(1.7); }
    }
    .overlay {
      position: absolute;
      inset: 0;
      display: none;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 8px;
      background: rgba(5, 7, 11, 0.88);
      text-align: center;
      padding: 20px;
    }
    .overlay.visible { display: flex; }
    .overlay h2 { margin: 0; font-size: 18px; color: var(--danger); }
    .overlay p { margin: 0; font-size: 13px; color: var(--muted); }
    .controls {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 8px;
    }
    .controls-row-2 {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 8px;
    }
    button {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--text);
      border-radius: 10px;
      padding: 10px 6px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: background 120ms ease, border-color 120ms ease;
    }
    button:hover { background: var(--panel-2); border-color: #3c4861; }
    button:active { transform: translateY(1px); }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .input-form {
      display: flex;
      gap: 8px;
    }
    .input-form input {
      flex: 1;
      min-width: 0;
      background: var(--panel);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 10px;
      padding: 10px 12px;
      font-size: 14px;
      outline: none;
    }
    .input-form input:focus { border-color: var(--accent); }
    .input-form button {
      background: var(--accent);
      border-color: var(--accent);
      padding: 10px 16px;
    }
    .input-form button:hover { background: var(--accent-hover); }
    .hint {
      font-size: 11px;
      color: var(--muted);
      text-align: center;
    }
  </style>
</head>
<body>
  <main class="app">
    <header class="topbar">
      <div class="status-group">
        <span id="dot" class="dot"></span>
        <span id="statusText">Live</span>
      </div>
      <div class="timer" id="timer">Expires --:--</div>
    </header>

    <section class="stage-wrap">
      <div class="screen-box" id="screenBox">
        <img id="screen" alt="Android device screen" draggable="false" />
      </div>
      <div class="overlay" id="overlay">
        <h2 id="overlayTitle">Session Ended</h2>
        <p id="overlayDesc">This viewer link is expired or revoked. Request a new link from your owner channel.</p>
      </div>
    </section>

    <section class="controls" aria-label="Android navigation">
      <button type="button" data-key="BACK">Back</button>
      <button type="button" data-key="HOME">Home</button>
      <button type="button" data-key="APP_SWITCH">Recents</button>
      <button type="button" data-key="WAKEUP">Wake</button>
    </section>

    <section class="controls-row-2" aria-label="Gestures and keys">
      <button type="button" id="btnSwipeUp">Swipe Up</button>
      <button type="button" id="btnSwipeDown">Swipe Down</button>
      <button type="button" data-key="ENTER">Enter</button>
      <button type="button" data-key="DEL">Del</button>
    </section>

    <form class="input-form" id="textForm" autocomplete="off">
      <input
        id="textInput"
        type="text"
        maxlength="128"
        placeholder="Type text into focused Android field..."
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
      />
      <button type="submit" id="btnSend">Send</button>
    </form>

    <div class="hint" id="hint">Tap or drag directly on screen to interact (${safeWidth}x${safeHeight})</div>
  </main>

  <script nonce="${nonce}">
    (() => {
      const basePath = window.location.pathname.replace(/\\/$/, "");
      const expiresAtMs = Date.parse("${safeExpiresIso}");
      let screenWidth = ${safeWidth};
      let screenHeight = ${safeHeight};
      let stopped = false;
      let pollTimer = null;
      let activeBlobUrl = null;
      let dragStart = null;

      const screenEl = document.getElementById("screen");
      const screenBox = document.getElementById("screenBox");
      const dotEl = document.getElementById("dot");
      const statusText = document.getElementById("statusText");
      const timerEl = document.getElementById("timer");
      const overlayEl = document.getElementById("overlay");
      const overlayTitle = document.getElementById("overlayTitle");
      const overlayDesc = document.getElementById("overlayDesc");
      const hintEl = document.getElementById("hint");
      const textForm = document.getElementById("textForm");
      const textInput = document.getElementById("textInput");

      function setStatus(mode, label) {
        dotEl.className = "dot" + (mode === "live" ? "" : " " + mode);
        statusText.textContent = label;
      }

      function terminateSession(title, desc) {
        if (stopped) return;
        stopped = true;
        if (pollTimer) clearTimeout(pollTimer);
        setStatus("dead", "Ended");
        overlayTitle.textContent = title;
        overlayDesc.textContent = desc;
        overlayEl.classList.add("visible");
        for (const el of document.querySelectorAll("button, input")) {
          el.disabled = true;
        }
      }

      function updateTimer() {
        if (stopped) return;
        const remainingSec = Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000));
        const mm = String(Math.floor(remainingSec / 60)).padStart(2, "0");
        const ss = String(remainingSec % 60).padStart(2, "0");
        timerEl.textContent = "Expires " + mm + ":" + ss;
        if (remainingSec === 0) {
          terminateSession("Session Expired", "Request a fresh link to continue.");
        }
      }

      function scheduleNextFrame(delayMs) {
        if (stopped) return;
        if (pollTimer) clearTimeout(pollTimer);
        if (document.hidden) return;
        pollTimer = setTimeout(fetchFrame, delayMs);
      }

      async function fetchFrame() {
        if (stopped || document.hidden) return;
        try {
          const resp = await fetch(basePath + "/frame.png?t=" + Date.now(), {
            cache: "no-store",
            credentials: "same-origin",
          });
          if (resp.status === 410 || resp.status === 401) {
            terminateSession(
              resp.status === 410 ? "Session Expired" : "Unauthorized",
              "This viewer link is no longer valid.",
            );
            return;
          }
          if (!resp.ok) {
            setStatus("warn", "Reconnecting...");
            scheduleNextFrame(1200);
            return;
          }
          const w = Number(resp.headers.get("x-screen-width"));
          const h = Number(resp.headers.get("x-screen-height"));
          if (Number.isInteger(w) && w > 0 && Number.isInteger(h) && h > 0) {
            screenWidth = w;
            screenHeight = h;
            hintEl.textContent = "Tap or drag directly on screen to interact (" + w + "x" + h + ")";
          }
          const blob = await resp.blob();
          const nextUrl = URL.createObjectURL(blob);
          const prevUrl = activeBlobUrl;
          activeBlobUrl = nextUrl;
          screenEl.onload = () => {
            if (prevUrl) URL.revokeObjectURL(prevUrl);
          };
          screenEl.src = nextUrl;
          setStatus("live", "Live");
          scheduleNextFrame(600);
        } catch {
          setStatus("warn", "Offline");
          scheduleNextFrame(1200);
        }
      }

      async function sendAction(payload) {
        if (stopped) return;
        try {
          const resp = await fetch(basePath + "/action", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
            cache: "no-store",
            credentials: "same-origin",
          });
          if (resp.status === 410 || resp.status === 401) {
            terminateSession("Session Ended", "This viewer link is no longer valid.");
            return;
          }
          scheduleNextFrame(140);
        } catch {
          setStatus("warn", "Action failed");
        }
      }

      function mapPointerToAndroid(clientX, clientY) {
        const rect = screenEl.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        const relX = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        const relY = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
        return {
          x: Math.min(screenWidth - 1, Math.max(0, Math.round(relX * screenWidth))),
          y: Math.min(screenHeight - 1, Math.max(0, Math.round(relY * screenHeight))),
          localX: clientX - rect.left,
          localY: clientY - rect.top,
        };
      }

      function showRipple(localX, localY) {
        const el = document.createElement("span");
        el.className = "ripple";
        el.style.left = localX + "px";
        el.style.top = localY + "px";
        screenBox.appendChild(el);
        setTimeout(() => el.remove(), 380);
      }

      screenEl.addEventListener("pointerdown", (ev) => {
        if (stopped || ev.button > 0) return;
        const pt = mapPointerToAndroid(ev.clientX, ev.clientY);
        if (!pt) return;
        dragStart = { ...pt, clientX: ev.clientX, clientY: ev.clientY };
        screenEl.setPointerCapture?.(ev.pointerId);
      });

      screenEl.addEventListener("pointerup", (ev) => {
        if (stopped || !dragStart) return;
        const end = mapPointerToAndroid(ev.clientX, ev.clientY);
        const start = dragStart;
        dragStart = null;
        if (!end) return;
        const dist = Math.hypot(ev.clientX - start.clientX, ev.clientY - start.clientY);
        if (dist > 22) {
          sendAction({ type: "swipe", x1: start.x, y1: start.y, x2: end.x, y2: end.y, durationMs: 260 });
        } else {
          showRipple(end.localX, end.localY);
          sendAction({ type: "tap", x: end.x, y: end.y });
        }
      });

      screenEl.addEventListener("pointercancel", () => { dragStart = null; });

      for (const btn of document.querySelectorAll("[data-key]")) {
        btn.addEventListener("click", () => {
          sendAction({ type: "key", key: btn.dataset.key });
        });
      }

      document.getElementById("btnSwipeUp").addEventListener("click", () => {
        const cx = Math.round(screenWidth / 2);
        sendAction({
          type: "swipe",
          x1: cx,
          y1: Math.round(screenHeight * 0.78),
          x2: cx,
          y2: Math.round(screenHeight * 0.24),
          durationMs: 280,
        });
      });

      document.getElementById("btnSwipeDown").addEventListener("click", () => {
        const cx = Math.round(screenWidth / 2);
        sendAction({
          type: "swipe",
          x1: cx,
          y1: Math.round(screenHeight * 0.24),
          x2: cx,
          y2: Math.round(screenHeight * 0.78),
          durationMs: 280,
        });
      });

      textForm.addEventListener("submit", (ev) => {
        ev.preventDefault();
        const value = textInput.value;
        if (!value) return;
        textInput.value = "";
        sendAction({ type: "text", text: value });
      });

      document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
          if (pollTimer) clearTimeout(pollTimer);
          setStatus("warn", "Paused");
        } else if (!stopped) {
          fetchFrame();
        }
      });

      updateTimer();
      setInterval(updateTimer, 1000);
      fetchFrame();
    })();
  </script>
</body>
</html>`;
}

function sanitizeShortText(value, maxLen = 128) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new ValidationError("Expected a string value");
  }
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length > maxLen) {
    throw new ValidationError(`Text exceeds maximum length of ${maxLen} characters`);
  }
  return cleaned;
}

function deriveLabelFromUrl(urlStr, host) {
  try {
    const u = new URL(urlStr);
    const parts = u.pathname.split("/").filter(Boolean);
    const last = parts.length > 0 ? decodeURIComponent(parts[parts.length - 1]) : "";
    const cleaned = last.replace(/[\x00-\x1f\x7f]/g, "").trim();
    if (cleaned && cleaned.length <= 128) return cleaned;
  } catch {
    // Fallback to host
  }
  return host;
}

export function createAndroidBridge({
  adb,
  adbFactory = null,
  defaultDeviceId = null,
  token,
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
  maxSessions = MAX_ACTIVE_SESSIONS,
  installTtlMs = DEFAULT_INSTALL_TTL_MS,
  maxPendingInstalls = MAX_PENDING_INSTALLS,
  apkTempDir = APK_TEMP_DIR,
  downloadApk = downloadAndVerifyApk,
  now = () => Date.now(),
  autoConnectOnHealth = true,
} = {}) {
  if (!adb) {
    throw new Error("An ADB client instance is required");
  }
  if (typeof token !== "string" || token.trim().length < 16) {
    throw new Error("ANDROID_BRIDGE_TOKEN must be a string of at least 16 characters");
  }
  const effectiveDefaultDeviceId =
    defaultDeviceId || adb.host || process.env.ANDROID_ADB_HOST || DEFAULT_DEVICE_ID;
  const expectedTokenDigest = sha256Buffer(token);
  const sessions = new Map();
  const installRequests = new Map();
  const deviceClients = new Map([[effectiveDefaultDeviceId, adb]]);

  function resolveDevice(rawDeviceId) {
    const hasExplicit = rawDeviceId !== undefined && rawDeviceId !== null && rawDeviceId !== "";
    const deviceId = validateDeviceId(rawDeviceId, effectiveDefaultDeviceId);
    let client = deviceClients.get(deviceId);
    if (!client) {
      if (typeof adbFactory === "function") {
        client = adbFactory(deviceId);
      } else if (typeof adb.forDevice === "function") {
        client = adb.forDevice(deviceId);
      } else {
        client = createAdbClient({ host: deviceId, port: 5555 });
      }
      deviceClients.set(deviceId, client);
    }
    return { deviceId, client, hasExplicit };
  }

  function pruneInstallRequests() {
    const current = now();
    let pendingCount = 0;
    const terminalKeys = [];
    for (const [id, rec] of installRequests.entries()) {
      if (rec.status === "pending_approval" && current >= rec.expiresAt) {
        rec.status = "expired";
        rec.completedAt = current;
      }
      if (rec.status === "pending_approval" || rec.status === "installing") {
        pendingCount++;
      } else {
        terminalKeys.push(id);
      }
    }
    while (terminalKeys.length > MAX_INSTALL_HISTORY) {
      const oldest = terminalKeys.shift();
      installRequests.delete(oldest);
    }
    return pendingCount;
  }

  function serializeInstallRequest(rec) {
    return {
      requestId: rec.requestId,
      status: rec.status,
      deviceId: rec.deviceId,
      url: rec.url,
      host: rec.host,
      label: rec.label,
      packageName: rec.packageName,
      expectedSha256: rec.expectedSha256,
      reason: rec.reason,
      requestedBy: rec.requestedBy,
      createdAt: new Date(rec.createdAt).toISOString(),
      expiresAt: new Date(rec.expiresAt).toISOString(),
      ...(rec.decidedAt ? { decidedAt: new Date(rec.decidedAt).toISOString() } : {}),
      ...(rec.completedAt ? { completedAt: new Date(rec.completedAt).toISOString() } : {}),
      ...(rec.sha256 ? { sha256: rec.sha256 } : {}),
      ...(rec.bytes !== null ? { bytes: rec.bytes } : {}),
      ...(rec.error ? { error: rec.error } : {}),
    };
  }

  function createInstallRequest({
    url,
    label,
    packageName,
    expectedSha256,
    reason,
    requestedBy,
    deviceId,
  } = {}) {
    const { deviceId: validDeviceId } = resolveDevice(deviceId);
    const validatedUrl = validateApkDownloadUrl(url);
    const validatedPkg =
      packageName !== undefined && packageName !== null && packageName !== ""
        ? validatePackageName(packageName)
        : null;
    const validatedSha = validateSha256Hex(expectedSha256);
    const cleanLabel =
      sanitizeShortText(label, 128) || deriveLabelFromUrl(validatedUrl.url, validatedUrl.host);
    const cleanReason = sanitizeShortText(reason, 256);
    const cleanRequestedBy = sanitizeShortText(requestedBy, 128);

    const activePending = pruneInstallRequests();
    if (activePending >= maxPendingInstalls) {
      const err = new Error(`Too many pending install requests (max ${maxPendingInstalls})`);
      err.status = 429;
      throw err;
    }

    const createdAt = now();
    const requestId = `inst_${randomBytes(12).toString("hex")}`;
    const record = {
      requestId,
      status: "pending_approval",
      deviceId: validDeviceId,
      url: validatedUrl.url,
      host: validatedUrl.host,
      label: cleanLabel,
      packageName: validatedPkg,
      expectedSha256: validatedSha,
      reason: cleanReason,
      requestedBy: cleanRequestedBy,
      createdAt,
      expiresAt: createdAt + installTtlMs,
      decidedAt: null,
      completedAt: null,
      sha256: null,
      bytes: null,
      error: null,
    };
    installRequests.set(requestId, record);
    return serializeInstallRequest(record);
  }

  function verifyBearer(req) {
    const provided = parseBearerToken(req);
    if (!provided) return false;
    const providedDigest = sha256Buffer(provided);
    return (
      providedDigest.length === expectedTokenDigest.length &&
      timingSafeEqual(providedDigest, expectedTokenDigest)
    );
  }

  function pruneSessions() {
    const current = now();
    let activeCount = 0;
    const tombstones = [];
    const activeKeys = [];

    for (const [key, entry] of sessions.entries()) {
      const expired = current >= entry.expiresAt;
      if (entry.status === "active" && !expired) {
        activeCount++;
        activeKeys.push(key);
      } else {
        tombstones.push(key);
      }
    }

    while (activeCount > maxSessions && activeKeys.length > 0) {
      const oldestKey = activeKeys.shift();
      const entry = sessions.get(oldestKey);
      if (entry) {
        entry.status = "revoked";
        tombstones.push(oldestKey);
      }
      activeCount--;
    }

    while (tombstones.length > MAX_TOMBSTONES) {
      const oldestTombstone = tombstones.shift();
      sessions.delete(oldestTombstone);
    }
  }

  function mintSession({ ttlSeconds, deviceId } = {}) {
    const { deviceId: validDeviceId } = resolveDevice(deviceId);
    let effectiveTtlMs = sessionTtlMs;
    if (ttlSeconds !== undefined) {
      if (
        typeof ttlSeconds !== "number" ||
        !Number.isInteger(ttlSeconds) ||
        ttlSeconds < MIN_SESSION_TTL_SECONDS ||
        ttlSeconds > MAX_SESSION_TTL_SECONDS
      ) {
        throw new ValidationError(
          `ttlSeconds must be an integer between ${MIN_SESSION_TTL_SECONDS} and ${MAX_SESSION_TTL_SECONDS}`,
        );
      }
      effectiveTtlMs = ttlSeconds * 1000;
    }

    const createdAt = now();
    const expiresAt = createdAt + effectiveTtlMs;
    const sessionToken = randomBytes(32).toString("base64url");
    const tokenKey = sha256Hex(sessionToken);

    sessions.set(tokenKey, {
      status: "active",
      deviceId: validDeviceId,
      createdAt,
      expiresAt,
    });
    pruneSessions();

    return {
      sessionToken,
      viewerPath: `/phone/s/${sessionToken}`,
      deviceId: validDeviceId,
      expiresAt: new Date(expiresAt).toISOString(),
      ttlSeconds: Math.round(effectiveTtlMs / 1000),
    };
  }

  function revokeSession(rawToken, { expectedDeviceId = null } = {}) {
    if (typeof rawToken !== "string" || !SESSION_TOKEN_RE.test(rawToken)) {
      return { found: false, forbidden: false };
    }
    const tokenKey = sha256Hex(rawToken);
    const entry = sessions.get(tokenKey);
    if (!entry) return { found: false, forbidden: false };
    if (expectedDeviceId && entry.deviceId !== expectedDeviceId) {
      return { found: true, forbidden: true };
    }
    entry.status = "revoked";
    pruneSessions();
    return { found: true, forbidden: false };
  }

  function checkViewerSession(rawToken) {
    if (typeof rawToken !== "string" || !SESSION_TOKEN_RE.test(rawToken)) {
      return { ok: false, status: 401, error: "Invalid session token" };
    }
    const tokenKey = sha256Hex(rawToken);
    const entry = sessions.get(tokenKey);
    if (!entry) {
      return { ok: false, status: 401, error: "Invalid session token" };
    }
    if (entry.status === "revoked") {
      return { ok: false, status: 410, error: "Session revoked" };
    }
    if (now() >= entry.expiresAt) {
      return { ok: false, status: 410, error: "Session expired" };
    }
    return { ok: true, session: entry };
  }

  function requireBearer(req, res) {
    if (!verifyBearer(req)) {
      sendJson(
        res,
        401,
        { error: "Unauthorized" },
        { "www-authenticate": 'Bearer realm="android-bridge"' },
      );
      return false;
    }
    return true;
  }

  async function handle(req, res, url = new URL(req.url, "http://127.0.0.1")) {
    const { pathname } = url;
    const method = (req.method || "GET").toUpperCase();

    // 1. Internal Health endpoint (Bearer auth)
    if (pathname === "/health") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      if (!requireBearer(req, res)) return true;

      const { deviceId, client, hasExplicit } = resolveDevice(url.searchParams.get("deviceId"));
      let connected = false;
      try {
        connected = await client.isConnected();
        if (!connected && autoConnectOnHealth) {
          const result = await client.connect();
          connected = Boolean(result?.connected);
        }
      } catch {
        connected = false;
      }
      sendJson(res, 200, {
        ok: true,
        adbTarget: client.target,
        connected,
        ...(hasExplicit ? { deviceId } : {}),
      });
      return true;
    }

    // 2. Mint owner-only viewer session (Bearer auth)
    if (pathname === "/v1/phone/sessions") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      if (!requireBearer(req, res)) return true;
      const body = await readJsonBody(req);
      const rawDeviceId = body.deviceId ?? url.searchParams.get("deviceId");
      const created = mintSession({ ttlSeconds: body.ttlSeconds, deviceId: rawDeviceId });
      sendJson(res, 201, created);
      return true;
    }

    // 3. Revoke viewer session (Bearer auth)
    const revokeMatch = /^\/v1\/phone\/sessions\/([^/]+)$/.exec(pathname);
    if (revokeMatch) {
      if (method !== "DELETE") {
        sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      if (!requireBearer(req, res)) return true;
      const rawToken = safeDecodeURIComponent(revokeMatch[1]);
      const rawDeviceId = url.searchParams.get("deviceId");
      const expectedDeviceId = rawDeviceId ? resolveDevice(rawDeviceId).deviceId : null;
      const outcome = rawToken
        ? revokeSession(rawToken, { expectedDeviceId })
        : { found: false, forbidden: false };
      if (outcome.forbidden) {
        sendJson(res, 403, { error: "Session is bound to a different Android device" });
        return true;
      }
      if (!outcome.found) {
        sendJson(res, 404, { error: "Session not found" });
        return true;
      }
      sendJson(res, 200, { ok: true, revoked: true });
      return true;
    }

    // 4. Structured numeric-only OTP extraction (Bearer auth; supports both GET and POST)
    if (pathname === "/v1/phone/otp") {
      if (method !== "POST" && method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      if (!requireBearer(req, res)) return true;
      const body = method === "POST" ? await readJsonBody(req) : {};
      const senderHint = body.senderHint ?? url.searchParams.get("senderHint") ?? undefined;
      const rawDeviceId = body.deviceId ?? url.searchParams.get("deviceId");
      const { client } = resolveDevice(rawDeviceId);
      const result = await client.extractNotificationOtp({ senderHint });
      if (result && result.matched === true && /^\d{4,8}$/.test(String(result.code))) {
        sendJson(res, 200, {
          matched: true,
          code: String(result.code),
          packageName:
            typeof result.packageName === "string" && /^[a-zA-Z0-9._-]{1,128}$/.test(result.packageName)
              ? result.packageName
              : "unknown",
        });
      } else {
        sendJson(res, 200, { matched: false });
      }
      return true;
    }

    // 4b. List installed Android apps (Bearer auth)
    if (pathname === "/v1/phone/apps") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      if (!requireBearer(req, res)) return true;
      const thirdPartyOnly = url.searchParams.get("all") !== "1";
      const { deviceId, client, hasExplicit } = resolveDevice(url.searchParams.get("deviceId"));
      const packages = await client.listPackages({ thirdPartyOnly });
      sendJson(res, 200, {
        ok: true,
        ...(hasExplicit ? { deviceId } : {}),
        packages,
      });
      return true;
    }

    // 4c. Launch an already-installed Android app (Bearer auth)
    if (pathname === "/v1/phone/apps/launch") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      if (!requireBearer(req, res)) return true;
      const body = await readJsonBody(req);
      const rawDeviceId = body.deviceId ?? url.searchParams.get("deviceId");
      const { deviceId, client, hasExplicit } = resolveDevice(rawDeviceId);
      const validPkg = validatePackageName(body.packageName);
      const installed = await client.listPackages({ thirdPartyOnly: false });
      if (!installed.includes(validPkg)) {
        sendJson(res, 404, { error: `Package is not installed: ${validPkg}` });
        return true;
      }
      await client.launchApp(validPkg);
      sendJson(res, 200, {
        ok: true,
        ...(hasExplicit ? { deviceId } : {}),
        packageName: validPkg,
        launched: true,
      });
      return true;
    }

    // 4d. Owner-approved APK install requests queue (Bearer auth)
    if (pathname === "/v1/phone/install-requests") {
      if (!requireBearer(req, res)) return true;
      if (method === "GET") {
        pruneInstallRequests();
        const statusFilter = url.searchParams.get("status");
        const rawDeviceFilter = url.searchParams.get("deviceId");
        const deviceFilter = rawDeviceFilter ? resolveDevice(rawDeviceFilter).deviceId : null;
        const list = [];
        for (const rec of installRequests.values()) {
          if (statusFilter && rec.status !== statusFilter) continue;
          if (deviceFilter && rec.deviceId !== deviceFilter) continue;
          list.push(serializeInstallRequest(rec));
        }
        list.reverse();
        sendJson(res, 200, { ok: true, requests: list });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const created = createInstallRequest({
          url: body.url,
          label: body.label,
          packageName: body.packageName,
          expectedSha256: body.expectedSha256,
          reason: body.reason,
          requestedBy: body.requestedBy,
          deviceId: body.deviceId ?? url.searchParams.get("deviceId"),
        });
        sendJson(res, 201, created);
        return true;
      }
      sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }

    // 4e. Inspect, approve, or reject a specific install request (Bearer auth)
    const installReqMatch = /^\/v1\/phone\/install-requests\/([^/]+)(?:\/(approve|reject))?$/.exec(
      pathname,
    );
    if (installReqMatch) {
      if (!requireBearer(req, res)) return true;
      const rawId = safeDecodeURIComponent(installReqMatch[1]);
      const action = installReqMatch[2] || "";
      if (!rawId || !INSTALL_REQUEST_ID_RE.test(rawId)) {
        sendJson(res, 400, { error: "Invalid install request ID" });
        return true;
      }
      const rawDeviceFilter = url.searchParams.get("deviceId");
      const expectedDeviceId = rawDeviceFilter ? resolveDevice(rawDeviceFilter).deviceId : null;
      pruneInstallRequests();
      const rec = installRequests.get(rawId);
      if (!rec) {
        sendJson(res, 404, { error: "Install request not found" });
        return true;
      }
      if (expectedDeviceId && rec.deviceId !== expectedDeviceId) {
        sendJson(res, 403, { error: "Install request is bound to a different Android device" });
        return true;
      }

      if (action === "") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        sendJson(res, 200, serializeInstallRequest(rec));
        return true;
      }

      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }

      if (rec.status === "expired") {
        sendJson(res, 410, {
          error: "Install request has expired",
          ...serializeInstallRequest(rec),
        });
        return true;
      }
      if (rec.status !== "pending_approval") {
        sendJson(res, 409, {
          error: `Install request is already ${rec.status}`,
          ...serializeInstallRequest(rec),
        });
        return true;
      }

      if (action === "reject") {
        rec.status = "rejected";
        rec.decidedAt = now();
        rec.completedAt = rec.decidedAt;
        sendJson(res, 200, { ok: true, ...serializeInstallRequest(rec) });
        return true;
      }

      if (action === "approve") {
        res.setTimeout?.(180_000);
        rec.status = "installing";
        rec.decidedAt = now();
        const { client: installAdb } = resolveDevice(rec.deviceId);
        let downloadedPath = null;
        try {
          const downloaded = await downloadApk({
            url: rec.url,
            expectedSha256: rec.expectedSha256,
            tempDir: apkTempDir,
          });
          downloadedPath = downloaded.filePath;
          rec.sha256 = downloaded.sha256;
          rec.bytes = downloaded.bytes;

          await installAdb.installApkFile(downloaded.filePath, { allowedDir: apkTempDir });
          rec.status = "installed";
          rec.completedAt = now();
          sendJson(res, 200, { ok: true, ...serializeInstallRequest(rec) });
          return true;
        } catch (err) {
          rec.status = "failed";
          rec.completedAt = now();
          rec.error = String(err?.message || "APK install failed").slice(0, 300);
          const status =
            err && Number.isInteger(err.status)
              ? err.status
              : err instanceof ValidationError
                ? 400
                : 502;
          sendJson(res, status, {
            ok: false,
            error: rec.error,
            ...serializeInstallRequest(rec),
          });
          return true;
        } finally {
          if (downloadedPath) {
            await fs.unlink(downloadedPath).catch(() => {});
          }
        }
      }
    }

    // 5. Owner Interactive Web Screen UI & Frame & Action routes
    const viewerMatch = /^\/phone\/s\/([^/]+)(?:\/(frame\.png|action))?$/.exec(pathname);
    if (viewerMatch) {
      const rawToken = safeDecodeURIComponent(viewerMatch[1]);
      const subroute = viewerMatch[2] || "";
      const check = checkViewerSession(rawToken || "");
      if (!check.ok) {
        sendJson(res, check.status, { error: check.error });
        return true;
      }

      const queryDeviceId = url.searchParams.get("deviceId");
      if (queryDeviceId && queryDeviceId !== check.session.deviceId) {
        sendJson(res, 403, { error: "Session is bound to a different Android device" });
        return true;
      }
      const { client: sessionAdb } = resolveDevice(check.session.deviceId);

      if (subroute === "") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        let dims = { width: 720, height: 1280 };
        try {
          dims = await sessionAdb.getScreenSize();
        } catch {
          // Device may still be booting; UI updates dimensions from frame headers once live.
        }
        const nonce = randomBytes(16).toString("base64");
        const html = renderViewerHtml({
          nonce,
          screenWidth: dims.width,
          screenHeight: dims.height,
          expiresAtIso: new Date(check.session.expiresAt).toISOString(),
        });
        res.writeHead(200, {
          ...baseSecurityHeaders(),
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": [
            "default-src 'none'",
            `script-src 'nonce-${nonce}'`,
            `style-src 'nonce-${nonce}'`,
            "img-src 'self' blob: data:",
            "connect-src 'self'",
            "form-action 'self'",
            "frame-ancestors 'none'",
            "base-uri 'none'",
          ].join("; "),
        });
        res.end(html);
        return true;
      }

      if (subroute === "frame.png") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        let png;
        try {
          png = await sessionAdb.screencapPng();
        } catch {
          sendJson(res, 503, { error: "Android screen unavailable" });
          return true;
        }
        const dims = readPngDimensions(png);
        const headers = {
          ...baseSecurityHeaders(),
          "content-type": "image/png",
          "content-length": String(png.length),
          "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        };
        if (dims) {
          headers["x-screen-width"] = String(dims.width);
          headers["x-screen-height"] = String(dims.height);
        }
        res.writeHead(200, headers);
        res.end(png);
        return true;
      }

      if (subroute === "action") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        const body = await readJsonBody(req);
        if (body.deviceId !== undefined && body.deviceId !== check.session.deviceId) {
          sendJson(res, 403, { error: "Session is bound to a different Android device" });
          return true;
        }
        const type = body.type;
        if (type === "tap") {
          await sessionAdb.tap(body.x, body.y);
        } else if (type === "swipe") {
          await sessionAdb.swipe(body.x1, body.y1, body.x2, body.y2, body.durationMs);
        } else if (type === "key") {
          await sessionAdb.keyEvent(body.key);
        } else if (type === "text") {
          await sessionAdb.inputText(body.text);
        } else {
          throw new ValidationError("Unsupported action type");
        }
        sendJson(res, 200, { ok: true, type });
        return true;
      }
    }

    return false;
  }

  return Object.freeze({
    handle,
    verifyBearer,
    mintSession,
    revokeSession,
    checkViewerSession,
    createInstallRequest,
  });
}

export function createAndroidBridgeServer(options) {
  const bridge = createAndroidBridge(options);
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const handled = await bridge.handle(req, res, url);
      if (!handled) {
        sendJson(res, 404, { error: "Not found" });
      }
    } catch (error) {
      const status =
        error && Number.isInteger(error.status)
          ? error.status
          : error instanceof ValidationError
            ? 400
            : 500;
      const message = status >= 500 ? "Internal server error" : error.message;
      sendJson(res, status, { error: message });
    }
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;

  return {
    server,
    bridge,
    async listen(port = 3240, host = "127.0.0.1") {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      return server.address();
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
