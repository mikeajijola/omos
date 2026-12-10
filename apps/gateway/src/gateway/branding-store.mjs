import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BRANDING_VERSION = "omos.branding/v1";
export const MAX_LOGO_BYTES = 262144; // 256 KB
export const DEFAULT_ACCENT_COLOR = "#1e4d3a";
export const DEFAULT_SURFACE_COLOR = "#f8f7f4";

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const LOCAL_LOGO_URL_RE = /^\/api\/branding\/logo(?:\?[a-zA-Z0-9_=&.-]*)?$/;
const EMAIL_RE = /^[^\s@<>'"`]+@[^\s@<>'"`]+\.[^\s@<>'"`]+$/;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const UNSAFE_URL_RE = /(?:javascript:|vbscript:|data:|<script|<\/script|[<>"'\s])/i;

const LOGO_CANDIDATES = Object.freeze([
  { ext: "png", mimeType: "image/png", filename: "brand-logo.png" },
  { ext: "jpg", mimeType: "image/jpeg", filename: "brand-logo.jpg" },
  { ext: "webp", mimeType: "image/webp", filename: "brand-logo.webp" },
]);

const ALLOWED_UPLOAD_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
]);

function httpError(status, message, code = "InvalidBranding") {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function ensureSecureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
}

function writeBufferAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  ensureSecureDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, content, { mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {}
  fs.renameSync(tmpPath, filePath);
}

function writeJsonAtomic(filePath, data) {
  writeBufferAtomic(
    filePath,
    Buffer.from(JSON.stringify(data, null, 2) + "\n", "utf8"),
  );
}

function validateTextField(value, fieldName, { min = 0, max = 140 } = {}) {
  if (value === null || value === undefined) {
    if (min > 0) {
      throw httpError(400, `${fieldName} is required.`);
    }
    return "";
  }
  if (typeof value !== "string") {
    throw httpError(400, `${fieldName} must be a string.`);
  }
  const trimmed = value.trim();
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw httpError(400, `${fieldName} contains invalid control characters.`);
  }
  if (trimmed.length < min) {
    throw httpError(
      400,
      `${fieldName} must be at least ${min} character${min === 1 ? "" : "s"}.`,
    );
  }
  if (trimmed.length > max) {
    throw httpError(
      400,
      `${fieldName} must be at most ${max} characters.`,
    );
  }
  return trimmed;
}

export function validateHexColor(value, fieldName = "color") {
  if (typeof value !== "string") {
    throw httpError(
      400,
      `${fieldName} must be a valid #RRGGBB hex color.`,
      "InvalidBrandingColor",
    );
  }
  const trimmed = value.trim();
  if (!HEX_COLOR_RE.test(trimmed)) {
    throw httpError(
      400,
      `${fieldName} must be a valid #RRGGBB hex color.`,
      "InvalidBrandingColor",
    );
  }
  return trimmed.toLowerCase();
}

export function validateBrandingUrl(value, fieldName = "logoUrl") {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") {
    throw httpError(
      400,
      `${fieldName} must be a string.`,
      "InvalidBrandingUrl",
    );
  }
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.length > 512) {
    throw httpError(
      400,
      `${fieldName} is too long (maximum 512 characters).`,
      "InvalidBrandingUrl",
    );
  }
  if (CONTROL_CHARS_RE.test(trimmed) || UNSAFE_URL_RE.test(trimmed)) {
    throw httpError(
      400,
      `${fieldName} contains a disallowed protocol or unsafe characters.`,
      "UnsafeBrandingUrl",
    );
  }
  if (LOCAL_LOGO_URL_RE.test(trimmed)) {
    return trimmed;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw httpError(
      400,
      `${fieldName} must be empty, a local /api/branding/logo path, or a valid https:// URL.`,
      "InvalidBrandingUrl",
    );
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw httpError(
      400,
      `${fieldName} must use https:// or a local /api/branding/logo path.`,
      "UnsafeBrandingUrl",
    );
  }
  if (parsed.username || parsed.password) {
    throw httpError(
      400,
      `${fieldName} must not include embedded credentials.`,
      "UnsafeBrandingUrl",
    );
  }
  return parsed.toString();
}

