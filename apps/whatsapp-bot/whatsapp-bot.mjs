#!/usr/bin/env node
import http from "node:http";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

export const WA_MAX_CHARS = 4000;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SEEN_IDS = 2000;

// ---------- Configuration & Provider Detection ----------

export function getGatewayConnection() {
  const baseUrl = (process.env.OMOS_GATEWAY_URL || "http://gateway:3220").trim();
  const token = (process.env.OMOS_GATEWAY_TOKEN || "").trim();
  return {
    baseUrl,
    token,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  };
}

export function getProviderConfig() {
  const enabled = process.env.WHATSAPP_ENABLED !== "0";
  const metaToken = (process.env.WHATSAPP_ACCESS_TOKEN || "").trim();
  const metaPhoneNumberId = (process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
  const metaVerifyToken = (process.env.WHATSAPP_VERIFY_TOKEN || "").trim();
  const metaAppSecret = (process.env.WHATSAPP_APP_SECRET || "").trim();
  const metaGraphVersion = (process.env.WHATSAPP_GRAPH_VERSION || "v21.0").trim();

  const twilioAccountSid = (process.env.TWILIO_ACCOUNT_SID || "").trim();
  const twilioAuthToken = (process.env.TWILIO_AUTH_TOKEN || "").trim();
  const twilioFrom = normalizeE164Phone(
    process.env.TWILIO_WHATSAPP_FROM || process.env.WHATSAPP_BUSINESS_NUMBER || "",
  );
  const twilioWebhookUrl = (process.env.TWILIO_WEBHOOK_URL || "").trim();

  const vonageApiKey = (process.env.VONAGE_API_KEY || "").trim();
  const vonageApiSecret = (process.env.VONAGE_API_SECRET || "").trim();
  const vonageAppId = (process.env.VONAGE_APPLICATION_ID || "").trim();
  const vonagePrivateKey = String(process.env.VONAGE_PRIVATE_KEY || "")
    .replace(/\\n/g, "\n")
    .trim();
  const vonageSignatureSecret = (process.env.VONAGE_SIGNATURE_SECRET || "").trim();
  const vonageFrom = normalizeE164Phone(
    process.env.VONAGE_WHATSAPP_NUMBER || process.env.WHATSAPP_BUSINESS_NUMBER || "",
  );
  const vonageSandbox =
    process.env.VONAGE_SANDBOX === "1" ||
    String(process.env.VONAGE_SANDBOX || "").trim().toLowerCase() === "true";

  const metaConfigured = Boolean(metaToken && metaPhoneNumberId);
  const twilioConfigured = Boolean(twilioAccountSid && twilioAuthToken && twilioFrom);
  const vonageConfigured = Boolean(
    vonageFrom && ((vonageApiKey && vonageApiSecret) || (vonageAppId && vonagePrivateKey)),
  );
  const explicit = String(process.env.WHATSAPP_PROVIDER || "auto").trim().toLowerCase();

  let provider = "standby";
  if (enabled) {
    if (explicit === "meta" && metaConfigured) provider = "meta";
    else if (explicit === "twilio" && twilioConfigured) provider = "twilio";
    else if (explicit === "vonage" && vonageConfigured) provider = "vonage";
    else {
      const active = [
        metaConfigured ? "meta" : null,
        twilioConfigured ? "twilio" : null,
        vonageConfigured ? "vonage" : null,
      ].filter(Boolean);
      if (active.length === 1) provider = active[0];
      else if (active.length > 1) provider = "multi";
    }
  }

  return {
    enabled,
    provider,
    configured: enabled && (metaConfigured || twilioConfigured || vonageConfigured),
    meta: {
      configured: metaConfigured,
      accessToken: metaToken,
      phoneNumberId: metaPhoneNumberId,
      verifyToken: metaVerifyToken,
      appSecret: metaAppSecret,
      graphVersion: metaGraphVersion,
    },
    twilio: {
      configured: twilioConfigured,
      accountSid: twilioAccountSid,
      authToken: twilioAuthToken,
      from: twilioFrom,
      webhookUrl: twilioWebhookUrl,
    },
    vonage: {
      configured: vonageConfigured,
      apiKey: vonageApiKey,
      apiSecret: vonageApiSecret,
      applicationId: vonageAppId,
      privateKey: vonagePrivateKey,
      signatureSecret: vonageSignatureSecret,
      from: vonageFrom,
      sandbox: vonageSandbox,
    },
  };
}

// ---------- Security & Crypto Helpers ----------

export function timingSafeEqualSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function computeMetaSignature(rawBody, appSecret) {
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ""), "utf8");
  const digest = crypto.createHmac("sha256", String(appSecret)).update(buf).digest("hex");
  return `sha256=${digest}`;
}

export function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret) return true;
  if (typeof signatureHeader !== "string" || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const expected = computeMetaSignature(rawBody, appSecret);
  return timingSafeEqualSecret(signatureHeader.trim().toLowerCase(), expected.toLowerCase());
}

export function computeTwilioSignature(fullUrl, paramsObj, authToken) {
  const keys = Object.keys(paramsObj || {}).sort();
  let data = String(fullUrl || "");
  for (const key of keys) {
    data += key + String(paramsObj[key] ?? "");
  }
  return crypto.createHmac("sha1", String(authToken)).update(data, "utf8").digest("base64");
}

export function verifyTwilioSignature(fullUrl, paramsObj, signatureHeader, authToken) {
  if (!authToken) return true;
  if (typeof signatureHeader !== "string" || !signatureHeader.trim()) return false;
  const expected = computeTwilioSignature(fullUrl, paramsObj, authToken);
  return timingSafeEqualSecret(signatureHeader.trim(), expected);
}

export function signVonageWebhookJwt(rawBody, signatureSecret, extraClaims = {}) {
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ""), "utf8");
  const payloadHash = crypto.createHash("sha256").update(buf).digest("hex");
  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const claims = {
    iat: nowSec,
    exp: nowSec + 300,
    payload_hash: payloadHash,
    ...extraClaims,
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sigB64 = crypto
    .createHmac("sha256", String(signatureSecret))
    .update(`${headerB64}.${payloadB64}`, "utf8")
    .digest("base64url");
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

export function verifyVonageSignature(authHeader, rawBody, signatureSecret) {
  if (!signatureSecret) return true;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(String(authHeader || ""));
  if (!match) return false;
  const parts = match[1].split(".");
  if (parts.length !== 3) return false;
  const [headerB64, payloadB64, sigB64] = parts;
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return false;
  }
  if (!header || header.alg !== "HS256") return false;
  const expectedSig = crypto
    .createHmac("sha256", String(signatureSecret))
    .update(`${headerB64}.${payloadB64}`, "utf8")
    .digest("base64url");
  if (!timingSafeEqualSecret(sigB64, expectedSig)) return false;

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof claims?.exp === "number" && nowSec > claims.exp + 30) {
    return false;
  }
  if (typeof claims?.payload_hash === "string" && claims.payload_hash.trim()) {
    const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ""), "utf8");
    const actualHash = crypto.createHash("sha256").update(buf).digest("hex");
    if (!timingSafeEqualSecret(claims.payload_hash.trim().toLowerCase(), actualHash)) {
      return false;
    }
  }
  return true;
}

export function createVonageApplicationJwt({ applicationId, privateKey, ttlSec = 300 }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payloadB64 = Buffer.from(
    JSON.stringify({
      application_id: String(applicationId),
      iat: nowSec,
      exp: nowSec + ttlSec,
      jti: crypto.randomUUID(),
    }),
  ).toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(signingInput, "utf8"), privateKey);
  return `${signingInput}.${sig.toString("base64url")}`;
}

// ---------- Phone, Command & Text Helpers ----------

