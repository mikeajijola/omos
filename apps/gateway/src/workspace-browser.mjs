import http from "node:http";
import fs from "node:fs/promises";
import { Transform } from "node:stream";
import { build } from "esbuild";

const prefix = "/api/browser/desktop/";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const ACTOR_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const DEFAULT_SURFACE_NAMESPACE = "omos-system";
const WAKING_BROWSER_STATUSES = new Set([
  "waking",
  "starting",
  "provisioning",
  "sleeping",
]);
const READY_BROWSER_STATUSES = new Set(["ready", "running"]);

export function classifyBrowserReadiness(payload) {
  if (!payload || typeof payload !== "object") {
    return {
      phase: "offline",
      ready: false,
      waking: false,
      message:
        "The workspace browser is offline. Start BrowserOS neo to reconnect.",
    };
  }
  const rawStatus =
    typeof payload.status === "string"
      ? payload.status.trim().toLowerCase()
      : "";
  const rawMessage =
    typeof payload.message === "string" ? payload.message.trim() : "";
  if (
    payload.available === true ||
    (READY_BROWSER_STATUSES.has(rawStatus) && payload.available !== false)
  ) {
    return {
      phase: "ready",
      ready: true,
      waking: false,
      message: rawMessage || "Workspace browser available",
    };
  }
  if (
    payload.waking === true ||
    WAKING_BROWSER_STATUSES.has(rawStatus) ||
    payload.reason === "dedicated_browser_waking"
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

// RFC 6455 Section 7.4.1: status codes 1004, 1005, 1006, 1015, <1000, 1016-2999,
// and >=5000 are reserved or invalid on the wire inside a Close frame.
export function isValidWireCloseCode(code) {
  if (!Number.isInteger(code)) return false;
  if (code >= 1000 && code <= 1003) return true;
  if (code >= 1007 && code <= 1014) return true;
  if (code >= 3000 && code <= 4999) return true;
  return false;
}

export function normalizeWebSocketCloseCode(code) {
  return isValidWireCloseCode(code) ? code : 1000;
}

export function sanitizeWebSocketCloseFrame(frame) {
  if (!Buffer.isBuffer(frame) || frame.length < 2) return frame;
  const opcode = frame[0] & 0x0f;
  if (opcode !== 0x08) return frame;
  const masked = (frame[1] & 0x80) !== 0;
  const len7 = frame[1] & 0x7f;
  if (len7 > 125) return frame;
  const maskOffset = 2;
  const payloadOffset = masked ? 6 : 2;
  const payloadLen = len7;
  if (frame.length < payloadOffset + payloadLen) return frame;

  // Empty close payload (len 0) is valid per RFC 6455 Section 5.5.1.
  if (payloadLen === 0) return frame;

  const maskKey = masked ? frame.subarray(maskOffset, maskOffset + 4) : null;
  const unmasked = Buffer.allocUnsafe(payloadLen);
  for (let i = 0; i < payloadLen; i++) {
    unmasked[i] = masked
      ? frame[payloadOffset + i] ^ maskKey[i & 3]
      : frame[payloadOffset + i];
  }

  // 1-byte close payload is invalid per RFC 6455; replace with clean 1000.
  let nextPayload;
  if (payloadLen === 1) {
    nextPayload = Buffer.from([0x03, 0xe8]);
  } else {
    const code = unmasked.readUInt16BE(0);
    if (isValidWireCloseCode(code)) {
      return frame;
    }
    const normalized = normalizeWebSocketCloseCode(code);
    nextPayload = Buffer.from(unmasked);
    nextPayload.writeUInt16BE(normalized, 0);
  }

  const out = Buffer.allocUnsafe(payloadOffset + nextPayload.length);
  out[0] = (frame[0] & 0xf0) | 0x88;
  out[1] = (masked ? 0x80 : 0x00) | (nextPayload.length & 0x7f);
  if (masked) {
    maskKey.copy(out, 2);
    for (let i = 0; i < nextPayload.length; i++) {
      out[payloadOffset + i] = nextPayload[i] ^ maskKey[i & 3];
    }
  } else {
    nextPayload.copy(out, payloadOffset);
  }
  return out;
}

export function createWebSocketCloseSanitizer() {
  let passthroughRemaining = 0;
  let headerBuf = Buffer.alloc(0);
  let collectingCloseTotal = null;

  return new Transform({
    transform(chunk, _encoding, callback) {
      let offset = 0;
      while (offset < chunk.length) {
        if (passthroughRemaining > 0) {
          const take = Math.min(passthroughRemaining, chunk.length - offset);
          this.push(chunk.subarray(offset, offset + take));
          offset += take;
          passthroughRemaining -= take;
          continue;
        }
        if (collectingCloseTotal !== null) {
          const need = collectingCloseTotal - headerBuf.length;
          const take = Math.min(need, chunk.length - offset);
          headerBuf = Buffer.concat([
            headerBuf,
            chunk.subarray(offset, offset + take),
          ]);
          offset += take;
          if (headerBuf.length === collectingCloseTotal) {
            this.push(sanitizeWebSocketCloseFrame(headerBuf));
            headerBuf = Buffer.alloc(0);
            collectingCloseTotal = null;
          }
          continue;
        }

        // Accumulate at least 2 bytes to inspect frame header length.
        if (headerBuf.length < 2) {
          const need = 2 - headerBuf.length;
          const take = Math.min(need, chunk.length - offset);
          headerBuf = Buffer.concat([
            headerBuf,
            chunk.subarray(offset, offset + take),
          ]);
          offset += take;
          if (headerBuf.length < 2) break;
        }

        const opcode = headerBuf[0] & 0x0f;
        const masked = (headerBuf[1] & 0x80) !== 0;
        const len7 = headerBuf[1] & 0x7f;
        const extLenBytes = len7 === 126 ? 2 : len7 === 127 ? 8 : 0;
        const headerLen = 2 + extLenBytes + (masked ? 4 : 0);

        if (headerBuf.length < headerLen) {
          const need = headerLen - headerBuf.length;
          const take = Math.min(need, chunk.length - offset);
          headerBuf = Buffer.concat([
            headerBuf,
            chunk.subarray(offset, offset + take),
          ]);
          offset += take;
          if (headerBuf.length < headerLen) break;
        }

        let payloadLen = len7;
        if (len7 === 126) {
          payloadLen = headerBuf.readUInt16BE(2);
        } else if (len7 === 127) {
          const bigLen = headerBuf.readBigUInt64BE(2);
          payloadLen =
            bigLen <= BigInt(Number.MAX_SAFE_INTEGER)
              ? Number(bigLen)
              : Number.MAX_SAFE_INTEGER;
        }

        if (opcode === 0x08 && len7 <= 125) {
          collectingCloseTotal = headerLen + payloadLen;
          if (headerBuf.length === collectingCloseTotal) {
            this.push(sanitizeWebSocketCloseFrame(headerBuf));
            headerBuf = Buffer.alloc(0);
            collectingCloseTotal = null;
          }
          continue;
        }

        this.push(headerBuf);
        headerBuf = Buffer.alloc(0);
        passthroughRemaining = payloadLen;
      }
      callback();
    },
    flush(callback) {
      if (headerBuf.length > 0) {
        if (collectingCloseTotal !== null) {
          // Truncated close frame at stream EOF: emit clean 1000 close frame.
          this.push(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
        } else {
          this.push(headerBuf);
        }
        headerBuf = Buffer.alloc(0);
        collectingCloseTotal = null;
      }
      callback();
    },
  });
}

function sanitizeDnsLabel(raw, maxLen = 63) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
}

import { resolveActorBrowserMcpUrl } from "./gateway/surface-lifecycle.mjs";
export { resolveActorBrowserMcpUrl };

export function resolveBrowserOrigin(
  actorId = null,
  {
    template = process.env.OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE || null,
    fallbackOrigin = process.env.OMOS_BROWSER_VIEWER_ORIGIN ||
      "http://127.0.0.1:6080",
  } = {},
) {
  const fallback =
    fallbackOrigin instanceof URL
      ? fallbackOrigin.origin
      : new URL(fallbackOrigin).origin;
  const cleanTemplate = typeof template === "string" ? template.trim() : "";
  const cleanActorId = typeof actorId === "string" ? actorId.trim() : "";
  if (
    !cleanTemplate ||
    !cleanActorId ||
    cleanActorId.includes("..") ||
    !ACTOR_SLUG_RE.test(cleanActorId)
  ) {
    return fallback;
  }
  const dnsLabel = sanitizeDnsLabel(cleanActorId, 63);
  if (!dnsLabel) {
    return fallback;
  }
  try {
    const candidate = new URL(cleanTemplate.replaceAll("{actorId}", dnsLabel));
    if (
      candidate.protocol !== "http:" ||
      !isAllowedInternalHost(candidate.hostname) ||
      candidate.username ||
      candidate.password ||
      candidate.pathname !== "/" ||
      candidate.search ||
      candidate.hash
    ) {
      return fallback;
    }
    return candidate.origin;
  } catch {
    return fallback;
  }
}

function isPrivateIpv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets;
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a === 127
  );
}