export function validateSupportEmail(value) {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") {
    throw httpError(400, "supportEmail must be a string.");
  }
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.length > 120) {
    throw httpError(400, "supportEmail must be at most 120 characters.");
  }
  if (CONTROL_CHARS_RE.test(trimmed) || !EMAIL_RE.test(trimmed)) {
    throw httpError(400, "supportEmail must be a valid email address.");
  }
  return trimmed;
}

export function detectLogoMagic(rawBuffer) {
  const buffer = Buffer.isBuffer(rawBuffer)
    ? rawBuffer
    : rawBuffer instanceof Uint8Array
      ? Buffer.from(rawBuffer)
      : null;
  if (!buffer || buffer.length === 0) {
    throw httpError(400, "Logo image payload is empty.", "EmptyLogo");
  }
  if (buffer.length > MAX_LOGO_BYTES) {
    throw httpError(
      413,
      `Logo image exceeds the ${MAX_LOGO_BYTES} byte (256 KB) limit.`,
      "LogoTooLarge",
    );
  }
  // Explicitly reject text/XML/SVG/HTML snippets regardless of extension.
  const headText = buffer
    .subarray(0, Math.min(buffer.length, 256))
    .toString("utf8")
    .trimStart()
    .toLowerCase();
  if (
    headText.startsWith("<svg") ||
    headText.startsWith("<?xml") ||
    headText.startsWith("<!doctype") ||
    headText.startsWith("<html") ||
    headText.startsWith("<script")
  ) {
    throw httpError(
      400,
      "SVG and HTML files are not permitted for company logos. Upload a PNG, JPEG, or WebP image.",
      "UnsafeLogoFormat",
    );
  }
  // PNG: 89 50 4E 47
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return { mimeType: "image/png", ext: "png" };
  }
  // JPEG: FF D8 FF
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  // WebP: 52 49 46 46 .... 57 45 42 50 (RIFF....WEBP)
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return { mimeType: "image/webp", ext: "webp" };
  }
  throw httpError(
    400,
    "Unsupported logo format. Upload a PNG, JPEG, or WebP image.",
    "InvalidLogoFormat",
  );
}