export function normalizeE164Phone(raw) {
  if (raw === undefined || raw === null) return "";
  let clean = String(raw).trim();
  if (!clean) return "";
  clean = clean.replace(/^whatsapp:/i, "").trim();
  clean = clean.replace(/[\s().-]+/g, "");
  if (clean.startsWith("00")) {
    clean = "+" + clean.slice(2);
  } else if (/^\d{7,15}$/.test(clean)) {
    clean = "+" + clean;
  }
  if (!/^\+[1-9]\d{6,15}$/.test(clean)) return "";
  return clean;
}

export function parsePairCommand(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  let m = /^\/pair\s+([A-Za-z0-9]{4,32})$/i.exec(trimmed);
  if (m) return m[1].toUpperCase();
  m = /^pair(?:[-\s_]+)([A-Za-z0-9]{4,32})$/i.exec(trimmed);
  if (m) return m[1].toUpperCase();
  return null;
}

export function chunkWhatsappText(text, maxChars = WA_MAX_CHARS) {
  const clean = String(text ?? "").trim();
  if (!clean) return [];
  const limit = Number.isFinite(maxChars) && maxChars >= 100 ? Math.floor(maxChars) : WA_MAX_CHARS;
  if (clean.length <= limit) return [clean];

  const chunks = [];
  let rest = clean;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < Math.floor(limit * 0.4)) {
      cut = rest.lastIndexOf("\n", limit);
    }
    if (cut < Math.floor(limit * 0.4)) {
      cut = rest.lastIndexOf(" ", limit);
    }
    if (cut < Math.floor(limit * 0.4)) {
      cut = limit;
    }
    const piece = rest.slice(0, cut).trimEnd();
    if (piece) chunks.push(piece);
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildTwimlResponse(messages = []) {
  const list = Array.isArray(messages) ? messages.filter((m) => typeof m === "string" && m.trim()) : [];
  if (list.length === 0) {
    return `<?xml version="1.0" encoding="UTF-8"?><Response></Response>`;
  }
  const inner = list.map((msg) => `<Message>${escapeXml(msg)}</Message>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;
}

function scrubErrorText(raw) {
  let s = String(raw || "");
  for (const envName of [
    "OMOS_GATEWAY_TOKEN",
    "WHATSAPP_ACCESS_TOKEN",
    "WHATSAPP_APP_SECRET",
    "TWILIO_AUTH_TOKEN",
    "VONAGE_API_SECRET",
    "VONAGE_SIGNATURE_SECRET",
  ]) {
    const val = process.env[envName];
    if (val && val.length >= 6) {
      s = s.split(val).join("[REDACTED]");
    }
  }
  return s.slice(0, 240);
}

// ---------- Check-In Command Parsing (Parity with Telegram) ----------

const CHECKIN_DOW_MAP = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

function parseClockTimeToken(token) {
  if (!token) return null;
  const s = String(token).trim().toLowerCase();
  let m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(s);
  if (m) {
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    return {
      hour,
      minute,
      hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    };
  }
  m = /^(1[0-2]|0?[1-9])(?::([0-5]\d))?(am|pm)$/.exec(s);
  if (m) {
    let hour = Number(m[1]) % 12;
    if (m[3] === "pm") hour += 12;
    const minute = m[2] ? Number(m[2]) : 0;
    return {
      hour,
      minute,
      hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    };
  }
  return null;
}

function isCronFieldToken(token) {
  return /^[\d*,/\-a-zA-Z]+$/.test(String(token || ""));
}

export function parseCheckinCommandArgs(rawArgs, nowMs = Date.now()) {
  const input = String(rawArgs || "").trim();
  if (!input) {
    return { ok: false, error: "Usage: /checkin <when> <what>" };
  }
  const tokens = input.split(/\s+/);
  let idx = 0;
  if (tokens[0].toLowerCase() === "in" && tokens.length >= 3) {
    idx = 1;
  }

  // 1. Relative offset: 20m, 2h, 1.5h, 3d
  const relMatch = /^(\d+(?:\.\d+)?)(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i.exec(
    tokens[idx] || "",
  );
  if (relMatch) {
    const val = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    const minutes = unit.startsWith("d")
      ? Math.round(val * 24 * 60)
      : unit.startsWith("h")
        ? Math.round(val * 60)
        : Math.round(val);
    const what = tokens.slice(idx + 1).join(" ").trim();
    if (!what) return { ok: false, error: "Please include what to check back on." };
    if (!Number.isFinite(minutes) || minutes < 1) {
      return { ok: false, error: "Please choose a positive time offset." };
    }
    return {
      ok: true,
      payload: {
        title: what,
        message: what,
        cadence: "once",
        inMinutes: minutes,
      },
      summaryLabel: `in ${tokens[idx]}`,
    };
  }

  // 2. Recurring shortcuts: daily <time>, weekdays <time>, weekly <dow> <time>
  const firstLower = tokens[0].toLowerCase();
  if (firstLower === "daily" || firstLower === "weekdays") {
    const parsedTime = parseClockTimeToken(tokens[1]);
    if (!parsedTime) {
      return {
        ok: false,
        error: `Please specify a time after "${firstLower}", e.g. /checkin ${firstLower} 09:00 Morning brief`,
      };
    }
    const what = tokens.slice(2).join(" ").trim();
    if (!what) return { ok: false, error: "Please include what to check back on." };
    return {
      ok: true,
      payload: {
        title: what,
        message: what,
        cadence: firstLower,
        time: parsedTime.hhmm,
      },
      summaryLabel: `${firstLower} at ${parsedTime.hhmm}`,
    };
  }

  if (firstLower === "weekly") {
    const dow = CHECKIN_DOW_MAP[(tokens[1] || "").toLowerCase()];
    const parsedTime = parseClockTimeToken(tokens[2]);
    if (dow === undefined || !parsedTime) {
      return { ok: false, error: "Usage: /checkin weekly mon 09:00 Weekly review" };
    }
    const what = tokens.slice(3).join(" ").trim();
    if (!what) return { ok: false, error: "Please include what to check back on." };
    return {
      ok: true,
      payload: {
        title: what,
        message: what,
        cadence: "weekly",
        dayOfWeek: dow,
        time: parsedTime.hhmm,
      },
      summaryLabel: `weekly ${tokens[1]} at ${parsedTime.hhmm}`,
    };
  }

  // 3. today/tomorrow + clock time
  if (firstLower === "today" || firstLower === "tomorrow") {
    const parsedTime = parseClockTimeToken(tokens[1]);
    if (!parsedTime) {
      return {
        ok: false,
        error: `Please specify a time after "${firstLower}", e.g. /checkin ${firstLower} 09:00 Follow up`,
      };
    }
    const what = tokens.slice(2).join(" ").trim();
    if (!what) return { ok: false, error: "Please include what to check back on." };
    const base = new Date(nowMs);
    const target = new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate() + (firstLower === "tomorrow" ? 1 : 0),
      parsedTime.hour,
      parsedTime.minute,
      0,
      0,
    );
    if (firstLower === "today" && target.getTime() <= nowMs) {
      target.setDate(target.getDate() + 1);
    }
    return {
      ok: true,
      payload: {
        title: what,
        message: what,
        cadence: "once",
        at: target.toISOString(),
      },
      summaryLabel: `${firstLower} at ${parsedTime.hhmm}`,
    };
  }

  // 4. Bare clock time: 16:00 or 4pm
  const directClock = parseClockTimeToken(tokens[0]);
  if (directClock) {
    const what = tokens.slice(1).join(" ").trim();
    if (!what) return { ok: false, error: "Please include what to check back on." };
    const base = new Date(nowMs);
    const target = new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate(),
      directClock.hour,
      directClock.minute,
      0,
      0,
    );
    if (target.getTime() <= nowMs) {
      target.setDate(target.getDate() + 1);
    }
    return {
      ok: true,
      payload: {
        title: what,
        message: what,
        cadence: "once",
        at: target.toISOString(),
      },
      summaryLabel: `at ${directClock.hhmm}`,
    };
  }

  // 5. 5-field cron expression
  if (
    tokens.length >= 6 &&
    tokens.slice(0, 5).every(isCronFieldToken) &&
    tokens.slice(0, 5).some((t) => t === "*" || t.includes("/") || t.includes("-") || /^\d+$/.test(t))
  ) {
    const cronExpr = tokens.slice(0, 5).join(" ");
    const what = tokens.slice(5).join(" ").trim();
    if (what) {
      return {
        ok: true,
        payload: {
          title: what,
          message: what,
          cadence: "cron",
          cron: cronExpr,
        },
        summaryLabel: `cron (${cronExpr})`,
      };
    }
  }

  return {
    ok: false,
    error:
      "Could not parse check-in time. Try: /checkin 2h Check client replies, /checkin 16:00 Status update, or /checkin weekdays 09:00 Morning brief",
  };
}

function formatCheckinWhen(isoOrMs) {
  if (!isoOrMs) return "unscheduled";
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(String(isoOrMs));
  if (!Number.isFinite(ms)) return String(isoOrMs);
  return new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ---------- Gateway API Helpers ----------

export async function gwFetch(pathname, options = {}) {
  const { baseUrl, headers } = getGatewayConnection();
  const url = new URL(pathname, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  const res = await fetch(url, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(`Gateway API ${res.status} ${pathname}: ${text.slice(0, 300)}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

export async function resolveWhatsappActor(phone) {
  const normalized = normalizeE164Phone(phone);
  if (!normalized) return { status: "unpaired", actor: null };

  const { baseUrl, headers } = getGatewayConnection();
  const pathname = `/api/host/actors/by-channel/whatsapp/${encodeURIComponent(normalized)}`;
  const targetUrl = new URL(pathname, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");

  try {
    const res = await fetch(targetUrl, { method: "GET", headers });
    const rawText = await res.text();
    let json = null;
    try {
      json = rawText ? JSON.parse(rawText) : null;
    } catch {
      json = null;
    }

    const rawActor = json?.actor && typeof json.actor === "object" ? json.actor : null;
    const rawStatus = String(rawActor?.status || json?.status || "").toLowerCase();
    const isRevokedResponse =
      res.status === 403 ||
      json?.revoked === true ||
      rawStatus === "revoked" ||
      rawStatus === "offboarded" ||
      String(json?.code || "").toLowerCase() === "actorrevoked" ||
      /revoked|offboarded/i.test(String(json?.error || ""));

    if (isRevokedResponse) {
      return { status: "revoked", actor: null };
    }

    if (!res.ok || !rawActor || !rawActor.actorId) {
      return { status: "unpaired", actor: null };
    }

    if (rawStatus && rawStatus !== "active") {
      return { status: "revoked", actor: null };
    }

    return {
      status: "active",
      actor: {
        actorId: String(rawActor.actorId).trim(),
        name: String(rawActor.name || rawActor.actorId).trim(),
        role: String(rawActor.role || "member").trim(),
        fleetRole: String(rawActor.fleetRole || rawActor.role || "member").trim(),
        trustTier: String(rawActor.trustTier || "private").trim(),
        status: "active",
      },
    };
  } catch {
    return { status: "error", actor: null };
  }
}

// ---------- Live Parametrised Company Branding & Admin Command Bridge ----------

export const BRANDING_CACHE_TTL_MS = 30 * 1000;
const BRANDING_FETCH_TIMEOUT_MS = 2500;

let brandingCache = { value: null, expiresAt: 0 };

function sanitizeHexColor(raw, fallback) {
  const s = String(raw || "").trim();
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(s)) {
    return s.toLowerCase();
  }
  return fallback;
}

function sanitizeSupportEmail(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().slice(0, 160);
  if (!trimmed) return "";
  return /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(trimmed) ? trimmed : "";
}

export function getDefaultBranding() {
  const companyName = String(process.env.OMOS_COMPANY_NAME || "OmniSeed").trim() || "OmniSeed";
  const assistantName =
    String(process.env.OMOS_ASSISTANT_NAME || companyName || "OmniSeed").trim() || "OmniSeed";
  return {
    companyName,
    assistantName,
    tagline: "",
    logoUrl: "",
    faviconUrl: "",
    accentColor: "#1e4d3a",
    surfaceColor: "#f8f7f4",
    welcomeHeadline: "",
    welcomeSubtext: "",
    channelGreeting: "",
    supportEmail: "",
    updatedAt: null,
    updatedBy: null,
  };
}

function normalizeBrandingResponse(json) {
  const defaults = getDefaultBranding();
  const raw = json?.branding && typeof json.branding === "object" ? json.branding : json;
  if (!raw || typeof raw !== "object") return defaults;
  const companyName =
    String(raw.companyName || defaults.companyName).trim().slice(0, 80) || defaults.companyName;
  const assistantName =
    String(raw.assistantName || raw.companyName || defaults.assistantName).trim().slice(0, 80) ||
    defaults.assistantName;
  return {
    companyName,
    assistantName,
    tagline: String(raw.tagline || "").trim().slice(0, 160),
    logoUrl: String(raw.logoUrl || "").trim().slice(0, 512),
    faviconUrl: String(raw.faviconUrl || "").trim().slice(0, 512),
    accentColor: sanitizeHexColor(raw.accentColor, defaults.accentColor),
    surfaceColor: sanitizeHexColor(raw.surfaceColor, defaults.surfaceColor),
    welcomeHeadline: String(raw.welcomeHeadline || "").trim().slice(0, 160),
    welcomeSubtext: String(raw.welcomeSubtext || "").trim().slice(0, 280),
    channelGreeting: String(raw.channelGreeting || "").trim().slice(0, 400),
    supportEmail: sanitizeSupportEmail(raw.supportEmail),
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || null,
  };
}

export function invalidateBrandingCache() {
  brandingCache = { value: null, expiresAt: 0 };
}

export async function getLiveBranding({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && brandingCache.value && now < brandingCache.expiresAt) {
    return { ...brandingCache.value };
  }

  const { baseUrl, headers } = getGatewayConnection();
  const targetUrl = new URL("/api/branding", baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BRANDING_FETCH_TIMEOUT_MS);
  timer.unref?.();

  try {
    const res = await fetch(targetUrl, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      return getDefaultBranding();
    }
    const rawText = await res.text();
    let json = null;
    try {
      json = rawText ? JSON.parse(rawText) : null;
    } catch {
      json = null;
    }
    if (!json || typeof json !== "object" || (!json.branding && !json.companyName)) {
      return getDefaultBranding();
    }
    const normalized = normalizeBrandingResponse(json);
    brandingCache = {
      value: normalized,
      expiresAt: Date.now() + BRANDING_CACHE_TTL_MS,
    };
    return { ...normalized };
  } catch {
    return getDefaultBranding();
  } finally {
    clearTimeout(timer);
  }
}

export function isAdminActor(actor) {
  if (!actor || typeof actor !== "object") return false;
  if (String(actor.status || "").trim().toLowerCase() !== "active") return false;
  const role = String(actor.fleetRole || "").trim().toLowerCase();
  return role === "owner" || role === "admin";
}

export async function callGatewayAdminCommand({ commandText, actorId, externalId }) {
  const { baseUrl, headers } = getGatewayConnection();
  const targetUrl = new URL(
    "/api/host/admin-command",
    baseUrl.endsWith("/") ? baseUrl : baseUrl + "/",
  );
  const res = await fetch(targetUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      commandText: String(commandText || "").trim(),
      actorId: String(actorId || "").trim(),
      channel: "whatsapp",
      externalId: String(externalId || "").trim(),
    }),
  });
  const rawText = await res.text();
  let json = null;
  try {
    json = rawText ? JSON.parse(rawText) : null;
  } catch {
    json = null;
  }
  if (!json || typeof json !== "object") {
    return {
      ok: false,
      status: res.status,
      text: `Admin command failed (HTTP ${res.status}).`,
      error: rawText.slice(0, 200),
    };
  }
  const ok = typeof json.ok === "boolean" ? json.ok : res.ok;
  const text =
    (typeof json.text === "string" && json.text.trim()) ||
    (typeof json.error === "string" && json.error.trim()) ||
    (ok ? "Done." : `Admin command failed (HTTP ${res.status}).`);
  return {
    ok,
    status: json.status || res.status,
    text,
    data: json.data,
    brandingChanged: Boolean(json.brandingChanged),
    error: json.error,
  };
}