function isAllowedInternalHost(host) {
  if (LOOPBACK_HOSTS.has(host)) return true;
  if (isPrivateIpv4(host)) return true;
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(host)) return true;
  if (
    host === "host.docker.internal" ||
    host.endsWith(".internal") ||
    host.endsWith(".local")
  )
    return true;
  return false;
}

// Project the existing workspace desktop. This service never starts a second
// browser or accepts a destination supplied by editable interface code.
export class WorkspaceBrowser {
  constructor({
    origin = "http://127.0.0.1:6080",
    allowInternal = false,
    actorOriginTemplate = undefined,
    env = process.env,
    fetchImpl = globalThis.fetch,
    probeTimeoutMs = 1500,
    surfaces = null,
    runnerMode = undefined,
    resolveOwnerActorId = null,
  } = {}) {
    this.origin = new URL(origin);
    const hostAllowed = allowInternal
      ? isAllowedInternalHost(this.origin.hostname)
      : LOOPBACK_HOSTS.has(this.origin.hostname);
    if (
      this.origin.protocol !== "http:" ||
      !hostAllowed ||
      this.origin.username ||
      this.origin.password ||
      this.origin.pathname !== "/" ||
      this.origin.search ||
      this.origin.hash
    )
      throw Error(
        "The workspace browser viewer must be a loopback HTTP origin",
      );
    this.actorOriginTemplate = actorOriginTemplate;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.surfaces = surfaces || null;
    this.runnerMode = String(
      runnerMode ?? env?.OMOS_RUNNER_MODE ?? "local",
    )
      .trim()
      .toLowerCase();
    this.resolveOwnerActorId =
      typeof resolveOwnerActorId === "function" ? resolveOwnerActorId : null;
    this.probeTimeoutMs =
      Number.isFinite(probeTimeoutMs) && probeTimeoutMs > 0
        ? probeTimeoutMs
        : 1500;
    this.sockets = new Set();
    this.clientBundle = null;
    this._recentTargets = new Map();
    this._wakingActors = new Map();
  }