function parseHexRgb(hex) {
  const clean = HEX_COLOR_RE.test(String(hex || ""))
    ? String(hex).slice(1)
    : DEFAULT_ACCENT_COLOR.slice(1);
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

export function computeBrandCssVars(branding = {}) {
  const accent = HEX_COLOR_RE.test(String(branding?.accentColor || ""))
    ? String(branding.accentColor).toLowerCase()
    : DEFAULT_ACCENT_COLOR;
  const surface = HEX_COLOR_RE.test(String(branding?.surfaceColor || ""))
    ? String(branding.surfaceColor).toLowerCase()
    : DEFAULT_SURFACE_COLOR;
  const { r, g, b } = parseHexRgb(accent);
  const hover = rgbToHex(r * 0.85, g * 0.85, b * 0.85);
  const soft = `rgba(${r}, ${g}, ${b}, 0.10)`;
  const lum = relativeLuminance(r, g, b);
  const whiteContrast = contrastRatio(LIGHT_FG_LUMINANCE, lum);
  const darkContrast = contrastRatio(lum, DARK_FG_LUMINANCE);
  const accentFg = whiteContrast >= darkContrast ? "#ffffff" : "#111827";

  return {
    "--brand-accent": accent,
    "--brand-accent-hover": hover,
    "--brand-accent-soft": soft,
    "--brand-accent-fg": accentFg,
    "--brand-surface": surface,
  };
}

export function resolveWelcomeHeadline(branding = {}) {
  const custom =
    typeof branding?.welcomeHeadline === "string"
      ? branding.welcomeHeadline.trim()
      : "";
  if (custom) return custom;
  const company =
    typeof branding?.companyName === "string" && branding.companyName.trim()
      ? branding.companyName.trim()
      : "OmniSeed";
  return `Welcome to ${company}`;
}

export function resolveWelcomeSubtext(branding = {}) {
  const custom =
    typeof branding?.welcomeSubtext === "string"
      ? branding.welcomeSubtext.trim()
      : "";
  if (custom) return custom;
  return "Activate your private AI workspace and dedicated browser.";
}

export function resolveChannelGreeting(branding = {}) {
  const custom =
    typeof branding?.channelGreeting === "string"
      ? branding.channelGreeting.trim()
      : "";
  if (custom) return custom;
  const assistant =
    typeof branding?.assistantName === "string" && branding.assistantName.trim()
      ? branding.assistantName.trim()
      : "OmniSeed";
  const company =
    typeof branding?.companyName === "string" && branding.companyName.trim()
      ? branding.companyName.trim()
      : "OmniSeed";
  return `Hi! I am ${assistant} for ${company}. Send a message anytime or type /help for commands.`;
}

export function resolveFaviconUrl(branding = {}) {
  const explicit =
    typeof branding?.faviconUrl === "string"
      ? branding.faviconUrl.trim()
      : "";
  if (explicit) return explicit;
  const logo =
    typeof branding?.logoUrl === "string" ? branding.logoUrl.trim() : "";
  return logo;
}

function safeEnvValue(validator, raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  try {
    return validator(String(raw));
  } catch {
    return fallback;
  }
}

export function buildEnvBrandingDefaults(env = process.env, nowIso = new Date().toISOString()) {
  const readEnv = (key) => {
    if (env && Object.prototype.hasOwnProperty.call(env, key)) {
      return env[key];
    }
    return undefined;
  };
  return {
    companyName: safeEnvValue(
      (v) => validateTextField(v, "companyName", { min: 1, max: 80 }),
      readEnv("OMOS_COMPANY_NAME"),
      "OmniSeed",
    ),
    assistantName: safeEnvValue(
      (v) => validateTextField(v, "assistantName", { min: 1, max: 80 }),
      readEnv("OMOS_ASSISTANT_NAME"),
      "OmniSeed",
    ),
    tagline: safeEnvValue(
      (v) => validateTextField(v, "tagline", { min: 0, max: 140 }),
      readEnv("OMOS_BRAND_TAGLINE"),
      "Private AI Workspace",
    ),
    logoUrl: safeEnvValue(
      (v) => validateBrandingUrl(v, "logoUrl"),
      readEnv("OMOS_BRAND_LOGO_URL"),
      "",
    ),
    faviconUrl: safeEnvValue(
      (v) => validateBrandingUrl(v, "faviconUrl"),
      readEnv("OMOS_BRAND_FAVICON_URL"),
      "",
    ),
    accentColor: safeEnvValue(
      (v) => validateHexColor(v, "accentColor"),
      readEnv("OMOS_BRAND_ACCENT"),
      DEFAULT_ACCENT_COLOR,
    ),
    surfaceColor: safeEnvValue(
      (v) => validateHexColor(v, "surfaceColor"),
      readEnv("OMOS_BRAND_SURFACE"),
      DEFAULT_SURFACE_COLOR,
    ),
    welcomeHeadline: safeEnvValue(
      (v) => validateTextField(v, "welcomeHeadline", { min: 0, max: 120 }),
      readEnv("OMOS_BRAND_WELCOME_HEADLINE"),
      "",
    ),
    welcomeSubtext: safeEnvValue(
      (v) => validateTextField(v, "welcomeSubtext", { min: 0, max: 280 }),
      readEnv("OMOS_BRAND_WELCOME_SUBTEXT"),
      "",
    ),
    channelGreeting: safeEnvValue(
      (v) => validateTextField(v, "channelGreeting", { min: 0, max: 280 }),
      readEnv("OMOS_BRAND_CHANNEL_GREETING"),
      "",
    ),
    supportEmail: safeEnvValue(
      (v) => validateSupportEmail(v),
      readEnv("OMOS_BRAND_SUPPORT_EMAIL"),
      "",
    ),
    logoHash: "",
    updatedAt: nowIso,
    updatedBy: "system",
  };
}

function sanitizeUpdatedBy(updatedBy) {
  if (typeof updatedBy !== "string" || !updatedBy.trim()) return "admin";
  return updatedBy
    .trim()
    .replace(CONTROL_CHARS_RE, "")
    .slice(0, 120);
}

const BRANDING_FIELD_SPECS = Object.freeze({
  companyName: {
    validate: (v) => validateTextField(v, "companyName", { min: 1, max: 80 }),
    allowEmpty: false,
  },
  assistantName: {
    validate: (v) => validateTextField(v, "assistantName", { min: 1, max: 80 }),
    allowEmpty: false,
  },
  tagline: {
    validate: (v) => validateTextField(v, "tagline", { min: 0, max: 140 }),
    allowEmpty: true,
  },
  logoUrl: {
    validate: (v) => validateBrandingUrl(v, "logoUrl"),
    allowEmpty: true,
  },
  faviconUrl: {
    validate: (v) => validateBrandingUrl(v, "faviconUrl"),
    allowEmpty: true,
  },
  accentColor: {
    validate: (v) => validateHexColor(v, "accentColor"),
    allowEmpty: false,
  },
  surfaceColor: {
    validate: (v) => validateHexColor(v, "surfaceColor"),
    allowEmpty: false,
  },
  welcomeHeadline: {
    validate: (v) =>
      validateTextField(v, "welcomeHeadline", { min: 0, max: 120 }),
    allowEmpty: true,
  },
  welcomeSubtext: {
    validate: (v) =>
      validateTextField(v, "welcomeSubtext", { min: 0, max: 280 }),
    allowEmpty: true,
  },
  channelGreeting: {
    validate: (v) =>
      validateTextField(v, "channelGreeting", { min: 0, max: 280 }),
    allowEmpty: true,
  },
  supportEmail: {
    validate: (v) => validateSupportEmail(v),
    allowEmpty: true,
  },
});

function parsePersistedFields(source) {
  const parsed = {};
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return parsed;
  }
  for (const [key, spec] of Object.entries(BRANDING_FIELD_SPECS)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const raw = source[key];
    if (raw === undefined || raw === null) continue;
    const str = String(raw);
    if (str.trim() === "") {
      if (spec.allowEmpty) parsed[key] = "";
      continue;
    }
    try {
      parsed[key] = spec.validate(str);
    } catch {
      // Skip corrupt persisted field so env defaults remain safe.
    }
  }
  if (
    typeof source.logoHash === "string" &&
    /^[a-f0-9]{1,64}$/i.test(source.logoHash)
  ) {
    parsed.logoHash = source.logoHash.toLowerCase();
  }
  return parsed;
}