function extractEventText(evt) {
  if (!evt || typeof evt !== "object") return "";
  const d = evt.data && typeof evt.data === "object" ? evt.data : evt;
  if (typeof d?.message?.text === "string" && d.message.text) return d.message.text;
  if (typeof d?.text === "string" && d.text) return d.text;
  if (typeof d?.delta === "string" && d.delta) return d.delta;
  if (typeof evt.text === "string" && evt.text) return evt.text;
  if (typeof evt.delta === "string" && evt.delta) return evt.delta;
  return "";
}

export async function dispatchAgentTurn({ text, actor, phone, timeoutMs = 120_000 }) {
  const { baseUrl, headers } = getGatewayConnection();
  const reply = await gwFetch("/api/host/agent", {
    method: "POST",
    body: JSON.stringify({
      text,
      repoId: `actor:${actor.actorId}`,
      actorId: actor.actorId,
      chatType: "private",
      trustTier: actor.trustTier || "private",
      sender: {
        id: phone,
        name: actor.name,
      },
    }),
  });

  if (reply?.error) {
    throw new Error(String(reply.error));
  }

  const turnId = reply?.turn || "";
  const conversationId = reply?.session || "";
  if (!turnId) {
    return typeof reply?.text === "string" && reply.text.trim()
      ? reply.text.trim()
      : "Done.";
  }

  const sseUrl = new URL("/api/host/events", baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  sseUrl.searchParams.set("turn", turnId);
  if (conversationId) sseUrl.searchParams.set("conversationId", conversationId);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let accumulated = "";
  let finalText = "";
  let errorMsg = "";
  let completed = false;

  try {
    const res = await fetch(sseUrl, {
      method: "GET",
      headers: { ...headers, accept: "text/event-stream" },
      signal: controller.signal,
    });
    if (res.ok && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!completed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sepIdx;
        while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          const dataLines = [];
          for (const line of frame.split(/\r?\n/)) {
            if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
          }
          if (dataLines.length === 0) continue;
          let evt;
          try {
            evt = JSON.parse(dataLines.join("\n"));
          } catch {
            continue;
          }
          const type = String(evt?.type || "").toLowerCase();
          if (type === "complete") {
            const authoritative = extractEventText(evt);
            finalText = authoritative || accumulated;
            completed = true;
            break;
          }
          if (type === "error") {
            errorMsg =
              String(evt?.data?.error || evt?.error || evt?.message || "").trim() ||
              "Agent turn failed before completion.";
            completed = true;
            break;
          }
          if (
            type === "text" ||
            type === "delta" ||
            type === "text.delta" ||
            type === "assistant.delta" ||
            type === "message"
          ) {
            const chunk = extractEventText(evt);
            if (chunk) accumulated += chunk;
          }
        }
      }
      try {
        await reader.cancel();
      } catch {
        // ignore cancel error
      }
    }
  } finally {
    clearTimeout(timer);
  }

  if (!completed) {
    try {
      const params = new URLSearchParams({ turn: turnId });
      if (conversationId) params.set("session", conversationId);
      const info = await gwFetch(`/api/host/agent?${params.toString()}`);
      if (typeof info?.text === "string" && info.text.trim()) {
        finalText = info.text.trim();
      } else if (info?.error) {
        errorMsg = String(info.error);
      }
    } catch {
      // ignore poll fallback error
    }
  }

  if (errorMsg && !finalText && !accumulated) {
    throw new Error(errorMsg);
  }
  return (finalText || accumulated || "Done.").trim();
}

