// Trusted browser shell. Editable code executes only in an opaque child frame.
const base =
  window.__OMOS_HOST__.basePath ||
  location.pathname.match(/^(.*\/proxy\/\d+\/)/)?.[1] ||
  "/";
const clientKey = "omos-ui-client:" + base;
const clientId = sessionStorage.getItem(clientKey) || crypto.randomUUID();
sessionStorage.setItem(clientKey, clientId);
let route = location.pathname.startsWith(base)
  ? "/" + location.pathname.slice(base.length)
  : "/chat";
if (route === "/") route = "/chat";
if (new URLSearchParams(location.search).get("onboarding") === "1") {
  route += (route.includes("?") ? "&" : "?") + "onboarding=1";
}
function readOnboardingStorage() {
  const entries = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (typeof k === "string" && k.startsWith("omos.onboarding")) {
        const v = localStorage.getItem(k);
        if (v !== null) entries[k] = v;
      }
    }
  } catch {
    // Ignore storage read failures in restricted environments.
  }
  return entries;
}
let current = null,
  staging = null,
  generation = 0,
  activeHash = "",
  loading = false,
  loadingHash = "",
  state = {
    draft: "",
    model: localStorage.getItem("omos.selectedModel") || undefined,
    theme: localStorage.getItem("omniseed-theme") || null,
    showToolTraces: localStorage.getItem("omos.showToolTraces"),
    onboarding: readOnboardingStorage(),
    session: sessionStorage.getItem(clientKey + ":session") || undefined,
  };
const status = document.getElementById("host-status"),
  frames = document.getElementById("frames");