export class BrandingStore {
  constructor({
    stateDir = null,
    env = process.env,
    now = () => Date.now(),
    onChange = null,
  } = {}) {
    this.env = env || {};
    this.now = typeof now === "function" ? now : () => Date.now();
    this.stateDir =
      stateDir ||
      this.env.OMOS_CONTROL_PLANE_DIR ||
      path.join(this.env.HOME || os.homedir(), ".fx", "control-plane");
    this.filePath = path.join(this.stateDir, "branding.json");
    this._listeners = new Set();
    if (typeof onChange === "function") {
      this._listeners.add(onChange);
    }
    const nowIso = new Date(this.now()).toISOString();
    this._defaults = buildEnvBrandingDefaults(this.env, nowIso);
    this._overrides = {};
    this._meta = { updatedAt: nowIso, updatedBy: "system" };
    this._branding = this._compose();
    this._load();
  }

  _compose() {
    return {
      ...this._defaults,
      ...this._overrides,
      updatedAt: this._meta.updatedAt,
      updatedBy: this._meta.updatedBy,
    };
  }

  onChange(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _notify() {
    const payload = this.getPublicPayload();
    for (const listener of this._listeners) {
      try {
        listener(payload);
      } catch {
        // Listener failures never break persistence.
      }
    }
  }

  _load() {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const hasLayeredOverrides =
        raw.overrides &&
        typeof raw.overrides === "object" &&
        !Array.isArray(raw.overrides);
      const source = hasLayeredOverrides
        ? raw.overrides
        : raw.branding && typeof raw.branding === "object"
          ? raw.branding
          : raw;
      this._overrides = parsePersistedFields(source);
      const metaSource =
        raw.branding && typeof raw.branding === "object" ? raw.branding : raw;
      const updatedAt =
        (typeof raw.updatedAt === "string" && raw.updatedAt.trim()) ||
        (typeof metaSource.updatedAt === "string" && metaSource.updatedAt.trim()) ||
        this._meta.updatedAt;
      const updatedBy =
        (typeof raw.updatedBy === "string" && raw.updatedBy.trim()) ||
        (typeof metaSource.updatedBy === "string" && metaSource.updatedBy.trim()) ||
        this._meta.updatedBy;
      this._meta = {
        updatedAt,
        updatedBy: sanitizeUpdatedBy(updatedBy),
      };
      this._branding = this._compose();
    } catch {
      // Fall back to safe env defaults if branding.json is unreadable.
    }
  }