// ---------- Outbound Provider Delivery ----------

export async function sendMetaWhatsappMessage({ to, text }) {
  const cfg = getProviderConfig();
  if (!cfg.meta.configured) {
    throw new Error("Meta WhatsApp Cloud API is not configured");
  }
  const normalizedTo = normalizeE164Phone(to);
  if (!normalizedTo) throw new Error(`Invalid WhatsApp recipient phone: ${to}`);

  const chunks = chunkWhatsappText(text, WA_MAX_CHARS);
  const results = [];
  const endpoint = `https://graph.facebook.com/${encodeURIComponent(cfg.meta.graphVersion)}/${encodeURIComponent(cfg.meta.phoneNumberId)}/messages`;

  for (const chunk of chunks) {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cfg.meta.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizedTo.replace(/^\+/, ""),
        type: "text",
        text: {
          preview_url: false,
          body: chunk,
        },
      }),
    });
    const rawText = await res.text();
    let json = null;
    try {
      json = rawText ? JSON.parse(rawText) : null;
    } catch {
      json = { raw: rawText };
    }
    if (!res.ok) {
      throw new Error(`Meta WhatsApp API ${res.status}: ${scrubErrorText(rawText)}`);
    }
    results.push(json);
  }
  return results;
}

export async function sendTwilioWhatsappMessage({ to, text }) {
  const cfg = getProviderConfig();
  if (!cfg.twilio.configured) {
    throw new Error("Twilio WhatsApp API is not configured");
  }
  const normalizedTo = normalizeE164Phone(to);
  if (!normalizedTo) throw new Error(`Invalid WhatsApp recipient phone: ${to}`);

  const chunks = chunkWhatsappText(text, WA_MAX_CHARS);
  const results = [];
  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.twilio.accountSid)}/Messages.json`;
  const basicAuth = Buffer.from(`${cfg.twilio.accountSid}:${cfg.twilio.authToken}`, "utf8").toString(
    "base64",
  );

  for (const chunk of chunks) {
    const form = new URLSearchParams({
      From: `whatsapp:${cfg.twilio.from}`,
      To: `whatsapp:${normalizedTo}`,
      Body: chunk,
    });
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Basic ${basicAuth}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    const rawText = await res.text();
    let json = null;
    try {
      json = rawText ? JSON.parse(rawText) : null;
    } catch {
      json = { raw: rawText };
    }
    if (!res.ok) {
      throw new Error(`Twilio WhatsApp API ${res.status}: ${scrubErrorText(rawText)}`);
    }
    results.push(json);
  }
  return results;
}

export async function sendVonageWhatsappMessage({ to, text }) {
  const cfg = getProviderConfig();
  if (!cfg.vonage.configured) {
    throw new Error("Vonage Messages API is not configured");
  }
  const normalizedTo = normalizeE164Phone(to);
  if (!normalizedTo) throw new Error(`Invalid WhatsApp recipient phone: ${to}`);

  const chunks = chunkWhatsappText(text, WA_MAX_CHARS);
  const results = [];
  const endpoint = cfg.vonage.sandbox
    ? "https://messages-sandbox.nexmo.com/v1/messages"
    : "https://api.nexmo.com/v1/messages";

  let authHeader;
  if (!cfg.vonage.sandbox && cfg.vonage.applicationId && cfg.vonage.privateKey) {
    const jwt = createVonageApplicationJwt({
      applicationId: cfg.vonage.applicationId,
      privateKey: cfg.vonage.privateKey,
    });
    authHeader = `Bearer ${jwt}`;
  } else {
    const basic = Buffer.from(`${cfg.vonage.apiKey}:${cfg.vonage.apiSecret}`, "utf8").toString(
      "base64",
    );
    authHeader = `Basic ${basic}`;
  }

  for (const chunk of chunks) {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: authHeader,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        from: cfg.vonage.from.replace(/^\+/, ""),
        to: normalizedTo.replace(/^\+/, ""),
        message_type: "text",
        text: chunk,
        channel: "whatsapp",
      }),
    });
    const rawText = await res.text();
    let json = null;
    try {
      json = rawText ? JSON.parse(rawText) : null;
    } catch {
      json = { raw: rawText };
    }
    if (!res.ok) {
      throw new Error(`Vonage Messages API ${res.status}: ${scrubErrorText(rawText)}`);
    }
    results.push(json);
  }
  return results;
}

export async function sendWhatsappMessage({ to, text, provider = "auto" }) {
  const cfg = getProviderConfig();
  const desired = String(provider || "auto").toLowerCase();
  const explicitEnv = String(process.env.WHATSAPP_PROVIDER || "auto").trim().toLowerCase();
  const effective = desired !== "auto" ? desired : explicitEnv;

  if (effective === "meta") {
    return sendMetaWhatsappMessage({ to, text });
  }
  if (effective === "twilio") {
    return sendTwilioWhatsappMessage({ to, text });
  }
  if (effective === "vonage") {
    return sendVonageWhatsappMessage({ to, text });
  }
  if (cfg.meta.configured) {
    return sendMetaWhatsappMessage({ to, text });
  }
  if (cfg.vonage.configured) {
    return sendVonageWhatsappMessage({ to, text });
  }
  if (cfg.twilio.configured) {
    return sendTwilioWhatsappMessage({ to, text });
  }
  throw new Error("No WhatsApp outbound provider configured");
}

// ---------- Core Multi-Actor Incoming Message Handler ----------

async function handleActorCommand({ text, actor, phone }) {
  // Admin Omnichannel Controls (/fleet ..., /brand ..., /admin)
  if (/^\/(?:fleet|brand|admin)(?:\s|$)/i.test(text)) {
    if (!isAdminActor(actor)) {
      return "Admin access required. Only workspace owners and fleet admins can run fleet or branding commands.";
    }
    const result = await callGatewayAdminCommand({
      commandText: text,
      actorId: actor.actorId,
      externalId: phone,
    });
    if (result.brandingChanged) {
      invalidateBrandingCache();
    }
    return result.text;
  }

  // /help
  if (/^\/help(?:\s|$)/i.test(text)) {
    const branding = await getLiveBranding();
    const greetingBlock = branding.channelGreeting ? `${branding.channelGreeting}\n\n` : "";
    const introLine =
      branding.assistantName &&
      branding.assistantName.toLowerCase() !== branding.companyName.toLowerCase()
        ? `Send any message to chat privately with ${branding.assistantName}.`
        : "Send any message to chat privately with your assistant.";
    const adminSection = isAdminActor(actor)
      ? `\n\nAdmin Omnichannel Commands:\n` +
        `- /admin - Open Fleet Admin controls\n` +
        `- /fleet status - Fleet health and active worker overview\n` +
        `- /fleet people - List workspace members and roles\n` +
        `- /fleet mint - Provision a new team member workspace\n` +
        `- /fleet invite - Generate a single-use onboarding invite link\n` +
        `- /fleet offboard - Revoke member access immediately\n` +
        `- /fleet cap - Configure spend cap\n` +
        `- /fleet spend - View live fleet spend\n` +
        `- /fleet approvals - Review pending approvals\n` +
        `- /brand - View current company branding\n` +
        `- /brand set <field> <value> - Update company branding live`
      : "";
    return (
      `${branding.companyName} WhatsApp Workspace (${actor.name})\n\n` +
      `${greetingBlock}${introLine}\n\n` +
      `Commands:\n` +
      `- /checkin <when> <what> - Schedule a proactive check-in (e.g. /checkin 2h Check client replies)\n` +
      `- /followups - View your upcoming scheduled check-ins\n` +
      `- /quiet <HH:MM-HH:MM|off> - Configure personal quiet hours\n` +
      `- /help - Show this help message` +
      adminSection
    );
  }

  // /checkin <when> <what>
  if (/^\/checkin(?:\s|$)/i.test(text)) {
    const rawArgs = text.replace(/^\/checkin\s*/i, "").trim();
    const parsed = parseCheckinCommandArgs(rawArgs);
    if (!parsed.ok) {
      return (
        `${parsed.error}\n\n` +
        `Examples:\n` +
        `- /checkin 2h Check client replies\n` +
        `- /checkin 16:00 Status update\n` +
        `- /checkin weekdays 09:00 Morning brief`
      );
    }
    const res = await gwFetch("/api/checkins", {
      method: "POST",
      body: JSON.stringify({
        ...parsed.payload,
        actorId: actor.actorId,
        channel: "whatsapp",
        channelTarget: phone,
      }),
    });
    const created = res?.checkin;
    const whenStr = created?.nextRunAt ? formatCheckinWhen(created.nextRunAt) : parsed.summaryLabel;
    const cadenceNote =
      created?.cadence && created.cadence !== "once"
        ? ` (${created.cron || created.cadence})`
        : "";
    return (
      `Check-in scheduled.\n` +
      `What: ${created?.title || parsed.payload.title}\n` +
      `When: ${whenStr}${cadenceNote}`
    );
  }

  // /followups
  if (/^\/followups(?:\s|$)/i.test(text)) {
    const res = await gwFetch(`/api/checkins?scope=all&actorId=${encodeURIComponent(actor.actorId)}`);
    const all = Array.isArray(res?.checkins) ? res.checkins : [];
    const upcoming = all.filter((c) => c && c.status !== "cancelled" && c.status !== "completed");
    const pq = res?.preferences?.personalQuietHours;
    const quietLine = pq?.enabled
      ? `Quiet hours: ${pq.start}-${pq.end}`
      : `Quiet hours: off`;

    if (upcoming.length === 0) {
      return (
        `Upcoming Follow-Ups\n` +
        `No scheduled check-ins right now.\n` +
        `${quietLine}\n\n` +
        `Try: /checkin 2h Check client replies`
      );
    }
    const lines = [`Upcoming Follow-Ups (${upcoming.length})`, quietLine, ""];
    for (const c of upcoming.slice(0, 15)) {
      const when = c.nextRunAt ? formatCheckinWhen(c.nextRunAt) : "unscheduled";
      const cadencePart =
        c.cadence && c.cadence !== "once" ? ` (${c.cron || c.cadence})` : "";
      lines.push(`- ${c.title} | ${when}${cadencePart}`);
    }
    return lines.join("\n");
  }

  // /quiet <HH:MM-HH:MM|off|on>
  if (/^\/quiet(?:\s|$)/i.test(text)) {
    const arg = text.replace(/^\/quiet\s*/i, "").trim().toLowerCase();
    if (!arg) {
      const res = await gwFetch(
        `/api/checkins/preferences?actorId=${encodeURIComponent(actor.actorId)}`,
      );
      const pq = res?.preferences?.personalQuietHours;
      const statusText = pq?.enabled ? `${pq.start}-${pq.end} (ON)` : "off";
      return (
        `Personal Quiet Hours: ${statusText}\n\n` +
        `Routine check-ins wait until quiet hours end; urgent blockers still break through.\n` +
        `Usage: /quiet 22:00-07:30 or /quiet off`
      );
    }
    let patch;
    if (arg === "off" || arg === "disable" || arg === "none") {
      patch = { actorId: actor.actorId, personalQuietHours: { enabled: false } };
    } else if (arg === "on" || arg === "default") {
      patch = { actorId: actor.actorId, personalQuietHours: { enabled: true } };
    } else {
      const m = /^([01]\d|2[0-3]):([0-5]\d)\s*[-–]\s*([01]\d|2[0-3]):([0-5]\d)$/.exec(arg);
      if (!m) {
        return `Usage: /quiet HH:MM-HH:MM (e.g. /quiet 22:00-07:30) or /quiet off`;
      }
      patch = {
        actorId: actor.actorId,
        personalQuietHours: {
          enabled: true,
          start: `${m[1]}:${m[2]}`,
          end: `${m[3]}:${m[4]}`,
        },
      };
    }
    const updated = await gwFetch("/api/checkins/preferences", {
      method: "PUT",
      body: JSON.stringify(patch),
    });
    const pq = updated?.preferences?.personalQuietHours;
    return pq?.enabled
      ? `Quiet hours updated to ${pq.start}-${pq.end}. Routine check-ins will hold until morning.`
      : `Personal quiet hours turned off.`;
  }

  return null;
}

export async function handleIncomingWhatsappMessage({
  phone,
  text,
  displayName = "",
  provider = "auto",
  sendReply = null,
}) {
  const normalizedPhone = normalizeE164Phone(phone);
  const cleanText = String(text || "").trim();
  if (!normalizedPhone || !cleanText) {
    return { handled: false, reason: "empty_or_invalid" };
  }

  const deliver = async (replyText) => {
    const chunks = chunkWhatsappText(replyText, WA_MAX_CHARS);
    if (typeof sendReply === "function") {
      await sendReply(replyText, chunks);
      return chunks;
    }
    await sendWhatsappMessage({ to: normalizedPhone, text: replyText, provider });
    return chunks;
  };

  // 1. Self-serve pairing runs BEFORE actor lookup so employees can pair in one tap
  const pairCode = parsePairCommand(cleanText);
  if (pairCode) {
    const { baseUrl, headers } = getGatewayConnection();
    const redeemUrl = new URL(
      "/api/host/channels/pair/redeem",
      baseUrl.endsWith("/") ? baseUrl : baseUrl + "/",
    );
    try {
      const res = await fetch(redeemUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          code: pairCode,
          channel: "whatsapp",
          externalId: normalizedPhone,
          displayName: String(displayName || "").trim() || normalizedPhone,
        }),
      });
      const rawBody = await res.text();
      let json = null;
      try {
        json = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        json = null;
      }

      if (res.ok && json?.ok && json?.actor) {
        const branding = await getLiveBranding();
        const actorName = String(json.actor.name || json.actor.actorId || "your account").trim();
        const assistantLine =
          branding.assistantName &&
          branding.assistantName.toLowerCase() !== branding.companyName.toLowerCase()
            ? `\nYour assistant ${branding.assistantName} is ready.`
            : "";
        const greetingLine = branding.channelGreeting ? `\n${branding.channelGreeting}` : "";
        const msg = `Connected! Your WhatsApp is now paired to ${actorName}'s private ${branding.companyName} workspace.${assistantLine}${greetingLine}`;
        await deliver(msg);
        return { handled: true, action: "paired", actorId: json.actor.actorId, replyText: msg };
      }

      const errMsg =
        (typeof json?.error === "string" && json.error.trim()) ||
        (res.status === 409
          ? "This WhatsApp number is already paired to another workspace account."
          : res.status === 410
            ? "This pairing code has expired or was already used."
            : "Invalid or expired pairing code.");
      const msg = `${errMsg}\n\nOpen Settings -> Channels -> Connect WhatsApp in your workspace for a fresh code.`;
      await deliver(msg);
      return { handled: true, action: "pair_failed", status: res.status, replyText: msg };
    } catch (err) {
      const msg = `Could not complete pairing right now: ${scrubErrorText(err?.message || err)}`;
      await deliver(msg);
      return { handled: true, action: "pair_error", replyText: msg };
    }
  }

  // 2. Live per-message actor lookup (0ms revocation, zero caching of revoked/unknown phones)
  const lookup = await resolveWhatsappActor(normalizedPhone);
  if (lookup.status === "revoked") {
    const branding = await getLiveBranding();
    const supportPart = branding.supportEmail ? ` (${branding.supportEmail})` : "";
    const msg =
      `Your ${branding.companyName} workspace access has been revoked. Contact your company admin${supportPart} if you need access restored.`;
    await deliver(msg);
    return { handled: true, action: "revoked", replyText: msg };
  }
  if (lookup.status === "unpaired") {
    const branding = await getLiveBranding();
    const isDefaultUnbranded = branding.companyName === "OmniSeed" && !branding.channelGreeting;
    const msg = isDefaultUnbranded
      ? "I don't recognize your WhatsApp number yet. Open your company workspace -> Settings -> Channels -> Connect WhatsApp to pair in one tap."
      : `${branding.channelGreeting ? `${branding.channelGreeting}\n\n` : ""}I don't recognize your WhatsApp number yet. Open your ${branding.companyName} workspace -> Settings -> Channels -> Connect WhatsApp to pair in one tap.`;
    await deliver(msg);
    return { handled: true, action: "unpaired", replyText: msg };
  }
  if (lookup.status !== "active" || !lookup.actor) {
    const msg = "Workspace is temporarily unavailable. Please try again in a moment.";
    await deliver(msg);
    return { handled: true, action: "lookup_error", replyText: msg };
  }

  const actor = lookup.actor;

  // 3. Lightweight commands (/checkin, /followups, /quiet, /help)
  try {
    const cmdReply = await handleActorCommand({ text: cleanText, actor, phone: normalizedPhone });
    if (cmdReply !== null) {
      await deliver(cmdReply);
      return { handled: true, action: "command", actorId: actor.actorId, replyText: cmdReply };
    }
  } catch (err) {
    const msg = `Command failed: ${scrubErrorText(err?.message || err)}`;
    await deliver(msg);
    return { handled: true, action: "command_error", actorId: actor.actorId, replyText: msg };
  }

  // 4. Dispatch private turn to shared omos Gateway
  try {
    const assistantReply = await dispatchAgentTurn({
      text: cleanText,
      actor,
      phone: normalizedPhone,
    });
    await deliver(assistantReply);
    return { handled: true, action: "agent", actorId: actor.actorId, replyText: assistantReply };
  } catch (err) {
    const msg = `Could not complete your request: ${scrubErrorText(err?.message || err)}`;
    await deliver(msg);
    return { handled: true, action: "agent_error", actorId: actor.actorId, replyText: msg };
  }
}