  _effectiveActorId(actorId = null, actorRole = null) {
    const cleanActorId =
      typeof actorId === "string" && actorId.trim() ? actorId.trim() : null;
    const normalizedRole =
      typeof actorRole === "string" ? actorRole.trim().toLowerCase() : null;
    // Defense-in-depth: in k8s-sandbox mode with a dedicated actor template,
    // route a legacy owner session (local-owner / null with role="owner") to
    // the active fleet owner's dedicated BrowserOS neo surface instead of
    // hitting dead loopback 127.0.0.1:6080. Non-owner employees never use this.
    if (
      normalizedRole === "owner" &&
      (cleanActorId === null || cleanActorId === "local-owner") &&
      this.runnerMode === "k8s-sandbox" &&
      this._effectiveActorOriginTemplate() &&
      this.resolveOwnerActorId
    ) {
      try {
        const resolved = this.resolveOwnerActorId();
        const trimmed = typeof resolved === "string" ? resolved.trim() : "";
        if (
          trimmed &&
          trimmed !== "local-owner" &&
          !trimmed.includes("..") &&
          ACTOR_SLUG_RE.test(trimmed)
        ) {
          return trimmed;
        }
      } catch {}
    }
    return cleanActorId;
  }

  isLocalFallbackAllowed() {
    if (this.runnerMode === "k8s-sandbox") return false;
    if (this.env?.OMOS_BROWSER_ALLOW_LOCAL_FALLBACK === "0") return false;
    return true;
  }