  _persist() {
    writeJsonAtomic(this.filePath, {
      version: BRANDING_VERSION,
      overrides: this._overrides,
      branding: this._branding,
      updatedAt: this._meta.updatedAt,
      updatedBy: this._meta.updatedBy,
    });
  }

  _removeLocalLogos(keepFilename = null) {
    for (const candidate of LOGO_CANDIDATES) {
      if (keepFilename && candidate.filename === keepFilename) continue;
      const target = path.join(this.stateDir, candidate.filename);
      try {
        if (fs.existsSync(target)) fs.unlinkSync(target);
      } catch {}
    }
  }

  getDefaults() {
    return buildEnvBrandingDefaults(
      this.env,
      new Date(this.now()).toISOString(),
    );
  }

  getOverrides() {
    return { ...this._overrides };
  }

  getBranding() {
    return { ...this._branding };
  }

  getCssVars() {
    return computeBrandCssVars(this._branding);
  }

  getPublicPayload() {
    const branding = this.getBranding();
    return {
      branding,
      cssVars: computeBrandCssVars(branding),
    };
  }

  updateBranding(patch = {}, { updatedBy = "admin" } = {}) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw httpError(400, "Branding update payload must be an object.");
    }
    const validated = {};
    for (const [key, spec] of Object.entries(BRANDING_FIELD_SPECS)) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      validated[key] = spec.validate(patch[key]);
    }

    const nextOverrides = { ...this._overrides };
    for (const [key, value] of Object.entries(validated)) {
      if (value === this._defaults[key]) {
        delete nextOverrides[key];
      } else {
        nextOverrides[key] = value;
      }
    }
    if (
      Object.prototype.hasOwnProperty.call(validated, "logoUrl") &&
      !validated.logoUrl.startsWith("/api/branding/logo")
    ) {
      delete nextOverrides.logoHash;
    }

    this._overrides = nextOverrides;
    this._meta = {
      updatedAt: new Date(this.now()).toISOString(),
      updatedBy: sanitizeUpdatedBy(updatedBy),
    };
    this._branding = this._compose();
    this._persist();
    this._notify();
    return this.getPublicPayload();
  }

  saveLogoBuffer({ buffer, mimeType = null, updatedBy = "admin" } = {}) {
    if (mimeType !== null && mimeType !== undefined && String(mimeType).trim() !== "") {
      const normalizedMime = String(mimeType).trim().toLowerCase().split(";")[0];
      if (!ALLOWED_UPLOAD_MIMES.has(normalizedMime)) {
        throw httpError(
          400,
          `Unsupported logo MIME type "${normalizedMime}". Use image/png, image/jpeg, or image/webp.`,
          "UnsupportedLogoMimeType",
        );
      }
    }
    const detected = detectLogoMagic(buffer);
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const filename = `brand-logo.${detected.ext}`;
    const targetPath = path.join(this.stateDir, filename);

    writeBufferAtomic(targetPath, bytes);
    this._removeLocalLogos(filename);

    this._overrides = {
      ...this._overrides,
      logoHash: hash,
      logoUrl: `/api/branding/logo?v=${hash}`,
    };
    this._meta = {
      updatedAt: new Date(this.now()).toISOString(),
      updatedBy: sanitizeUpdatedBy(updatedBy),
    };
    this._branding = this._compose();
    this._persist();
    this._notify();

    const branding = this.getBranding();
    return {
      branding,
      cssVars: computeBrandCssVars(branding),
      mimeType: detected.mimeType,
      size: bytes.length,
      logoHash: hash,
    };
  }

  saveLogoBase64({ dataBase64, mimeType = null, updatedBy = "admin" } = {}) {
    if (typeof dataBase64 !== "string" || !dataBase64.trim()) {
      throw httpError(400, "dataBase64 is required.", "InvalidLogoPayload");
    }
    let raw = dataBase64.trim();
    let inferredMime = mimeType;
    if (raw.startsWith("data:")) {
      const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw);
      if (!match) {
        throw httpError(
          400,
          "Invalid logo data URL. Provide a base64 PNG, JPEG, or WebP image.",
          "InvalidLogoPayload",
        );
      }
      const urlMime = match[1].trim().toLowerCase();
      if (!ALLOWED_UPLOAD_MIMES.has(urlMime)) {
        throw httpError(
          400,
          `Unsupported logo MIME type "${urlMime}". Use image/png, image/jpeg, or image/webp.`,
          "UnsupportedLogoMimeType",
        );
      }
      inferredMime = inferredMime || urlMime;
      raw = match[2];
    }
    const compact = raw.replace(/\s+/g, "");
    if (!compact || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
      throw httpError(400, "Invalid base64 logo encoding.", "InvalidLogoPayload");
    }
    // Pre-check approximate decoded size before allocating huge buffers.
    const approxBytes = Math.floor((compact.length * 3) / 4);
    if (approxBytes > MAX_LOGO_BYTES + 64) {
      throw httpError(
        413,
        `Logo image exceeds the ${MAX_LOGO_BYTES} byte (256 KB) limit.`,
        "LogoTooLarge",
      );
    }
    const buffer = Buffer.from(compact, "base64");
    return this.saveLogoBuffer({
      buffer,
      mimeType: inferredMime,
      updatedBy,
    });
  }

  getLogoBinary() {
    for (const candidate of LOGO_CANDIDATES) {
      const target = path.join(this.stateDir, candidate.filename);
      if (!fs.existsSync(target)) continue;
      try {
        const buffer = fs.readFileSync(target);
        if (!buffer.length) continue;
        const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16);
        return {
          buffer,
          mimeType: candidate.mimeType,
          etag: `"brand-logo-${hash}"`,
          ext: candidate.ext,
          size: buffer.length,
        };
      } catch {
        continue;
      }
    }
    return null;
  }

  resetBranding({ updatedBy = "admin" } = {}) {
    this._removeLocalLogos(null);
    const nowIso = new Date(this.now()).toISOString();
    this._defaults = buildEnvBrandingDefaults(this.env, nowIso);
    this._overrides = {};
    this._meta = {
      updatedAt: nowIso,
      updatedBy: sanitizeUpdatedBy(updatedBy),
    };
    this._branding = this._compose();
    this._persist();
    this._notify();
    return this.getPublicPayload();
  }
}

export function createBrandingStore(options = {}) {
  return new BrandingStore(options);
}