// ---------- Proactive Check-In Poller (Strict Per-Actor Isolation) ----------

export function formatWhatsappCheckinDelivery(delivery) {
  const items = Array.isArray(delivery?.items) ? delivery.items : [];
  const isUrgent = Boolean(delivery?.urgent);
  const isCompany = delivery?.scope === "company";
  const header = isUrgent
    ? "URGENT CHECK-IN"
    : items.length > 1
      ? `${items.length} Check-In Updates`
      : "Check-In";
  const scopeTag = isCompany ? " (Company Fleet)" : "";
  const lines = [`${header}${scopeTag}`, ""];

  if (items.length <= 1) {
    const item = items[0] || {};
    const title = String(item.title || delivery?.title || "Follow-up").trim();
    const summary =
      item.summary && String(item.summary).trim() !== title ? String(item.summary).trim() : "";
    lines.push(title);
    if (summary) lines.push(summary);
  } else {
    for (const item of items.slice(0, 8)) {
      const prefix = item.urgent ? "[URGENT] " : "- ";
      const title = String(item.title || "Follow-up").trim();
      const detail =
        item.summary && String(item.summary).trim() !== title
          ? `: ${String(item.summary).trim()}`
          : "";
      lines.push(`${prefix}${title}${detail}`);
    }
  }
  return lines.join("\n").trim();
}

