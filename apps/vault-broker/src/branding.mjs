const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const LOCAL_LOGO_URL_RE = /^\/api\/branding\/logo(?:\?[a-zA-Z0-9_=&.-]*)?$/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const UNSAFE_URL_RE = /(?:javascript:|vbscript:|<script|<\/script|[<>"'\s])/i;

export const DEFAULT_COMPANY_NAME = "OmniSeed";
export const DEFAULT_ASSISTANT_NAME = "OmniSeed";
export const DEFAULT_TAGLINE = "Private AI Workspace";
export const DEFAULT_PRIMARY_COLOR = "#1e4d3a";
export const DEFAULT_SURFACE_COLOR = "#f8f7f4";
export const DEFAULT_BRANDING_TIMEOUT_MS = 1500;
export const DEFAULT_BRANDING_CACHE_TTL_MS = 30_000;
export const DEFAULT_BRANDING_ERROR_BACKOFF_MS = 5_000;

function sanitizeText(value, { max = 140, fallback = "" } = {}) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.replace(CONTROL_CHARS_RE, "").trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, max);
}

export function sanitizeHexColor(value, fallback) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return fallback;
  return trimmed.toLowerCase();
}

export function sanitizeBrandingImageSrc(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (CONTROL_CHARS_RE.test(trimmed) || UNSAFE_URL_RE.test(trimmed)) return "";
  if (LOCAL_LOGO_URL_RE.test(trimmed)) return trimmed;
  if (SAFE_DATA_IMAGE_RE.test(trimmed) && trimmed.length <= 512 * 1024) {
    return trimmed;
  }
  if (trimmed.length > 512) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || !parsed.hostname) return "";
    if (parsed.username || parsed.password) return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function parseHexRgb(hex) {
  const clean = HEX_COLOR_RE.test(String(hex || ""))
    ? String(hex).slice(1)
    : DEFAULT_PRIMARY_COLOR.slice(1);
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

function rgbToHex(r, g, b) {
  const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    "#" +
    [clamp(r), clamp(g), clamp(b)]
      .map((c) => c.toString(16).padStart(2, "0"))
      .join("")
  );
}