  _effectiveActorOriginTemplate() {
    if (this.actorOriginTemplate !== undefined) {
      return this.actorOriginTemplate;
    }
    if (
      typeof this.env?.OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE === "string" &&
      this.env.OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE.trim()
    ) {
      return this.env.OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE.trim();
    }
    if (this.runnerMode === "k8s-sandbox") {
      const ns =
        sanitizeDnsLabel(
          this.surfaces?.namespace ||
            this.env?.OMOS_SURFACE_NAMESPACE ||
            this.env?.OMOS_SYSTEM_NAMESPACE ||
            DEFAULT_SURFACE_NAMESPACE,
          63,
        ) || DEFAULT_SURFACE_NAMESPACE;
      return `http://neo-{actorId}.${ns}.svc.cluster.local:6080`;
    }
    return null;
  }

  resolveBrowserOrigin(actorId = null, { actorRole = null } = {}) {
    return resolveBrowserOrigin(this._effectiveActorId(actorId, actorRole), {
      template: this._effectiveActorOriginTemplate(),
      fallbackOrigin: this.origin,
    });
  }

  resolveActorBrowserMcpUrl(actorId = null, { actorRole = null } = {}) {
    return resolveActorBrowserMcpUrl(
      this._effectiveActorId(actorId, actorRole),
      {
        env: this.env,
        template: this._effectiveActorOriginTemplate(),
        runnerMode: this.runnerMode,
        namespace: this.surfaces?.namespace,
      },
    );
  }

  _triggerSurfaceWake(actorId) {
    if (!actorId || !this.surfaces || typeof this.surfaces.wakeSurface !== "function") {
      return false;
    }
    const now = Date.now();
    const existing = this._wakingActors.get(actorId);
    if (existing && (existing.inFlight || now - existing.startedAt < 15_000)) {
      return true;
    }
    const entry = { startedAt: now, inFlight: true };
    this._wakingActors.set(actorId, entry);
    void Promise.resolve()
      .then(() =>
        this.surfaces.wakeSurface(actorId, "browser", { autoProvision: true }),
      )
      .catch(() => {})
      .finally(() => {
        entry.inFlight = false;
      });
    return true;
  }

  async _probeOrigin(targetOrigin, timeoutMs = this.probeTimeoutMs) {
    if (typeof this.fetchImpl !== "function") return false;
    try {
      const response = await this.fetchImpl(
        new URL("vnc_lite.html", targetOrigin),
        {
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "error",
        },
      );
      await response?.body?.cancel?.();
      return Boolean(response?.ok);
    } catch {
      return false;
    }
  }