function extractActorWhatsappPhone(actorRecord) {
  if (!actorRecord || typeof actorRecord !== "object") return "";
  if (actorRecord.channels?.whatsappId) {
    const norm = normalizeE164Phone(actorRecord.channels.whatsappId);
    if (norm) return norm;
  }
  if (Array.isArray(actorRecord.channelBindings)) {
    for (const b of actorRecord.channelBindings) {
      if (String(b?.channel || "").toLowerCase() === "whatsapp" && b?.externalId) {
        const norm = normalizeE164Phone(b.externalId);
        if (norm) return norm;
      }
    }
  }
  return "";
}

let checkinPollInFlight = false;

export async function pollWhatsappCheckinsOnce(options = {}) {
  if (checkinPollInFlight) return { delivered: 0, skipped: 0 };
  checkinPollInFlight = true;
  try {
    const res = await gwFetch("/api/checkins/deliveries?channel=whatsapp");
    const deliveries = Array.isArray(res?.deliveries) ? res.deliveries : [];
    if (deliveries.length === 0) return { delivered: 0, skipped: 0 };

    // Always fetch a fresh active actor directory per poll cycle so offboarded
    // actors never receive check-ins and targets never leak across users.
    const actorsRes = await gwFetch("/api/host/actors");
    const activePhoneByActor = new Map();
    for (const actor of actorsRes?.actors || []) {
      if (!actor?.actorId || String(actor.status || "").toLowerCase() !== "active") continue;
      const phone = extractActorWhatsappPhone(actor);
      if (phone) {
        activePhoneByActor.set(String(actor.actorId).trim(), phone);
      }
    }

    const sendFn = typeof options.sendMessage === "function" ? options.sendMessage : sendWhatsappMessage;
    let delivered = 0;
    let skipped = 0;

    for (const dlv of deliveries) {
      const actorId = String(dlv?.actorId || "").trim();
      if (!actorId) {
        skipped++;
        continue;
      }
      const boundPhone = activePhoneByActor.get(actorId) || "";
      if (!boundPhone) {
        // Actor is missing, revoked, or has no active WhatsApp binding -> never deliver
        skipped++;
        continue;
      }
      if (dlv.channelTarget) {
        const targetNorm = normalizeE164Phone(dlv.channelTarget);
        if (targetNorm && targetNorm !== boundPhone) {
          // Strict per-actor guard: refuse mismatched target to prevent cross-actor leakage
          skipped++;
          continue;
        }
      }

      const rendered = formatWhatsappCheckinDelivery(dlv);
      await sendFn({ to: boundPhone, text: rendered });
      await gwFetch(`/api/checkins/deliveries/${encodeURIComponent(dlv.id)}/ack`, {
        method: "POST",
        body: JSON.stringify({}),
      }).catch(() => {});
      delivered++;
    }

    return { delivered, skipped };
  } catch {
    return { delivered: 0, skipped: 0 };
  } finally {
    checkinPollInFlight = false;
  }
}