function relativeLuminance(r, g, b) {
  const toLinear = (channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(lumA, lumB) {
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

const DARK_FG_LUMINANCE = relativeLuminance(0x11, 0x18, 0x27); // #111827
const LIGHT_FG_LUMINANCE = 1.0; // #ffffff

export function computeBrandPalette({
  primaryColor = DEFAULT_PRIMARY_COLOR,
  surfaceColor = DEFAULT_SURFACE_COLOR,
} = {}) {
  const accent = sanitizeHexColor(primaryColor, DEFAULT_PRIMARY_COLOR);
  const surface = sanitizeHexColor(surfaceColor, DEFAULT_SURFACE_COLOR);
  const { r, g, b } = parseHexRgb(accent);
  const lum = relativeLuminance(r, g, b);
  const hover =
    r < 18 && g < 18 && b < 18
      ? rgbToHex(r + 24, g + 24, b + 24)
      : rgbToHex(r * 0.85, g * 0.85, b * 0.85);
  const whiteContrast = contrastRatio(LIGHT_FG_LUMINANCE, lum);
  const darkContrast = contrastRatio(lum, DARK_FG_LUMINANCE);
  const accentFg = whiteContrast >= darkContrast ? "#ffffff" : "#111827";
  const badgeText = whiteContrast >= 4.5 ? accent : "#111827";

  return {
    accent,
    accentHover: hover,
    accentSoft: `rgba(${r}, ${g}, ${b}, 0.09)`,
    accentRing: `rgba(${r}, ${g}, ${b}, 0.20)`,
    accentFg,
    badgeText,
    surface,
  };
}

function readEnv(env, key) {
  if (env && Object.prototype.hasOwnProperty.call(env, key)) {
    return env[key];
  }
  return undefined;
}

export function buildEnvBrandingFallback(env = process.env) {
  const companyName = sanitizeText(
    readEnv(env, "OMOS_COMPANY_NAME") ?? readEnv(env, "OMOS_BRAND_COMPANY_NAME"),
    { max: 80, fallback: DEFAULT_COMPANY_NAME },
  );
  const assistantName = sanitizeText(
    readEnv(env, "OMOS_ASSISTANT_NAME") ?? readEnv(env, "OMOS_BRAND_ASSISTANT_NAME"),
    { max: 80, fallback: DEFAULT_ASSISTANT_NAME },
  );
  const rawTagline = readEnv(env, "OMOS_BRAND_TAGLINE");
  const tagline =
    rawTagline === undefined
      ? DEFAULT_TAGLINE
      : sanitizeText(String(rawTagline), { max: 140, fallback: "" });
  const primaryColor = sanitizeHexColor(
    readEnv(env, "OMOS_BRAND_ACCENT") ?? readEnv(env, "OMOS_BRAND_PRIMARY_COLOR"),
    DEFAULT_PRIMARY_COLOR,
  );
  const surfaceColor = sanitizeHexColor(
    readEnv(env, "OMOS_BRAND_SURFACE") ?? readEnv(env, "OMOS_BRAND_BACKGROUND_COLOR"),
    DEFAULT_SURFACE_COLOR,
  );
  const logoSrc = sanitizeBrandingImageSrc(
    readEnv(env, "OMOS_BRAND_LOGO_DATA_URL") ?? readEnv(env, "OMOS_BRAND_LOGO_URL") ?? "",
  );
  const faviconSrc =
    sanitizeBrandingImageSrc(readEnv(env, "OMOS_BRAND_FAVICON_URL") ?? "") || logoSrc;

  return {
    companyName,
    assistantName,
    tagline,
    primaryColor,
    surfaceColor,
    logoSrc,
    faviconSrc,
    palette: computeBrandPalette({ primaryColor, surfaceColor }),
  };
}

export function normalizeBrandingPayload(rawPayload, fallback = buildEnvBrandingFallback({})) {
  const src =
    rawPayload &&
    typeof rawPayload === "object" &&
    rawPayload.branding &&
    typeof rawPayload.branding === "object"
      ? rawPayload.branding
      : rawPayload && typeof rawPayload === "object"
        ? rawPayload
        : {};

  const companyName = sanitizeText(src.companyName, {
    max: 80,
    fallback: fallback.companyName,
  });
  const assistantName = sanitizeText(src.assistantName, {
    max: 80,
    fallback: fallback.assistantName,
  });
  const tagline =
    typeof src.tagline === "string"
      ? sanitizeText(src.tagline, { max: 140, fallback: "" })
      : fallback.tagline;

  const primaryColor = sanitizeHexColor(
    src.accentColor ?? src.primaryColor,
    fallback.primaryColor,
  );
  const surfaceColor = sanitizeHexColor(
    src.surfaceColor ?? src.backgroundColor,
    fallback.surfaceColor,
  );

  const rawLogo =
    src.logoDataUrl !== undefined
      ? src.logoDataUrl
      : src.logoUrl !== undefined
        ? src.logoUrl
        : fallback.logoSrc;
  const logoSrc = sanitizeBrandingImageSrc(rawLogo);

  const rawFavicon =
    src.faviconUrl !== undefined ? src.faviconUrl : fallback.faviconSrc;
  const faviconSrc = sanitizeBrandingImageSrc(rawFavicon) || logoSrc;

  return {
    companyName,
    assistantName,
    tagline,
    primaryColor,
    surfaceColor,
    logoSrc,
    faviconSrc,
    palette: computeBrandPalette({ primaryColor, surfaceColor }),
  };
}

export function createBrandingResolver({
  gatewayUrl = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  cacheTtlMs = DEFAULT_BRANDING_CACHE_TTL_MS,
  errorBackoffMs = DEFAULT_BRANDING_ERROR_BACKOFF_MS,
  timeoutMs = DEFAULT_BRANDING_TIMEOUT_MS,
  now = () => Date.now(),
  logger = null,
} = {}) {
  const normalizedGatewayUrl = gatewayUrl
    ? String(gatewayUrl).trim().replace(/\/+$/, "")
    : null;
  const fallback = buildEnvBrandingFallback(env);

  let cachedBranding = null;
  let cacheExpiresAt = 0;
  let inFlight = null;

  async function fetchFreshBranding() {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer =
      controller && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : null;
    if (timer && typeof timer.unref === "function") timer.unref();

    try {
      const resp = await fetchImpl(`${normalizedGatewayUrl}/api/branding`, {
        method: "GET",
        headers: { accept: "application/json" },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!resp?.ok) {
        throw new Error(`HTTP ${resp?.status || 0}`);
      }
      const data = await resp.json();
      const resolved = normalizeBrandingPayload(data, fallback);
      cachedBranding = resolved;
      cacheExpiresAt = now() + cacheTtlMs;
      return resolved;
    } catch (err) {
      if (typeof logger === "function") {
        logger("vault_branding_fetch_fallback", {
          code: err?.name || "BRANDING_FETCH_ERROR",
        });
      }
      cacheExpiresAt = now() + errorBackoffMs;
      return cachedBranding || fallback;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    getFallback() {
      return fallback;
    },
    clearCache() {
      cachedBranding = null;
      cacheExpiresAt = 0;
    },
    async getBranding() {
      if (!normalizedGatewayUrl || typeof fetchImpl !== "function") {
        return fallback;
      }
      if (now() < cacheExpiresAt) {
        return cachedBranding || fallback;
      }
      if (!inFlight) {
        inFlight = fetchFreshBranding().finally(() => {
          inFlight = null;
        });
      }
      return inFlight;
    },
  };
}