  async _provisionActorBrowser(actorId) {
    const rawUrl =
      typeof this.env?.OMOS_BROWSER_PROVISIONER_URL === "string"
        ? this.env.OMOS_BROWSER_PROVISIONER_URL.trim()
        : "";
    if (!rawUrl || !actorId || typeof this.fetchImpl !== "function") {
      return false;
    }
    const endpoint = `${rawUrl.replace(/\/+$/, "")}/provision`;
    const bearer =
      typeof this.env?.OMOS_GATEWAY_TOKEN === "string" &&
      this.env.OMOS_GATEWAY_TOKEN.trim()
        ? this.env.OMOS_GATEWAY_TOKEN.trim()
        : null;
    try {
      const response = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify({ actorId }),
        signal: AbortSignal.timeout(5000),
      });
      await response?.body?.cancel?.();
      return Boolean(response?.ok);
    } catch {
      return false;
    }
  }

  async resolveActiveBrowserTarget({
    actorId = null,
    actorRole = null,
    wake = false,
  } = {}) {
    const cleanActorId = this._effectiveActorId(actorId, actorRole);
    const defaultOrigin = this.origin.origin;
    const candidateOrigin = this.resolveBrowserOrigin(cleanActorId, {
      actorRole,
    });
    const hasDedicatedCandidate = Boolean(
      cleanActorId && candidateOrigin !== defaultOrigin,
    );
    const allowLocalFallback = this.isLocalFallbackAllowed();

    let resolved;
    if (!hasDedicatedCandidate) {
      if (cleanActorId && !allowLocalFallback) {
        if (this._triggerSurfaceWake(cleanActorId)) {
          resolved = {
            available: false,
            waking: true,
            targetOrigin: candidateOrigin,
            dedicated: false,
            fallback: false,
            isolation: "dedicated",
            reason: "dedicated_browser_waking",
            message: "Waking your dedicated private browser (~13s)...",
          };
        } else {
          resolved = {
            available: false,
            targetOrigin: candidateOrigin,
            dedicated: false,
            fallback: false,
            isolation: "dedicated",
            reason: "dedicated_browser_not_provisioned",
            message:
              "Your dedicated browser container is not started yet. Ask your admin to wake it in Fleet & Surfaces.",
          };
        }
      } else {
        const ok = await this._probeOrigin(defaultOrigin, this.probeTimeoutMs);
        resolved = ok
          ? {
              available: true,
              targetOrigin: defaultOrigin,
              dedicated: false,
              fallback: false,
              isolation: "default",
              message: "Workspace browser available",
            }
          : {
              available: false,
              targetOrigin: defaultOrigin,
              dedicated: false,
              fallback: false,
              isolation: "default",
              message:
                "The workspace browser is offline. Start BrowserOS neo to reconnect.",
            };
      }
    } else {
      let dedicatedReachable = await this._probeOrigin(
        candidateOrigin,
        this.probeTimeoutMs,
      );
      if (
        !dedicatedReachable &&
        typeof this.env?.OMOS_BROWSER_PROVISIONER_URL === "string" &&
        this.env.OMOS_BROWSER_PROVISIONER_URL.trim()
      ) {
        await this._provisionActorBrowser(cleanActorId);
        dedicatedReachable = await this._probeOrigin(
          candidateOrigin,
          this.probeTimeoutMs,
        );
      }

      if (dedicatedReachable) {
        this._wakingActors.delete(cleanActorId);
        resolved = {
          available: true,
          targetOrigin: candidateOrigin,
          dedicated: true,
          fallback: false,
          isolation: "dedicated",
          message: "Workspace browser available",
        };
      } else if (!allowLocalFallback) {
        if (this._triggerSurfaceWake(cleanActorId)) {
          resolved = {
            available: false,
            waking: true,
            targetOrigin: candidateOrigin,
            dedicated: false,
            fallback: false,
            isolation: "dedicated",
            reason: "dedicated_browser_waking",
            message: "Waking your dedicated private browser (~13s)...",
          };
        } else {
          resolved = {
            available: false,
            targetOrigin: candidateOrigin,
            dedicated: false,
            fallback: false,
            isolation: "dedicated",
            reason: "dedicated_browser_not_provisioned",
            message:
              "Your dedicated browser container is not started yet. Ask your admin to wake it in Fleet & Surfaces.",
          };
        }
      } else if (wake && this._triggerSurfaceWake(cleanActorId)) {
        resolved = {
          available: false,
          waking: true,
          targetOrigin: candidateOrigin,
          dedicated: false,
          fallback: false,
          isolation: "dedicated",
          reason: "dedicated_browser_waking",
          message: "Waking your dedicated private browser (~13s)...",
        };
      } else {
        const defaultReachable = await this._probeOrigin(
          defaultOrigin,
          this.probeTimeoutMs,
        );
        if (defaultReachable) {
          resolved = {
            available: true,
            targetOrigin: defaultOrigin,
            dedicated: false,
            fallback: true,
            isolation: "shared-local",
            message: "Connected to workspace browser (shared local mode).",
          };
        } else {
          resolved = {
            available: false,
            targetOrigin: defaultOrigin,
            dedicated: false,
            fallback: false,
            isolation: "shared-local",
            message:
              "The workspace browser is offline. Start BrowserOS neo to reconnect.",
          };
        }
      }
    }

    const cacheKey = cleanActorId || "__default__";
    if (resolved.available) {
      this._recentTargets.set(cacheKey, {
        ...resolved,
        expiresAt: Date.now() + 3000,
      });
    } else {
      this._recentTargets.delete(cacheKey);
    }
    return resolved;
  }

  async status({ actorId = null, actorRole = null, wake = false } = {}) {
    const resolved = await this.resolveActiveBrowserTarget({
      actorId,
      actorRole,
      wake,
    });
    const resolvedStatus = resolved.available
      ? "ready"
      : resolved.waking
        ? "waking"
        : resolved.reason === "dedicated_browser_not_provisioned"
          ? "sleeping"
          : "offline";
    return {
      name: "BrowserOS neo",
      available: resolved.available,
      status: resolvedStatus,
      ...(resolved.waking ? { waking: true } : {}),
      surface: "browser.desktop",
      dedicated: resolved.dedicated,
      fallback: resolved.fallback,
      isolation: resolved.isolation,
      ...(resolved.reason ? { reason: resolved.reason } : {}),
      message: resolved.message,
    };
  }

  matches(url) {
    return url.pathname.startsWith(prefix);
  }

  async serve(req, res, url, { actorId = null, actorRole = null } = {}) {
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    const file = url.pathname.slice(prefix.length);
    if (!file) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src data: blob:; frame-ancestors 'self' https://web.telegram.org; base-uri 'none'",
        "x-content-type-options": "nosniff",
      });
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>BrowserOS neo desktop</title><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#192c26}#desktop{position:absolute;inset:0}#retained,.desktop-attempt{position:absolute;inset:0;width:100%;height:100%}#retained{object-fit:contain;pointer-events:none}#waking{position:absolute;inset:0;display:grid;place-items:center;padding:24px;background:#192c26;color:#eef4f0;font:14px/1.5 system-ui;text-align:center}#waking .card{display:inline-flex;flex-direction:column;align-items:center;gap:12px;max-width:340px;padding:22px 26px;border-radius:14px;background:#223831;border:1px solid #324d44}#waking .pulse{width:12px;height:12px;border-radius:999px;background:#7fd4a8;animation:omos-wake-pulse 1.5s ease-in-out infinite}#waking .title{font-size:15px;font-weight:500;margin:0}#waking .detail{font-size:12px;color:#b9cbc2;margin:0}@keyframes omos-wake-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(.82)}}@media (prefers-reduced-motion:reduce){#waking .pulse{animation:none}}#connection{position:absolute;left:12px;bottom:12px;border-radius:8px;padding:7px 10px;background:#192c26df;color:#fafbf8;font:12px system-ui;pointer-events:none}[hidden]{display:none!important}</style></head><body><canvas id="retained" hidden></canvas><div id="desktop"></div><div id="waking" role="status" aria-live="polite" hidden><div class="card"><span class="pulse" aria-hidden="true"></span><p class="title">Waking your private browser...</p><p class="detail" id="waking-detail">Your private browser container is starting up. It will appear automatically as soon as it is ready.</p></div></div><div id="connection" role="status" hidden>Connecting to BrowserOS neo…</div><script type="module" src="./viewer.js"></script></body></html>`,
      );
      return;
    }
    if (file === "status") {
      const payload = await this.status({
        actorId,
        actorRole,
        wake: url.searchParams.get("wake") === "1",
      });
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(JSON.stringify(payload));
      return;
    }
    if (file === "viewer.js") {
      res.writeHead(200, {
        "content-type": "text/javascript",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(
        await fs.readFile(
          new URL("./browser-viewer.js", import.meta.url),
          "utf8",
        ),
      );
      return;
    }
    // Pinned viewer code is served by this host even while the desktop is
    // restarting. No arbitrary proxy URLs, cookies or CDP cross this route.
    if (file !== "rfb.js") {
      res.writeHead(404).end();
      return;
    }
    this.clientBundle ||= build({
      stdin: {
        contents:
          "import { webCodecsReady } from '@novnc/novnc/lib/util/browser.js'; import RFB from '@novnc/novnc/lib/rfb.js'; await webCodecsReady; export default RFB;",
        resolveDir: new URL("../browser-client/", import.meta.url).pathname,
      },
      bundle: true,
      format: "esm",
      platform: "browser",
      write: false,
      plugins: [
        {
          name: "novnc-browser-probe",
          setup(builder) {
            builder.onLoad(
              { filter: /[/\\]novnc[/\\]lib[/\\]util[/\\]browser\.js$/ },
              async ({ path }) => {
                const contents = await fs.readFile(path, "utf8");
                // noVNC 1.6's published CommonJS module retains top-level await.
                // Keep its exports synchronous and await the same probe from
                // our ESM entry before exposing the transport constructor.
                const probe =
                  "exports.supportsWebCodecsH264Decode = supportsWebCodecsH264Decode = await _checkWebCodecsH264DecodeSupport();";
                if (!contents.includes(probe))
                  throw Error("The pinned noVNC feature probe has changed");
                return {
                  contents: contents.replace(
                    probe,
                    "exports.webCodecsReady = _checkWebCodecsH264DecodeSupport().then(value => { exports.supportsWebCodecsH264Decode = supportsWebCodecsH264Decode = value; });",
                  ),
                  loader: "js",
                };
              },
            );
          },
        },
      ],
      legalComments: "inline",
      banner: {
        js: "/* noVNC 1.6.0 - Mozilla Public License 2.0; source: https://github.com/novnc/noVNC/tree/v1.6.0 */",
      },
    })
      .then((result) => result.outputFiles[0].text)
      .catch((error) => {
        this.clientBundle = null;
        throw error;
      });
    res.writeHead(200, {
      "content-type": "text/javascript",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
    });
    res.end(await this.clientBundle);
  }

  upgrade(req, socket, head, { actorId = null, actorRole = null } = {}) {
    socket.setKeepAlive(true, 10000);
    this.sockets.add(socket);
    socket.once("close", () => {
      this.sockets.delete(socket);
    });
    socket.on("error", () => socket.destroy());

    const cleanActorId = this._effectiveActorId(actorId, actorRole);
    const allowLocalFallback = this.isLocalFallbackAllowed();
    const cacheKey = cleanActorId || "__default__";
    const cached = this._recentTargets.get(cacheKey);
    const hasFreshCache = Boolean(
      cached &&
        cached.available &&
        cached.expiresAt > Date.now() &&
        (!cleanActorId || allowLocalFallback || cached.dedicated === true),
    );
    const candidateOrigin = this.resolveBrowserOrigin(cleanActorId, {
      actorRole,
    });
    const needsProbe =
      !hasFreshCache &&
      Boolean(
        cleanActorId &&
          (candidateOrigin !== this.origin.origin || !allowLocalFallback),
      );

    const connectUpstream = (targetOrigin) => {
      if (socket.destroyed) return;
      const upstream = http.request(new URL("websockify", targetOrigin), {
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": req.headers["sec-websocket-key"],
          "sec-websocket-version": "13",
          ...(req.headers["sec-websocket-protocol"]
            ? {
                "sec-websocket-protocol": req.headers["sec-websocket-protocol"],
              }
            : {}),
        },
      });
      socket.once("close", () => {
        upstream.destroy();
      });
      upstream.setTimeout(5000, () =>
        upstream.destroy(Error("Browser connection timed out")),
      );
      upstream.once("upgrade", (response, peer, upstreamHead) => {
        upstream.setTimeout(0);
        peer.setKeepAlive(true, 10000);
        this.sockets.add(peer);
        const upstreamSanitizer = createWebSocketCloseSanitizer();
        const downstreamSanitizer = createWebSocketCloseSanitizer();
        let peerCloseCleanup = null;
        let socketCloseCleanup = null;
        peer.once("close", () => {
          this.sockets.delete(peer);
          if (!socket.destroyed) {
            socket.end();
            peerCloseCleanup = setTimeout(() => {
              if (!socket.destroyed) socket.destroy();
            }, 500);
            peerCloseCleanup.unref?.();
          }
        });
        peer.on("error", () => {
          if (peerCloseCleanup) clearTimeout(peerCloseCleanup);
          socket.destroy();
        });
        socket.once("close", () => {
          if (peerCloseCleanup) clearTimeout(peerCloseCleanup);
          if (!peer.destroyed) {
            peer.end();
            socketCloseCleanup = setTimeout(() => {
              if (!peer.destroyed) peer.destroy();
            }, 500);
            socketCloseCleanup.unref?.();
          }
        });
        peer.once("close", () => {
          if (socketCloseCleanup) clearTimeout(socketCloseCleanup);
        });
        upstreamSanitizer.on("error", () => socket.destroy());
        downstreamSanitizer.on("error", () => peer.destroy());
        let headers = "HTTP/1.1 101 Switching Protocols\r\n";
        for (const name of [
          "upgrade",
          "connection",
          "sec-websocket-accept",
          "sec-websocket-protocol",
        ])
          if (response.headers[name])
            headers += name + ": " + response.headers[name] + "\r\n";
        socket.write(headers + "\r\n");
        upstreamSanitizer.pipe(socket);
        downstreamSanitizer.pipe(peer);
        if (upstreamHead.length) upstreamSanitizer.write(upstreamHead);
        if (head.length) downstreamSanitizer.write(head);
        peer.pipe(upstreamSanitizer);
        socket.pipe(downstreamSanitizer);
      });
      upstream.on("response", () => {
        socket.end(
          "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
        );
        upstream.destroy();
      });
      upstream.on("error", () => socket.destroy());
      upstream.end();
    };

    if (hasFreshCache) {
      connectUpstream(cached.targetOrigin);
      return;
    }
    if (!needsProbe) {
      connectUpstream(candidateOrigin);
      return;
    }
    void this.resolveActiveBrowserTarget({ actorId: cleanActorId, actorRole })
      .then((resolved) => {
        if (socket.destroyed) return;
        if (
          !resolved.available ||
          (cleanActorId && !allowLocalFallback && !resolved.dedicated)
        ) {
          socket.end(
            "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
          );
          return;
        }
        connectUpstream(resolved.targetOrigin);
      })
      .catch(() => {
        if (!socket.destroyed) socket.destroy();
      });
  }

  close() {
    for (const socket of this.sockets) socket.destroy();
  }
}