export function startWhatsappCheckinPoller(options = {}) {
  const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : 20_000;
  const timer = setInterval(() => {
    const cfg = getProviderConfig();
    if (!cfg.configured) return;
    pollWhatsappCheckinsOnce(options).catch(() => {});
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

// ---------- Webhook Payload Extraction ----------

export function extractMetaMessages(payload) {
  const out = [];
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change?.value;
      if (!value || typeof value !== "object") continue;

      const contactNames = new Map();
      for (const contact of Array.isArray(value.contacts) ? value.contacts : []) {
        const waId = normalizeE164Phone(contact?.wa_id);
        const name = String(contact?.profile?.name || "").trim();
        if (waId && name) contactNames.set(waId, name);
      }

      for (const msg of Array.isArray(value.messages) ? value.messages : []) {
        if (!msg || typeof msg !== "object") continue;
        const from = normalizeE164Phone(msg.from);
        if (!from) continue;

        let text = "";
        if (msg.type === "text" && typeof msg.text?.body === "string") {
          text = msg.text.body;
        } else if (msg.type === "button" && typeof msg.button?.text === "string") {
          text = msg.button.text;
        } else if (msg.type === "interactive") {
          text =
            msg.interactive?.button_reply?.title ||
            msg.interactive?.list_reply?.title ||
            "";
        }
        text = String(text || "").trim();
        if (!text) continue;

        out.push({
          id: typeof msg.id === "string" ? msg.id : "",
          phone: from,
          text,
          displayName: contactNames.get(from) || "",
        });
      }
    }
  }
  return out;
}

export function isVonagePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  if (Array.isArray(payload.entry)) return false;
  const channel = String(payload.channel || "").trim().toLowerCase();
  if (channel === "whatsapp" && (payload.from || payload.message_uuid)) {
    return true;
  }
  if (
    payload.from &&
    typeof payload.from === "object" &&
    (String(payload.from.type || "").toLowerCase() === "whatsapp" ||
      (payload.from.number && payload.message?.content))
  ) {
    return true;
  }
  return false;
}

export function extractVonageMessages(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];

  // Ignore non-WhatsApp channels if explicitly specified
  if (payload.channel && String(payload.channel).trim().toLowerCase() !== "whatsapp") {
    return [];
  }
  if (
    payload.from &&
    typeof payload.from === "object" &&
    payload.from.type &&
    String(payload.from.type).trim().toLowerCase() !== "whatsapp"
  ) {
    return [];
  }

  // v1 payload: { from: "447700900123", to, text, message_type, profile: { name }, message_uuid, channel: "whatsapp" }
  // legacy v0.1 payload: { from: { type: "whatsapp", number: "447700900123" }, message: { content: { type: "text", text } }, message_uuid }
  const rawFrom =
    typeof payload.from === "string" || typeof payload.from === "number"
      ? payload.from
      : payload.from?.number ?? "";
  const phone = normalizeE164Phone(rawFrom);
  if (!phone) return [];

  let text = "";
  if (typeof payload.text === "string" && payload.text.trim()) {
    text = payload.text;
  } else if (typeof payload.message?.content?.text === "string" && payload.message.content.text.trim()) {
    text = payload.message.content.text;
  } else if (typeof payload.reply?.title === "string" && payload.reply.title.trim()) {
    text = payload.reply.title;
  } else if (typeof payload.button?.text === "string" && payload.button.text.trim()) {
    text = payload.button.text;
  }
  text = String(text || "").trim();
  if (!text) return [];

  const displayName = String(
    payload.profile?.name || payload.from?.name || "",
  ).trim();
  const id = typeof payload.message_uuid === "string" ? payload.message_uuid.trim() : "";

  return [{ id, phone, text, displayName }];
}

// ---------- HTTP Webhook Server ----------