let activeNoticePreview = false;
function notice(message, preview = false) {
  activeNoticePreview = Boolean(message && preview);
  document.getElementById("recovery").hidden = !message || preview;
  status.replaceChildren();
  status.style.display = message ? "block" : "none";
  status.append(document.createTextNode(message));
  if (preview) {
    const button = document.createElement("button");
    button.textContent = "Return to saved version";
    button.onclick = () => recovery("saved");
    status.append(button);
  }
}
let renewingConnection = null;
async function renewConnection() {
  if (renewingConnection) return renewingConnection;
  renewingConnection = (async () => {
    const response = await fetch(base, {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) throw Error("Waiting for workspace host");
    const html = await response.text();
    const match = html.match(/window\.__OMOS_HOST__=(\{.*?\});/);
    if (!match) throw Error("Invalid workspace host handshake");
    window.__OMOS_HOST__.csrf = JSON.parse(match[1]).csrf;
    if (state.session) {
      const restored = await fetch(base + "api/host/state", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "x-omos-client": clientId,
          "x-omos-csrf": window.__OMOS_HOST__.csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          session: state.session,
          preview: !!current?.data.preview,
        }),
      });
      if (!restored.ok)
        throw Error("Waiting to restore the selected conversation");
    }
  })().finally(() => {
    renewingConnection = null;
  });
  return renewingConnection;
}
async function api(path, options = {}, retry = true) {
  const headers = { ...options.headers, "x-omos-client": clientId };
  if (options.method && options.method !== "GET") {
    headers["content-type"] = "application/json";
    headers["x-omos-csrf"] = window.__OMOS_HOST__.csrf;
  }
  const response = await fetch(base + "api/" + path, {
    ...options,
    headers,
    credentials: "same-origin",
  });
  // Retry only a rejected authentication check, before any request effects.
  if (response.status === 403 && retry) {
    await renewConnection();
    return api(path, options, false);
  }
  return response;
}
async function recovery(action) {
  const response = await api("host/recovery", {
    method: "POST",
    body: JSON.stringify({ action }),
  });
  if (!response.ok) notice((await response.json()).error);
  else {
    activeHash = "";
    await load();
  }
  document.getElementById("recovery-panel").style.display = "none";
}
const bundleAssetCache = new Map();
const brandLogoDataCache = new Map();
function buildBrandCssText(cssVars) {
  const vars = cssVars && typeof cssVars === "object" ? cssVars : {};
  const pairs = [
    ["--brand-accent", vars["--brand-accent"] || "#1e4d3a"],
    ["--brand-accent-hover", vars["--brand-accent-hover"] || "#194131"],
    ["--brand-accent-soft", vars["--brand-accent-soft"] || "rgba(30, 77, 58, 0.10)"],
    ["--brand-accent-fg", vars["--brand-accent-fg"] || "#ffffff"],
    ["--brand-surface", vars["--brand-surface"] || "#f8f7f4"],
  ];
  return (
    ":root{" +
    pairs
      .map(([k, v]) => k + ":" + String(v).replace(/[;<>{}]/g, ""))
      .join(";") +
    ";}"
  );
}
async function resolveBrandLogoDataUrl(logoUrl) {
  if (typeof logoUrl !== "string" || !logoUrl.startsWith("/api/branding/logo")) {
    return null;
  }
  if (brandLogoDataCache.has(logoUrl)) {
    return brandLogoDataCache.get(logoUrl);
  }
  try {
    const res = await fetch(base + logoUrl.replace(/^\/+/, ""), {
      credentials: "same-origin",
      cache: "default",
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () =>
        resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
    if (dataUrl) {
      brandLogoDataCache.set(logoUrl, dataUrl);
      while (brandLogoDataCache.size > 6) {
        brandLogoDataCache.delete(brandLogoDataCache.keys().next().value);
      }
    }
    return dataUrl;
  } catch {
    return null;
  }
}
async function applyHostBranding(branding, cssVars, { notifyFrames = true } = {}) {
  if (!branding || typeof branding !== "object") return;
  const resolvedCssVars =
    cssVars && typeof cssVars === "object"
      ? cssVars
      : window.__OMOS_HOST__.cssVars || {};
  window.__OMOS_HOST__.branding = branding;
  window.__OMOS_HOST__.cssVars = resolvedCssVars;
  let styleEl = document.getElementById("omos-brand-vars");
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = "omos-brand-vars";
    document.head.append(styleEl);
  }
  styleEl.textContent = buildBrandCssText(resolvedCssVars);
  if (typeof branding.companyName === "string" && branding.companyName.trim()) {
    document.title =
      branding.companyName.trim() !== "OmniSeed"
        ? branding.companyName.trim()
        : "omniseedos";
  }
  const rawFaviconHref = branding.faviconUrl || branding.logoUrl || "";
  const faviconHref =
    typeof rawFaviconHref === "string" &&
    rawFaviconHref.startsWith("/api/branding/logo")
      ? base + rawFaviconHref.replace(/^\/+/, "")
      : rawFaviconHref;
  let faviconEl = document.getElementById("omos-brand-favicon");
  if (faviconHref) {
    if (!faviconEl) {
      faviconEl = document.createElement("link");
      faviconEl.id = "omos-brand-favicon";
      faviconEl.rel = "icon";
      document.head.append(faviconEl);
    }
    faviconEl.href = faviconHref;
  } else if (faviconEl) {
    faviconEl.remove();
  }
  const logoDataUrl = await resolveBrandLogoDataUrl(branding.logoUrl);
  if (notifyFrames) {
    for (const target of [current, staging]) {
      if (target?.frame?.isConnected) {
        target.frame.contentWindow?.postMessage(
          {
            channel: target.channel,
            type: "company-event",
            data: {
              type: "branding.updated",
              branding,
              cssVars: resolvedCssVars,
              hostOrigin: location.origin,
              basePath: base,
              logoDataUrl: logoDataUrl || null,
            },
          },
          "*",
        );
      }
    }
  }
}
async function fetchBundleAsset(assetUrl) {
  const normalizedPath = assetUrl.startsWith("/api/")
    ? assetUrl.slice("/api/".length)
    : assetUrl.replace(/^\/+/, "");
  if (bundleAssetCache.has(normalizedPath)) {
    return bundleAssetCache.get(normalizedPath);
  }
  const pending = api(normalizedPath)
    .then(async (res) => {
      if (!res.ok) {
        bundleAssetCache.delete(normalizedPath);
        throw Error("Could not load workspace bundle");
      }
      return res.text();
    })
    .catch((err) => {
      bundleAssetCache.delete(normalizedPath);
      throw err;
    });
  bundleAssetCache.set(normalizedPath, pending);
  while (bundleAssetCache.size > 6) {
    bundleAssetCache.delete(bundleAssetCache.keys().next().value);
  }
  return pending;
}
async function load() {
  if (renewingConnection) await renewingConnection.catch(() => {});
  if (window.__OMOS_HOST__.recoveryOnly) return;
  if (!current && !staging) {
    status.textContent = "Loading your workspace...";
    status.style.display = "block";
  }
  const my = ++generation;
  loading = true;
  try {
    const response = await api("host/projection?split=1");
    const data = await response.json();
    if (!response.ok) throw Error(data.error);
    if (my !== generation) return;
    loadingHash = data.sourceHash || data.bundleHash || "";
    if (loadingHash === activeHash) {
      notice(
        data.preview ? "Previewing your interface changes" : "",
        data.preview,
      );
      return;
    }
    const [scriptText, cssText, logoDataUrl] = await Promise.all([
      typeof data.script === "string"
        ? Promise.resolve(data.script)
        : data.scriptUrl
          ? fetchBundleAsset(data.scriptUrl)
          : Promise.resolve(""),
      typeof data.css === "string"
        ? Promise.resolve(data.css)
        : data.cssUrl
          ? fetchBundleAsset(data.cssUrl)
          : Promise.resolve(""),
      resolveBrandLogoDataUrl(data.bootstrap?.branding?.logoUrl),
    ]);
    if (my !== generation) return;
    if (data.bootstrap?.branding) {
      void applyHostBranding(data.bootstrap.branding, data.bootstrap.cssVars, {
        notifyFrames: false,
      });
    }
    const channel = crypto.randomUUID(),
      nonce = window.__OMOS_HOST__.nonce;
    const frame = document.createElement("iframe");
    frame.title =
      (data.bootstrap?.branding?.companyName || "OmniSeed") + " workspace";
    frame.setAttribute("sandbox", "allow-scripts allow-forms allow-downloads");
    frame.style.cssText =
      "position:absolute;inset:0;opacity:0;pointer-events:none";
    const initialBootstrap = {
      ...data.bootstrap,
      hostOrigin: location.origin,
      basePath: base,
      ...(logoDataUrl ? { brandingLogoDataUrl: logoDataUrl } : {}),
    };
    const initial = {
      channel,
      route,
      state,
      projection: data.projection,
      bootstrap: initialBootstrap,
    };
    const brandVarsCss = buildBrandCssText(
      data.bootstrap?.cssVars || window.__OMOS_HOST__.cssVars,
    );
    const boot = `window.__OMOS_INITIAL__=${JSON.stringify(initial).replaceAll("<", "\\u003c")};const channel=window.__OMOS_INITIAL__.channel;const values=new Map([['omniseed-theme',window.__OMOS_INITIAL__.state.theme],['omos.showToolTraces',window.__OMOS_INITIAL__.state.showToolTraces],['omos.selectedModel',window.__OMOS_INITIAL__.state.model??null]]);if(window.__OMOS_INITIAL__.state.onboarding&&typeof window.__OMOS_INITIAL__.state.onboarding==='object'){for(const[k,v]of Object.entries(window.__OMOS_INITIAL__.state.onboarding)){if(typeof k==='string'&&k.startsWith('omos.onboarding')&&v!=null)values.set(k,String(v))}}Object.defineProperty(window,'localStorage',{value:{getItem:key=>values.get(key)??null,setItem:(key,value)=>{if(key==='omniseed-theme'){values.set(key,String(value));parent.postMessage({channel,type:'state',data:{theme:String(value)}},'*')}else if(key==='omos.showToolTraces'){values.set(key,String(value));parent.postMessage({channel,type:'state',data:{showToolTraces:String(value)}},'*')}else if(key==='omos.selectedModel'){const next=String(value);values.set(key,next);window.__OMOS_INITIAL__.state.model=next;parent.postMessage({channel,type:'state',data:{model:next}},'*')}else if(typeof key==='string'&&key.startsWith('omos.onboarding')){const next=String(value);values.set(key,next);if(window.__OMOS_INITIAL__.state.onboarding&&typeof window.__OMOS_INITIAL__.state.onboarding==='object'){window.__OMOS_INITIAL__.state.onboarding[key]=next}parent.postMessage({channel,type:'state',data:{onboardingKey:key,onboardingValue:next}},'*')}},removeItem:key=>{values.delete(key);if(key==='omos.showToolTraces')parent.postMessage({channel,type:'state',data:{showToolTraces:null}},'*');else if(key==='omos.selectedModel'){window.__OMOS_INITIAL__.state.model=undefined;parent.postMessage({channel,type:'state',data:{model:null}},'*')}else if(typeof key==='string'&&key.startsWith('omos.onboarding')){if(window.__OMOS_INITIAL__.state.onboarding&&typeof window.__OMOS_INITIAL__.state.onboarding==='object'){delete window.__OMOS_INITIAL__.state.onboarding[key]}parent.postMessage({channel,type:'state',data:{onboardingKey:key,onboardingValue:null}},'*')}}}});const isBenignError=m=>/ResizeObserver loop|AbortError|The user aborted a request|signal is aborted/i.test(String(m||''));addEventListener('error',event=>{if(!isBenignError(event.message))parent.postMessage({channel,type:'render_error',data:{message:event.message}},'*')});addEventListener('unhandledrejection',event=>{const msg=String(event.reason?.message||event.reason||'');if(event.reason?.name!=='AbortError'&&!isBenignError(msg))parent.postMessage({channel,type:'render_error',data:{message:msg}},'*')});`;
    const originImgSrc =
      location.origin && location.origin !== "null" ? " " + location.origin : "";
    const csp = `default-src 'none'; script-src 'nonce-${nonce}' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; font-src data:; img-src data: blob: https:${originImgSrc}; connect-src data: blob:; frame-src blob:; worker-src 'none'; base-uri 'none'; form-action 'none'`;
    frame.srcdoc =
      '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="' +
      csp +
      '"><style id="omos-brand-vars">' +
      brandVarsCss +
      "</style><style>" +
      cssText.replace(/<\/style/gi, "<\\/style") +
      '</style></head><body><div id="root"></div><script nonce="' +
      nonce +
      '">' +
      boot +
      scriptText.replace(/<\/script/gi, "<\\/script") +
      "<" +
      "/script></body></html>";
    staging?.frame.remove();
    staging = {
      frame,
      channel,
      data,
      my,
      timer: setTimeout(() => {
        if (staging?.frame === frame) {
          frame.remove();
          staging = null;
          notice(
            "This interface preview did not start. Your previous interface is still open.",
          );
        }
      }, 30000),
    };
    frames.append(frame);
  } catch (error) {
    notice(error.message);
    document.getElementById("host-diagnostics").textContent = error.message;
  } finally {
    if (my === generation) loading = false;
  }
}
let uiActivity = { type: "ui.activity", targets: [] };
const connections = new Map();
let browserSurface = null;
function notifyBrowserViewer(type) {
  if (!browserSurface?.available || !browserSurface.frame?.contentWindow) return;
  try {
    const targetOrigin =
      typeof location !== "undefined" && location?.origin
        ? location.origin
        : "*";
    browserSurface.frame.contentWindow.postMessage({ type }, targetOrigin);
  } catch {}
}
function closeBrowserSurface() {
  // Keep the iframe mounted when changing routes or opening overlays, while pausing
  // the active RFB/WebCodecs stream cleanly so hidden frames never leak VideoFrames.
  if (browserSurface) {
    if (!browserSurface.paused) {
      browserSurface.paused = true;
      notifyBrowserViewer("omos.browser.pause");
    }
    browserSurface.frame.style.display = "none";
    browserSurface.frame.style.pointerEvents = "none";
  }
  if (current) current.frame.style.clipPath = "";
}
function validRect(rect) {
  return (
    rect &&
    [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
    rect.width > 0 &&
    rect.height > 0 &&
    rect.width <= innerWidth * 2 &&
    rect.height <= innerHeight * 2
  );
}
function rectanglePath(rect, reverse = false) {
  const { x, y, width: w, height: h } = rect;
  const r = Number.isFinite(rect.radius)
    ? Math.max(0, Math.min(rect.radius, w / 2, h / 2))
    : 0;
  if (r)
    return reverse
      ? `M${x + r},${y}A${r},${r} 0 0 0 ${x},${y + r}V${y + h - r}A${r},${r} 0 0 0 ${x + r},${y + h}H${x + w - r}A${r},${r} 0 0 0 ${x + w},${y + h - r}V${y + r}A${r},${r} 0 0 0 ${x + w - r},${y}Z`
      : `M${x + r},${y}H${x + w - r}A${r},${r} 0 0 1 ${x + w},${y + r}V${y + h - r}A${r},${r} 0 0 1 ${x + w - r},${y + h}H${x + r}A${r},${r} 0 0 1 ${x},${y + h - r}V${y + r}A${r},${r} 0 0 1 ${x + r},${y}Z`;
  return reverse
    ? `M${x},${y}v${h}h${w}v${-h}Z`
    : `M${x},${y}h${w}v${h}h${-w}Z`;
}
function updateBrowserLayers() {
  if (!browserSurface || !current?.browserRect) return;
  const rect = current.browserRect;
  const { frame } = browserSurface;
  // The workspace stays above the desktop with a window cut through it.
  // Overlay outlines fill that window back in, so chat and the orb retain
  // ordinary rendering, focus and mouse events without hiding the desktop.
  const outer = rectanglePath({
    x: 0,
    y: 0,
    width: innerWidth,
    height: innerHeight,
  });
  const hole = rectanglePath({ ...rect, radius: 12 }, true);
  const overlays = (current.browserOverlays || [])
    .filter(validRect)
    .slice(0, 32)
    .map((r) => rectanglePath(r))
    .join("");
  current.frame.style.zIndex = "2";
  current.frame.style.clipPath = `path(nonzero, "${outer}${hole}${overlays}")`;
  frame.style.cssText = `position:fixed;z-index:1;left:${rect.x}px;top:${rect.y}px;width:${rect.width}px;height:${rect.height}px;border:0;border-radius:12px;display:block;pointer-events:auto`;
}
function projectBrowser(owner, data) {
  if (data?.visible === false) {
    owner.browserRect = null;
    owner.browserHidden = true;
    if (owner === current) closeBrowserSurface();
    return;
  }
  if (!validRect(data?.rect) || data.rect.width < 100 || data.rect.height < 100)
    return;
  owner.browserHidden = false;
  owner.browserRect = data.rect;
  if (Array.isArray(data.overlays)) owner.browserOverlays = data.overlays;
  if (owner !== current) return;
  if (!browserSurface) {
    const frame = document.createElement("iframe");
    const available = window.__OMOS_HOST__.browserAvailable !== false;
    frame.title = available
      ? "BrowserOS neo desktop"
      : "Company browser availability";
    if (available) {
      // Trusted same-origin gateway desktop viewer protected by its own strict CSP
      // (default-src 'none'; script-src 'self'). Avoid redundant sandbox attributes
      // that trigger browser same-origin sandbox-escape warnings.
      frame.src = base + "api/browser/desktop/";
    } else {
      // Static availability notice needs neither scripts nor same-origin access.
      frame.setAttribute("sandbox", "");
      frame.srcdoc =
        '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#fafbf8;color:#252c28;font:14px system-ui}body{display:grid;place-items:center}section{max-width:420px;text-align:center;padding:32px}h2{font-size:20px;font-weight:500}p{color:#7d857f;line-height:1.6}</style></head><body><section role="status"><h2>Browser is not configured</h2><p>An administrator can connect a browser for this company workspace.</p></section></body></html>';
    }
    document.body.append(frame);
    browserSurface = { frame, owner, available, paused: false };
  } else if (browserSurface.paused) {
    browserSurface.paused = false;
    notifyBrowserViewer("omos.browser.resume");
  }
  browserSurface.owner = owner;
  updateBrowserLayers();
  if (browserSurface.status)
    owner.frame.contentWindow.postMessage(
      {
        channel: owner.channel,
        type: "company-event",
        data: browserSurface.status,
      },
      "*",
    );
}
addEventListener("resize", updateBrowserLayers);
addEventListener("pagehide", () => notifyBrowserViewer("omos.browser.dispose"));
addEventListener("beforeunload", () =>
  notifyBrowserViewer("omos.browser.dispose"),
);
async function requestBridge(owner, data) {
  const controller = new AbortController();
  connections.set(owner.channel + ":" + data.id, controller);
  const reply = (type, body) => {
    if (owner.frame.isConnected)
      owner.frame.contentWindow.postMessage(
        { channel: owner.channel, type, data: body },
        "*",
      );
  };
  try {
    const response = await api("bridge", {
      method: "POST",
      body: JSON.stringify(data),
      signal: controller.signal,
    });
    reply("response", {
      id: data.id,
      status: response.status,
      headers: {
        "content-type":
          response.headers.get("content-type") || "application/json",
      },
    });
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      reply("chunk", { id: data.id, text: value });
    }
    reply("end", { id: data.id });
  } catch (error) {
    if (error.name !== "AbortError") {
      reply("response", {
        id: data.id,
        status: 503,
        headers: { "content-type": "application/json" },
      });
      reply("chunk", {
        id: data.id,
        text: JSON.stringify({ error: error.message }),
      });
      reply("end", { id: data.id });
    }
  } finally {
    connections.delete(owner.channel + ":" + data.id);
  }
}
let browserReconnectAckTimer = null,
  browserReconnectDeadlineTimer = null,
  browserWakePollTimer = null,
  browserReconnectGeneration = 0,
  pendingBrowserReconnect = null;
const BROWSER_WAKING_STATES = new Set([
  "waking",
  "starting",
  "provisioning",
  "sleeping",
]);
function classifyNativeBrowserReadiness(body) {
  if (!body || typeof body !== "object") {
    return { phase: "offline", ready: false, waking: false };
  }
  const rawStatus =
    typeof body.status === "string" ? body.status.trim().toLowerCase() : "";
  if (
    body.available === true ||
    ((rawStatus === "ready" || rawStatus === "running") &&
      body.available !== false)
  ) {
    return { phase: "ready", ready: true, waking: false };
  }
  if (
    body.waking === true ||
    BROWSER_WAKING_STATES.has(rawStatus) ||
    body.reason === "dedicated_browser_waking"
  ) {
    return {
      phase: "waking",
      ready: false,
      waking: true,
      message: body.message || "Waking your private browser...",
    };
  }
  return {
    phase: "offline",
    ready: false,
    waking: false,
    message:
      body.message ||
      "The workspace browser is offline. Start BrowserOS neo to reconnect.",
  };
}
function emitBrowserStatus(owner, payload) {
  if (!owner?.frame?.isConnected) return;
  const normalized = {
    type: "browser.status",
    status: payload.status,
    message: String(payload.message || "").slice(0, 256),
    ...(payload.lastFrameAt ? { lastFrameAt: payload.lastFrameAt } : {}),
    ...(payload.framebuffer ? { framebuffer: payload.framebuffer } : {}),
  };
  if (browserSurface) browserSurface.status = normalized;
  owner.frame.contentWindow?.postMessage(
    {
      channel: owner.channel,
      type: "company-event",
      data: normalized,
    },
    "*",
  );
}
function clearBrowserReconnectTimers() {
  clearTimeout(browserReconnectAckTimer);
  clearTimeout(browserReconnectDeadlineTimer);
  clearTimeout(browserWakePollTimer);
  browserReconnectAckTimer = null;
  browserReconnectDeadlineTimer = null;
  browserWakePollTimer = null;
  pendingBrowserReconnect = null;
}
function reloadBrowserSurface(owner) {
  if (browserSurface?.frame) {
    notifyBrowserViewer("omos.browser.dispose");
    try {
      browserSurface.frame.remove();
    } catch {}
  }
  const frame = document.createElement("iframe");
  frame.title = "BrowserOS neo desktop";
  // Trusted same-origin gateway desktop viewer protected by its own strict CSP.
  frame.src = base + "api/browser/desktop/?reconnect=" + Date.now();
  document.body.append(frame);
  browserSurface = {
    frame,
    owner,
    available: true,
    paused: false,
    status: {
      type: "browser.status",
      status: "connecting",
      message: "Reconnecting to BrowserOS neo…",
    },
  };
  updateBrowserLayers();
}
async function fetchNativeBrowserStatus({ wake = false } = {}) {
  const response = await api("bridge", {
    method: "POST",
    body: JSON.stringify({
      url: wake ? "/api/native/browser?wake=1" : "/api/native/browser",
      method: "GET",
      body: null,
    }),
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { ok: response.ok, status: response.status, body };
}
async function reconnectBrowser(owner, { fromWakePoll = false } = {}) {
  if (owner !== current) return;
  const my = fromWakePoll
    ? browserReconnectGeneration
    : ++browserReconnectGeneration;
  clearBrowserReconnectTimers();
  if (window.__OMOS_HOST__.browserAvailable === false) {
    const message =
      "A browser has not been configured for this company workspace.";
    notice(message);
    emitBrowserStatus(owner, { status: "offline", message });
    return;
  }
  if (!fromWakePoll) {
    emitBrowserStatus(owner, {
      status: "connecting",
      message: "Checking workspace browser…",
    });
  }
  try {
    const result = await fetchNativeBrowserStatus({ wake: !fromWakePoll });
    if (my !== browserReconnectGeneration || owner !== current) return;
    const readiness = classifyNativeBrowserReadiness(result.body);
    if (result.ok && readiness.waking) {
      emitBrowserStatus(owner, {
        status: "waking",
        message: readiness.message || "Waking your private browser...",
      });
      browserWakePollTimer = setTimeout(() => {
        browserWakePollTimer = null;
        if (my !== browserReconnectGeneration || owner !== current) return;
        void reconnectBrowser(owner, { fromWakePoll: true });
      }, 1800);
      return;
    }
    if (!result.ok || !readiness.ready) {
      emitBrowserStatus(owner, {
        status: "offline",
        message:
          result.body?.message ||
          "The workspace browser is offline. Start BrowserOS neo to reconnect.",
      });
      return;
    }
  } catch (error) {
    if (my !== browserReconnectGeneration || owner !== current) return;
    emitBrowserStatus(owner, {
      status: "error",
      message:
        error?.message ||
        "Could not reach the workspace browser service. Try again.",
    });
    return;
  }

  emitBrowserStatus(owner, {
    status: "connecting",
    message: "Reconnecting to BrowserOS neo…",
  });

  const needsFreshFrame =
    !browserSurface ||
    browserSurface.available === false ||
    !browserSurface.frame?.isConnected ||
    !browserSurface.frame.contentWindow;

  if (needsFreshFrame) {
    reloadBrowserSurface(owner);
  } else {
    const requestId = crypto.randomUUID();
    pendingBrowserReconnect = { requestId, my, owner };
    try {
      browserSurface.frame.contentWindow.postMessage(
        { type: "omos.browser.reconnect", requestId },
        location.origin,
      );
      browserReconnectAckTimer = setTimeout(() => {
        if (
          my !== browserReconnectGeneration ||
          owner !== current ||
          pendingBrowserReconnect?.requestId !== requestId
        )
          return;
        pendingBrowserReconnect = null;
        reloadBrowserSurface(owner);
      }, 1500);
    } catch {
      pendingBrowserReconnect = null;
      reloadBrowserSurface(owner);
    }
  }

  browserReconnectDeadlineTimer = setTimeout(async () => {
    if (my !== browserReconnectGeneration || owner !== current) return;
    if (browserSurface?.status?.status === "connected") return;
    let offlineMessage =
      "Could not restore the browser desktop connection. Check that BrowserOS neo is running and click Reconnect again.";
    let finalStatus = "error";
    try {
      const check = await fetchNativeBrowserStatus();
      if (my !== browserReconnectGeneration || owner !== current) return;
      const readiness = classifyNativeBrowserReadiness(check.body);
      if (check.ok && readiness.waking) {
        emitBrowserStatus(owner, {
          status: "waking",
          message: readiness.message || "Waking your private browser...",
        });
        browserWakePollTimer = setTimeout(() => {
          browserWakePollTimer = null;
          if (my !== browserReconnectGeneration || owner !== current) return;
          void reconnectBrowser(owner, { fromWakePoll: true });
        }, 1800);
        return;
      }
      if (!check.ok || !readiness.ready) {
        finalStatus = "offline";
        offlineMessage =
          check.body?.message ||
          "The workspace browser is offline. Start BrowserOS neo to reconnect.";
      }
    } catch {}
    emitBrowserStatus(owner, { status: finalStatus, message: offlineMessage });
  }, 12000);
}
addEventListener("message", (event) => {
  if (
    browserSurface &&
    event.source === browserSurface.frame.contentWindow &&
    ["omos.browser.status", "omos.browser.reauthorize"].includes(
      event.data?.type,
    )
  ) {
    if (event.data.type === "omos.browser.reauthorize") {
      void renewConnection().catch(() => {});
      return;
    }
    const { status, message, framebuffer, requestId } = event.data;
    if (
      pendingBrowserReconnect &&
      (!requestId || pendingBrowserReconnect.requestId === requestId)
    ) {
      clearTimeout(browserReconnectAckTimer);
      browserReconnectAckTimer = null;
      pendingBrowserReconnect = null;
    }
    if (["connected", "offline", "error", "waking"].includes(status)) {
      clearTimeout(browserReconnectDeadlineTimer);
      browserReconnectDeadlineTimer = null;
    }
    const dimensions =
      framebuffer &&
      [framebuffer.width, framebuffer.height].every(
        (value) => Number.isSafeInteger(value) && value > 0 && value <= 65535,
      )
        ? { width: framebuffer.width, height: framebuffer.height }
        : undefined;
    if (
      (status === "waking" ||
        ["connected", "connecting", "recovering", "offline", "error"].includes(
          status,
        )) &&
      typeof message === "string"
    )
      emitBrowserStatus(browserSurface.owner, {
        status,
        message,
        lastFrameAt: event.data.lastFrameAt,
        framebuffer: dimensions,
      });
    else
      browserSurface.status = {
        type: "browser.status",
        status,
        message,
        lastFrameAt: event.data.lastFrameAt,
        framebuffer: dimensions,
      };
    return;
  }
  const owner = [current, staging].find(
    (item) =>
      item &&
      event.source === item.frame.contentWindow &&
      event.data?.channel === item.channel,
  );
  if (!owner) return;
  const { type, data } = event.data;
  if (type === "interface.recovery" && owner === current) {
    document.getElementById("recovery-panel").style.display = "block";
    document.getElementById("saved-interface").focus();
    return;
  }
  if (type === "branding.updated" && owner === current) {
    if (data?.branding) {
      void applyHostBranding(data.branding, data.cssVars, {
        notifyFrames: true,
      });
    }
    return;
  }
  if (type === "browser.overlays") {
    owner.browserOverlays = Array.isArray(data?.rects)
      ? data.rects.filter(validRect).slice(0, 32)
      : [];
    if (owner === current) updateBrowserLayers();
    return;
  }
  if (type === "browser.reconnect" && owner === current) {
    void reconnectBrowser(owner);
    return;
  }
  if (type === "browser.surface") {
    projectBrowser(owner, data);
    return;
  }
  if (type === "request") {
    if (
      typeof data?.id === "string" &&
      data.id.length < 64 &&
      typeof data.url === "string" &&
      /^\/api\//.test(data.url)
    )
      void requestBridge(owner, data);
    return;
  }
  if (type === "abort") {
    connections.get(owner.channel + ":" + data.id)?.abort();
    return;
  }
  if (type === "ready" && owner === staging) {
    clearTimeout(owner.timer);
    const previous = current;
    current = owner;
    staging = null;
    activeHash = owner.data.sourceHash || owner.data.bundleHash;
    if (owner.data.bootstrap?.activeSession) {
      state.session = owner.data.bootstrap.activeSession;
      sessionStorage.setItem(clientKey + ":session", state.session);
    }
    void api("host/state", {
      method: "POST",
      body: JSON.stringify({ installedSource: owner.data.sourceHash }),
    });
    owner.frame.style.cssText = "position:absolute;inset:0;z-index:2";
    if (browserSurface) {
      browserSurface.owner = owner;
      if (owner.browserHidden) closeBrowserSurface();
      else if (owner.browserRect)
        projectBrowser(owner, { rect: owner.browserRect });
      else if (
        route === "/browser" &&
        previous?.browserRect &&
        !previous.browserHidden
      ) {
        owner.browserRect = previous.browserRect;
        owner.browserOverlays = previous.browserOverlays;
        updateBrowserLayers();
      } else closeBrowserSurface();
    }
    previous?.frame.remove();
    uiActivity = { type: "ui.activity", targets: [] };
    owner.frame.contentWindow.postMessage(
      { channel: owner.channel, type: "company-event", data: uiActivity },
      "*",
    );
    for (const [key, controller] of connections)
      if (previous && key.startsWith(previous.channel + ":"))
        controller.abort();
    notice(
      owner.data.preview ? "Previewing your interface changes" : "",
      owner.data.preview,
    );
    return;
  }
  if (type === "render_error") {
    if (owner === staging) {
      clearTimeout(owner.timer);
      owner.frame.remove();
      staging = null;
    } else if (owner === current) {
      notice(
        "This interface encountered a problem. Use recovery to return to the saved version.",
      );
    }
    notice(data?.message || "This interface could not render.");
    return;
  }
  if (
    type === "navigate" &&
    owner === current &&
    typeof data?.path === "string" &&
    /^\/(?!\/)[a-zA-Z0-9_/?=&%.-]*$/.test(data.path)
  ) {
    if (route !== data.path) closeBrowserSurface();
    route = data.path;
    history.replaceState(null, "", base + route.slice(1));
    const id = route.match(/^\/chat\/([a-zA-Z0-9_.-]+)$/)?.[1];
    if (id)
      void api("host/state", {
        method: "POST",
        body: JSON.stringify({ session: id }),
      });
    return;
  }
  if (type === "state" && owner === current) {
    if (typeof data?.draft === "string" && data.draft.length <= 65536)
      state.draft = data.draft;
    if (typeof data?.chatOpen === "boolean") {
      state.chatOpen = data.chatOpen;
      updateBrowserLayers();
    }
    if (typeof data?.model === "string" && data.model.length <= 256) {
      state.model = data.model;
      localStorage.setItem("omos.selectedModel", data.model);
    } else if (data?.model === null) {
      state.model = undefined;
      localStorage.removeItem("omos.selectedModel");
    }
    if (["light", "dark"].includes(data?.theme)) {
      state.theme = data.theme;
      localStorage.setItem("omniseed-theme", data.theme);
    }
    if (data?.showToolTraces === "true" || data?.showToolTraces === "false") {
      state.showToolTraces = data.showToolTraces;
      localStorage.setItem("omos.showToolTraces", data.showToolTraces);
    } else if (data?.showToolTraces === null) {
      state.showToolTraces = null;
      localStorage.removeItem("omos.showToolTraces");
    }
    if (
      typeof data?.onboardingKey === "string" &&
      data.onboardingKey.startsWith("omos.onboarding") &&
      data.onboardingKey.length <= 160
    ) {
      if (!state.onboarding || typeof state.onboarding !== "object") {
        state.onboarding = {};
      }
      if (
        typeof data?.onboardingValue === "string" &&
        data.onboardingValue.length <= 4096
      ) {
        state.onboarding[data.onboardingKey] = data.onboardingValue;
        localStorage.setItem(data.onboardingKey, data.onboardingValue);
      } else if (data?.onboardingValue === null) {
        delete state.onboarding[data.onboardingKey];
        localStorage.removeItem(data.onboardingKey);
      }
    }
  }
  if (type === "events.reconnect" && owner === current) {
    ensureEventsConnected(
      data?.reason === "visibilitychange" ? "visibilitychange" : "online",
      { forceOffline: Boolean(data?.sawOffline) },
    );
  }
});
addEventListener("popstate", () => {
  closeBrowserSurface();
  route = "/" + location.pathname.slice(base.length);
  current?.frame.contentWindow.postMessage(
    { channel: current.channel, type: "route", data: { path: route } },
    "*",
  );
});
document.getElementById("recovery").onclick = () => {
  const panel = document.getElementById("recovery-panel");
  panel.style.display = panel.style.display === "block" ? "none" : "block";
};
document.getElementById("close-recovery")?.addEventListener("click", () => {
  document.getElementById("recovery-panel").style.display = "none";
  current?.frame.focus();
});
document.getElementById("saved-interface").onclick = () => recovery("saved");
document.getElementById("retry-interface").onclick = () => recovery("retry");
// Re-open even after an HTTP 403 has made the browser's EventSource terminal.
// Cookie renewal restores this same client/session; no prompt is resubmitted.
const eventHandlers = new Map();
let eventSource;
const events = {
  addEventListener(type, handler) {
    const handlers = eventHandlers.get(type) || [];
    handlers.push(handler);
    eventHandlers.set(type, handlers);
    eventSource?.addEventListener(type, handler);
  },
  open() {
    eventSource?.close();
    eventSource = new EventSource(
      base + "api/host/events?client=" + encodeURIComponent(clientId),
    );
    for (const [type, handlers] of eventHandlers)
      for (const handler of handlers)
        eventSource.addEventListener(type, handler);
    eventSource.onmessage = (event) => events.onmessage?.(event);
    eventSource.onerror = (event) => events.onerror?.(event);
    eventSource.onopen = (event) => events.onopen?.(event);
  },
};
events.open();
events.addEventListener("ui-activity", (event) => {
  uiActivity = { type: "ui.activity", ...JSON.parse(event.data) };
  current?.frame.contentWindow.postMessage(
    { channel: current.channel, type: "company-event", data: uiActivity },
    "*",
  );
});
events.addEventListener("projection", (event) => {
  try {
    const next = JSON.parse(event.data || "{}");
    const nextHash = next.sourceHash || next.bundleHash || "";
    if (loading && (!nextHash || nextHash === loadingHash || !current)) return;
    if (nextHash && nextHash === activeHash && !next.preview) return;
  } catch {}
  void load();
});
events.addEventListener("preview-error", (event) =>
  notice("Your latest edit could not load: " + JSON.parse(event.data).message),
);
events.addEventListener("offline", (event) =>
  notice(JSON.parse(event.data).message),
);
events.addEventListener("branding", (event) => {
  try {
    const payload = JSON.parse(event.data || "{}");
    if (payload?.branding) {
      void applyHostBranding(payload.branding, payload.cssVars, {
        notifyFrames: true,
      });
    }
  } catch {}
});
let recoveryTimer;
let sawOffline = false;
let reconnectingEvents = false;
let pendingReconnectReason = null;
function ensureEventsConnected(
  reason = "online",
  { forceOffline = false } = {},
) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return false;
  }
  if (reconnectingEvents) return false;
  const readyState = eventSource ? eventSource.readyState : EventSource.CLOSED;
  const isClosed = !eventSource || readyState === EventSource.CLOSED;
  const isConnecting =
    Boolean(eventSource) && readyState === EventSource.CONNECTING;
  const returningFromOffline =
    sawOffline || forceOffline || reason === "online";
  if (
    !isClosed &&
    (!returningFromOffline || (isConnecting && !sawOffline && !forceOffline))
  ) {
    return false;
  }
  sawOffline = false;
  reconnectingEvents = true;
  pendingReconnectReason = reason;
  clearTimeout(recoveryTimer);
  events.open();
  return true;
}
events.onerror = () => {
  reconnectingEvents = false;
  clearTimeout(recoveryTimer);
  recoveryTimer = setTimeout(() => {
    void api("host/state")
      .then((response) => {
        if (response.ok) {
          if (eventSource.readyState !== EventSource.OPEN) {
            pendingReconnectReason = "error-recovery";
            events.open();
          }
          return load();
        }
      })
      .catch(() => events.onerror());
  }, 1500);
};
events.onopen = () => {
  clearTimeout(recoveryTimer);
  reconnectingEvents = false;
  if (!activeNoticePreview) notice("");
  if (pendingReconnectReason) {
    const reason = pendingReconnectReason;
    pendingReconnectReason = null;
    current?.frame?.contentWindow?.postMessage(
      {
        channel: current.channel,
        type: "host-reconnected",
        data: { reason },
      },
      "*",
    );
  }
};
const handleHostOffline = () => {
  sawOffline = true;
};
const handleHostOnline = () => {
  ensureEventsConnected("online", { forceOffline: true });
};
const handleHostVisibilityChange = () => {
  if (document.visibilityState === "visible") {
    ensureEventsConnected("visibilitychange");
  }
};
addEventListener("offline", handleHostOffline);
addEventListener("online", handleHostOnline);
document.addEventListener("visibilitychange", handleHostVisibilityChange);
addEventListener("beforeunload", () => {
  removeEventListener("offline", handleHostOffline);
  removeEventListener("online", handleHostOnline);
  document.removeEventListener("visibilitychange", handleHostVisibilityChange);
});
events.onmessage = (event) =>
  current?.frame.contentWindow.postMessage(
    {
      channel: current.channel,
      type: "company-event",
      data: JSON.parse(event.data),
    },
    "*",
  );
void load();

// Permission decisions stay outside the editable frame, including during previews.
const inputDialog = document.createElement("dialog");
inputDialog.setAttribute("aria-label", "Agent request");
inputDialog.style.cssText =
  "max-width:520px;width:calc(100% - 64px);padding:24px;border:1px solid #e5e9e2;border-radius:14px;color:#252c28;background:#fafbf8;font:14px system-ui;box-shadow:0 12px 80px #0004";
document.body.append(inputDialog);
function renderInputs(pending) {
  const item = pending.find((item) => item.requests.length);
  if (!item) {
    inputDialog.close();
    return;
  }
  const request = item.requests[0];
  inputDialog.replaceChildren();
  const title = document.createElement("h2");
  title.textContent =
    request.kind === "approval"
      ? "Approve this action?"
      : "Your agent needs an answer";
  inputDialog.append(title);
  const prompt = document.createElement("p");
  prompt.textContent = request.prompt;
  prompt.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere";
  inputDialog.append(prompt);
  const note = document.createElement("small");
  note.textContent = "This request comes from the native agent host.";
  inputDialog.append(note);
  const error = document.createElement("p");
  error.setAttribute("role", "alert");
  error.textContent = request.error || "";
  inputDialog.append(error);
  async function answer(optionId, text) {
    for (const button of inputDialog.querySelectorAll("button"))
      button.disabled = true;
    try {
      const response = await api("host/input", {
        method: "POST",
        body: JSON.stringify({
          session: item.session,
          task: item.task,
          generation: item.generation,
          requestId: request.requestId,
          optionId,
          text,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw Error(result.error);
      renderInputs(result.pending);
    } catch (e) {
      error.textContent = e.message;
      for (const button of inputDialog.querySelectorAll("button"))
        button.disabled = false;
    }
  }
  const choices = document.createElement("div");
  choices.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;margin:18px 0";
  for (const option of request.options || []) {
    const button = document.createElement("button");
    button.textContent = option.label;
    button.style.cssText =
      "padding:10px;border:1px solid #e5e9e2;border-radius:8px;background:#eef2ed";
    button.onclick = () => void answer(option.id);
    choices.append(button);
  }
  inputDialog.append(choices);
  const stop = document.createElement("button");
  stop.textContent = "Stop turn";
  stop.onclick = async () => {
    stop.disabled = true;
    const response = await api("host/cancel", {
      method: "POST",
      body: JSON.stringify({
        session: item.session,
        task: item.task,
        generation: item.generation,
      }),
    });
    if (!response.ok) {
      error.textContent = (await response.json()).error;
      stop.disabled = false;
    }
  };
  inputDialog.append(stop);
  if (request.allowFreeform) {
    const form = document.createElement("form"),
      input = document.createElement("textarea"),
      button = document.createElement("button");
    input.setAttribute("aria-label", "Your answer");
    input.required = true;
    input.style.cssText = "display:block;width:95%;min-height:80px";
    button.textContent = "Send answer";
    form.append(input, button);
    form.onsubmit = (event) => {
      event.preventDefault();
      void answer(undefined, input.value);
    };
    inputDialog.append(form);
  }
  if (request.submitting)
    for (const button of inputDialog.querySelectorAll("button"))
      button.disabled = true;
  if (item.task) {
    inputDialog.style.position = "fixed";
    inputDialog.style.top = "24px";
    inputDialog.style.bottom = "auto";
    inputDialog.style.left = "auto";
    inputDialog.style.right = "24px";
    inputDialog.style.margin = "0";
    inputDialog.style.maxHeight = "60vh";
    inputDialog.style.overflow = "auto";
    inputDialog.style.zIndex = "2147483647";
    if (inputDialog.open && inputDialog.matches(":modal")) inputDialog.close();
    if (!inputDialog.open) inputDialog.show();
  } else {
    for (const property of [
      "position",
      "top",
      "bottom",
      "left",
      "right",
      "margin",
      "max-height",
      "overflow",
      "z-index",
    ])
      inputDialog.style.removeProperty(property);
    if (inputDialog.open && !inputDialog.matches(":modal")) inputDialog.close();
    if (!inputDialog.open) inputDialog.showModal();
  }
}
inputDialog.addEventListener("cancel", (event) => event.preventDefault());
events.addEventListener("protected-input", (event) =>
  renderInputs(JSON.parse(event.data)),
);

events.addEventListener("session", (event) => {
  const { session } = JSON.parse(event.data);
  state.session = session;
  sessionStorage.setItem(clientKey + ":session", session);
  if (/^\/chat(?:\/|$)/.test(route)) {
    route = "/chat/" + session;
    history.replaceState(null, "", base + route.slice(1));
  }
});

let recoverySession = null;
const recoveryLog = document.getElementById("recovery-transcript"),
  recoveryStatus = document.getElementById("recovery-message-status"),
  recoveryMessage = document.getElementById("recovery-message");
async function refreshRecovery() {
  try {
    const response = await api("host/agent");
    const data = await response.json();
    if (!response.ok) throw Error(data.error);
    recoverySession = data.session;
    recoveryLog.textContent =
      data.messages
        .map(
          (message) =>
            (message.role === "user" ? "You: " : "Agent: ") + message.text,
        )
        .join("\n\n") + (data.text ? "\n\nAgent: " + data.text : "");
    recoveryStatus.textContent = data.error || data.status;
    document.getElementById("recovery-stop").disabled = ![
      "running",
      "waiting",
    ].includes(data.status);
  } catch (error) {
    recoveryStatus.textContent = error.message;
  }
}
document.getElementById("recovery-chat").addEventListener("toggle", () => {
  if (document.getElementById("recovery-chat").open) void refreshRecovery();
});
document.getElementById("recovery-form").onsubmit = async (event) => {
  event.preventDefault();
  const text = recoveryMessage.value.trim();
  if (!text) return;
  recoveryStatus.textContent = "Sending…";
  try {
    const response = await api("host/agent", {
      method: "POST",
      body: JSON.stringify({ text, session: recoverySession }),
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error);
    recoveryMessage.value = "";
    recoverySession = data.session || recoverySession;
    recoveryStatus.textContent = "Working";
  } catch (error) {
    recoveryStatus.textContent = error.message;
  }
};
document.getElementById("recovery-stop").onclick = async () => {
  try {
    const response = await api("host/cancel", {
      method: "POST",
      body: JSON.stringify({ session: recoverySession }),
    });
    if (!response.ok) throw Error((await response.json()).error);
    recoveryStatus.textContent = "Stopping…";
  } catch (error) {
    recoveryStatus.textContent = error.message;
  }
};
document.getElementById("return-interface").href = base + "chat";
events.addEventListener("agent", (event) => {
  const data = JSON.parse(event.data);
  if (data.session) recoverySession = data.session;
  if (document.getElementById("recovery-chat").open) {
    recoveryLog.textContent = data.text;
    recoveryStatus.textContent = data.error || data.status;
    document.getElementById("recovery-stop").disabled = ![
      "running",
      "waiting",
    ].includes(data.status);
  }
});
if (window.__OMOS_HOST__.recoveryOnly) {
  const close = document.getElementById("close-recovery");
  if (close) close.hidden = true;
  document.getElementById("recovery-panel").style.cssText =
    "display:block;position:relative;margin:50px auto;right:auto;bottom:auto;max-width:640px";
  document.getElementById("recovery-chat").open = true;
  void refreshRecovery();
}