async function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error("Request body too large");
      err.status = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function sendJson(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function reconstructRequestUrl(req, configuredUrl = "") {
  if (configuredUrl) return configuredUrl;
  const proto = String(req.headers?.["x-forwarded-proto"] || "https")
    .split(",")[0]
    .trim();
  const host = String(req.headers?.["x-forwarded-host"] || req.headers?.host || "localhost")
    .split(",")[0]
    .trim();
  return `${proto}://${host}${req.url || "/"}`;
}

export function createWhatsappHandler(options = {}) {
  const awaitWebhook = Boolean(options.awaitWebhook);
  const seenMessageIds = new Set();
  const pendingTasks = new Set();

  function markSeen(id) {
    if (!id) return false;
    if (seenMessageIds.has(id)) return true;
    seenMessageIds.add(id);
    if (seenMessageIds.size > MAX_SEEN_IDS) {
      const first = seenMessageIds.values().next().value;
      seenMessageIds.delete(first);
    }
    return false;
  }

  function trackTask(promise) {
    pendingTasks.add(promise);
    promise.finally(() => pendingTasks.delete(promise));
    return promise;
  }

  async function handler(req, res) {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      const method = String(req.method || "GET").toUpperCase();
      const cfg = getProviderConfig();

      // 1. Health check
      if (url.pathname === "/health" && (method === "GET" || method === "HEAD")) {
        sendJson(res, 200, {
          ok: true,
          provider: cfg.provider,
          configured: cfg.configured,
          enabled: cfg.enabled,
        });
        return;
      }

      // 2. Meta WhatsApp Cloud API verification challenge
      if (url.pathname === "/webhook/whatsapp" && method === "GET") {
        const mode = url.searchParams.get("hub.mode") || "";
        const verifyToken = url.searchParams.get("hub.verify_token") || "";
        const challenge = url.searchParams.get("hub.challenge") || "";
        if (
          mode === "subscribe" &&
          cfg.meta.verifyToken &&
          timingSafeEqualSecret(verifyToken, cfg.meta.verifyToken)
        ) {
          res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(challenge);
          return;
        }
        res.writeHead(403, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end("Forbidden");
        return;
      }

      // 3. Meta WhatsApp Cloud API inbound messages (with Vonage Messages API auto-detect)
      if (url.pathname === "/webhook/whatsapp" && method === "POST") {
        const rawBuf = await readRawBody(req);
        const metaSigHeader = String(req.headers?.["x-hub-signature-256"] || "");

        let payload;
        try {
          payload = rawBuf.length ? JSON.parse(rawBuf.toString("utf8")) : {};
        } catch {
          sendJson(res, 400, { ok: false, error: "Malformed JSON payload" });
          return;
        }

        const detectedVonage = !metaSigHeader && isVonagePayload(payload);
        if (detectedVonage) {
          if (cfg.vonage.signatureSecret) {
            const authHeader = String(req.headers?.authorization || "");
            if (!verifyVonageSignature(authHeader, rawBuf, cfg.vonage.signatureSecret)) {
              sendJson(res, 401, { ok: false, error: "Invalid Vonage signature" });
              return;
            }
          }
          const messages = extractVonageMessages(payload);
          const tasks = [];
          for (const msg of messages) {
            if (msg.id && markSeen(`vonage:${msg.id}`)) continue;
            const p = trackTask(
              handleIncomingWhatsappMessage({
                phone: msg.phone,
                text: msg.text,
                displayName: msg.displayName,
                provider: "vonage",
              }).catch((err) => {
                console.error("Vonage WhatsApp handler error:", scrubErrorText(err?.message || err));
              }),
            );
            tasks.push(p);
          }
          if (awaitWebhook) {
            await Promise.all(tasks);
          }
          sendJson(res, 200, { ok: true, received: tasks.length });
          return;
        }

        if (cfg.meta.appSecret) {
          if (!verifyMetaSignature(rawBuf, metaSigHeader, cfg.meta.appSecret)) {
            sendJson(res, 401, { ok: false, error: "Invalid webhook signature" });
            return;
          }
        }

        const messages = extractMetaMessages(payload);
        const tasks = [];
        for (const msg of messages) {
          if (msg.id && markSeen(`meta:${msg.id}`)) continue;
          const p = trackTask(
            handleIncomingWhatsappMessage({
              phone: msg.phone,
              text: msg.text,
              displayName: msg.displayName,
              provider: "meta",
            }).catch((err) => {
              console.error("Meta WhatsApp handler error:", scrubErrorText(err?.message || err));
            }),
          );
          tasks.push(p);
        }

        if (awaitWebhook) {
          await Promise.all(tasks);
        }
        sendJson(res, 200, { ok: true, received: tasks.length });
        return;
      }

      // 3b. Vonage Messages API dedicated webhook
      if (url.pathname === "/webhook/whatsapp/vonage" && method === "POST") {
        const rawBuf = await readRawBody(req);
        if (cfg.vonage.signatureSecret) {
          const authHeader = String(req.headers?.authorization || "");
          if (!verifyVonageSignature(authHeader, rawBuf, cfg.vonage.signatureSecret)) {
            sendJson(res, 401, { ok: false, error: "Invalid Vonage signature" });
            return;
          }
        }

        let payload;
        try {
          payload = rawBuf.length ? JSON.parse(rawBuf.toString("utf8")) : {};
        } catch {
          sendJson(res, 400, { ok: false, error: "Malformed JSON payload" });
          return;
        }

        const messages = extractVonageMessages(payload);
        const tasks = [];
        for (const msg of messages) {
          if (msg.id && markSeen(`vonage:${msg.id}`)) continue;
          const p = trackTask(
            handleIncomingWhatsappMessage({
              phone: msg.phone,
              text: msg.text,
              displayName: msg.displayName,
              provider: "vonage",
            }).catch((err) => {
              console.error("Vonage WhatsApp handler error:", scrubErrorText(err?.message || err));
            }),
          );
          tasks.push(p);
        }

        if (awaitWebhook) {
          await Promise.all(tasks);
        }
        sendJson(res, 200, { ok: true, received: tasks.length });
        return;
      }

      // 4. Twilio WhatsApp webhook (form-urlencoded)
      if (url.pathname === "/webhook/whatsapp/twilio" && method === "POST") {
        const rawBuf = await readRawBody(req);
        const rawStr = rawBuf.toString("utf8");
        const searchParams = new URLSearchParams(rawStr);
        const params = {};
        for (const [k, v] of searchParams.entries()) {
          params[k] = v;
        }

        if (cfg.twilio.authToken) {
          const sigHeader = String(req.headers?.["x-twilio-signature"] || "");
          const fullUrl = reconstructRequestUrl(req, cfg.twilio.webhookUrl);
          if (!verifyTwilioSignature(fullUrl, params, sigHeader, cfg.twilio.authToken)) {
            sendJson(res, 403, { ok: false, error: "Invalid Twilio signature" });
            return;
          }
        }

        const fromPhone = normalizeE164Phone(params.From || "");
        const bodyText = String(params.Body || "").trim();
        const profileName = String(params.ProfileName || "").trim();
        const messageSid = String(params.MessageSid || "").trim();

        if (!fromPhone || !bodyText || (messageSid && markSeen(`twilio:${messageSid}`))) {
          res.writeHead(200, {
            "content-type": "application/xml; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(buildTwimlResponse([]));
          return;
        }

        // If Twilio REST API is configured, deliver asynchronously via REST API
        // (supports multi-chunk replies and avoids Twilio 15s webhook timeout).
        // Otherwise reply inline via TwiML XML.
        if (cfg.twilio.configured) {
          const task = trackTask(
            handleIncomingWhatsappMessage({
              phone: fromPhone,
              text: bodyText,
              displayName: profileName,
              provider: "twilio",
            }).catch((err) => {
              console.error("Twilio WhatsApp handler error:", scrubErrorText(err?.message || err));
            }),
          );
          if (awaitWebhook) {
            await task;
          }
          res.writeHead(200, {
            "content-type": "application/xml; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(buildTwimlResponse([]));
          return;
        }

        const collectedChunks = [];
        await handleIncomingWhatsappMessage({
          phone: fromPhone,
          text: bodyText,
          displayName: profileName,
          provider: "twilio",
          sendReply: async (_full, chunks) => {
            collectedChunks.push(...chunks);
          },
        });
        res.writeHead(200, {
          "content-type": "application/xml; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(buildTwimlResponse(collectedChunks));
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not Found" });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        error: status >= 500 ? "Internal server error" : err.message,
      });
    }
  }

  handler.waitForIdle = async () => {
    while (pendingTasks.size > 0) {
      await Promise.allSettled(Array.from(pendingTasks));
    }
  };
  handler.clearSeenForTests = () => seenMessageIds.clear();

  return handler;
}

export function createWhatsappServer(options = {}) {
  const handler = createWhatsappHandler(options);
  const server = http.createServer(handler);
  server.waitForIdle = handler.waitForIdle;
  server.clearSeenForTests = handler.clearSeenForTests;
  return server;
}

function resolveListenPort(raw, fallback = 3250) {
  const str = String(raw ?? "").trim();
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    if (num > 0 && num < 65536) return num;
  }
  return fallback;
}

function main() {
  const port = resolveListenPort(process.env.WHATSAPP_BOT_PORT, 3250);
  const cfg = getProviderConfig();
  const server = createWhatsappServer({ awaitWebhook: false });
  server.listen(port, "0.0.0.0", () => {
    console.log(
      `OmniSeed WhatsApp adapter listening on 0.0.0.0:${port} (provider=${cfg.provider}, configured=${cfg.configured})`,
    );
  });
  startWhatsappCheckinPoller();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
