#!/usr/bin/env node
"use strict";

try {
  require("node:dns").setDefaultResultOrder("ipv4first");
} catch {}

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");

const STATE_DIR =
  process.env.STATE_DIR ||
  path.join(
    process.env.XDG_STATE_HOME || path.join(process.env.HOME || "/home/coder", ".local/state"),
    "opencode"
  );
const SERVICE_JSON = path.join(STATE_DIR, "service.json");
const BOT_STATE_FILE = path.join(STATE_DIR, "telegram-bot-state.json");
const BOT_ENV_FILE = path.join(STATE_DIR, "telegram.env");
const DEFAULT_DIR =
  process.env.OMOS_DEFAULT_DIR || process.env.OPENCODE_DEFAULT_DIR || "/data/workspace";

// Optional local fallback env file (for non-Docker runs)
function loadEnvFile() {
  if (!fs.existsSync(BOT_ENV_FILE)) return;
  const lines = fs.readFileSync(BOT_ENV_FILE, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
    }
  }
}
loadEnvFile();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const TG_MAX_CHARS = 4096;

function parseAllowedUserIds(raw) {
  if (!raw) return [];
  return String(raw)
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

function parseAllowedGroupIds(raw) {
  if (!raw) return [];
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^-?\d+$/.test(s));
}

const GROUP_TRUST_MODES = ["owner_only", "shared", "guest"];

function normalizeGroupTrustMode(raw, fallback = "owner_only") {
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (GROUP_TRUST_MODES.includes(clean)) return clean;
  }
  return GROUP_TRUST_MODES.includes(fallback) ? fallback : "owner_only";
}

function getDefaultGroupTrustMode() {
  return normalizeGroupTrustMode(
    process.env.TELEGRAM_DEFAULT_GROUP_TRUST_MODE,
    "owner_only"
  );
}

const defaultShowToolTraces = process.env.TELEGRAM_SHOW_TOOL_TRACES === "1";

let botIdentity = { id: null, username: null };

function setBotIdentity(me) {
  botIdentity = {
    id: me && me.id !== undefined && me.id !== null ? Number(me.id) : null,
    username:
      me && typeof me.username === "string" && me.username.trim()
        ? me.username.trim().replace(/^@+/, "")
        : null,
  };
  return botIdentity;
}

function getBotIdentity() {
  return { ...botIdentity };
}

function loadState() {
  const envAllowed = parseAllowedUserIds(process.env.TELEGRAM_ALLOWED_USER_ID);
  const envAllowedGroups = parseAllowedGroupIds(process.env.TELEGRAM_ALLOWED_GROUP_IDS);
  try {
    const parsed = JSON.parse(fs.readFileSync(BOT_STATE_FILE, "utf8"));
    const mergedAllowed = Array.from(
      new Set([...(Array.isArray(parsed.allowedUserIds) ? parsed.allowedUserIds : []), ...envAllowed])
    );
    const mergedAllowedGroups = Array.from(
      new Set([
        ...(Array.isArray(parsed.allowedGroupIds) ? parsed.allowedGroupIds.map((g) => String(g)) : []),
        ...envAllowedGroups,
      ])
    );
    return {
      allowedUserIds: mergedAllowed,
      allowedGroupIds: mergedAllowedGroups,
      dmUsers:
        parsed.dmUsers && typeof parsed.dmUsers === "object" && !Array.isArray(parsed.dmUsers)
          ? parsed.dmUsers
          : {},
      groupTrustMode:
        parsed.groupTrustMode && typeof parsed.groupTrustMode === "object"
          ? parsed.groupTrustMode
          : {},
      branchTopics:
        parsed.branchTopics && typeof parsed.branchTopics === "object" ? parsed.branchTopics : {},
      branchTopicByBranch:
        parsed.branchTopicByBranch && typeof parsed.branchTopicByBranch === "object"
          ? parsed.branchTopicByBranch
          : {},
      activeSessionByScope: parsed.activeSessionByScope || {},
      sessionByMessage: parsed.sessionByMessage || {},
      turnByMessage: parsed.turnByMessage || {},
      directoryByChat: parsed.directoryByChat || {},
      prefsByChat: parsed.prefsByChat || {},
      showToolTracesByScope:
        parsed.showToolTracesByScope && typeof parsed.showToolTracesByScope === "object"
          ? parsed.showToolTracesByScope
          : {},
      neoAuthEpoch: Number.isFinite(parsed.neoAuthEpoch) ? parsed.neoAuthEpoch : 1,
    };
  } catch {
    return {
      allowedUserIds: envAllowed,
      allowedGroupIds: envAllowedGroups,
      dmUsers: {}, // key: `${userId}` -> { tier: "guest" | "shared", name, username, approvedAt, approvedBy }
      groupTrustMode: {}, // key: `${chatId}` -> "owner_only" | "shared" | "guest"
      branchTopics: {}, // key: `${chatId}:${threadId}` -> { repoId, branch, branchTitle }
      branchTopicByBranch: {}, // key: `${repoId}::${branch}` -> threadId
      activeSessionByScope: {}, // key: `${chatId}:${threadId||0}` -> sessionID
      sessionByMessage: {}, // key: `${chatId}:${messageId}` -> sessionID
      turnByMessage: {}, // key: `${chatId}:${messageId}` -> { turnId, branch, branchTitle, repoId, sessionID }
      directoryByChat: {}, // key: `${chatId}` -> directory
      prefsByChat: {}, // key: `${chatId}` -> { thinking: bool, mode: 'cli'|'clean'|'verbose' }
      showToolTracesByScope: {}, // key: `${chatId}` -> boolean (defaults to defaultShowToolTraces)
      neoAuthEpoch: 1,
    };
  }
}

function saveState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(BOT_STATE_FILE, JSON.stringify(state, null, 2));
}

const state = loadState();

function getGroupTrustMode(chatId) {
  const key = String(chatId);
  if (state.groupTrustMode && Object.hasOwn(state.groupTrustMode, key)) {
    return normalizeGroupTrustMode(state.groupTrustMode[key], getDefaultGroupTrustMode());
  }
  if (Array.isArray(state.allowedGroupIds) && state.allowedGroupIds.includes(key)) {
    return "shared";
  }
  return getDefaultGroupTrustMode();
}

function setGroupTrustMode(chatId, mode) {
  const key = String(chatId);
  const norm = normalizeGroupTrustMode(mode, "owner_only");
  if (!state.groupTrustMode || typeof state.groupTrustMode !== "object") {
    state.groupTrustMode = {};
  }
  state.groupTrustMode[key] = norm;
  if (!Array.isArray(state.allowedGroupIds)) state.allowedGroupIds = [];
  if ((norm === "shared" || norm === "guest") && !state.allowedGroupIds.includes(key)) {
    state.allowedGroupIds.push(key);
  }
  saveState(state);
  return norm;
}

function resolveGroupTurnTrust({
  isGroup = false,
  isOwner = false,
  isFleetMember = false,
  multiActorMode = false,
  groupAuthorized = false,
  groupTrustMode = "owner_only",
} = {}) {
  if (!isGroup) {
    return { allowed: true, trustTier: "private" };
  }
  const mode = normalizeGroupTrustMode(groupTrustMode, "owner_only");
  if (isOwner) {
    return { allowed: true, trustTier: "shared" };
  }
  if (!groupAuthorized || mode === "owner_only") {
    return { allowed: false, reason: "owner_only" };
  }
  if (isFleetMember) {
    return { allowed: true, trustTier: "shared" };
  }
  if (mode === "guest") {
    return { allowed: true, trustTier: "untrusted", untrustedMode: "chat" };
  }
  if (multiActorMode) {
    return { allowed: true, trustTier: "untrusted", untrustedMode: "chat" };
  }
  return { allowed: true, trustTier: "shared" };
}

const DM_USER_TIERS = ["guest", "shared"];
const DM_ACCESS_COOLDOWN_MS = 5 * 60 * 1000;
const dmAccessRequests = new Map(); // String(targetUserId) -> { userId, chatId, name, username, sampleText, requestedAt, notifiedAt }

function getDmUserAccess(userId) {
  if (userId === undefined || userId === null) return null;
  const key = String(userId);
  if (!state.dmUsers || typeof state.dmUsers !== "object") return null;
  const entry = state.dmUsers[key];
  if (!entry || typeof entry !== "object") return null;
  if (entry.tier !== "guest" && entry.tier !== "shared") return null;
  return entry;
}

function setDmUserAccess(userId, tier, meta = {}) {
  const normTier = typeof tier === "string" ? tier.trim().toLowerCase() : "";
  if (!DM_USER_TIERS.includes(normTier)) {
    throw new Error(`Invalid DM user tier: ${tier}. Must be "guest" or "shared".`);
  }
  const key = String(userId);
  if (!state.dmUsers || typeof state.dmUsers !== "object") {
    state.dmUsers = {};
  }
  const prev =
    state.dmUsers[key] && typeof state.dmUsers[key] === "object"
      ? state.dmUsers[key]
      : {};
  const record = {
    tier: normTier,
    name: meta.name !== undefined ? meta.name : prev.name || null,
    username: meta.username !== undefined ? meta.username : prev.username || null,
    approvedAt: meta.approvedAt || new Date().toISOString(),
    approvedBy: meta.approvedBy !== undefined ? meta.approvedBy : prev.approvedBy || null,
  };
  state.dmUsers[key] = record;
  saveState(state);
  return record;
}

function revokeDmUserAccess(userId) {
  const key = String(userId);
  if (
    !state.dmUsers ||
    typeof state.dmUsers !== "object" ||
    !Object.hasOwn(state.dmUsers, key)
  ) {
    return false;
  }
  delete state.dmUsers[key];
  saveState(state);
  return true;
}

// ---------- Multi-Actor Channel Pairing & Fleet Actor Resolution ----------

const FLEET_ACTOR_CACHE_TTL_MS = 15 * 1000; // 15s positive-only cache (never caches null/revoked)
const FLEET_ACTOR_CACHE_MAX_ENTRIES = 10000;
const fleetActorCache = new Map(); // String(userId) -> { actor, expiresAt }

function parsePairCommand(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  // 1. /start[@bot] pair_<CODE> or pair-<CODE>
  let m = /^\/start(?:@[A-Za-z0-9_]+)?\s+pair[_-]([A-Za-z0-9]{4,32})$/i.exec(trimmed);
  if (m) return m[1].toUpperCase();
  // 2. /pair[@bot] <CODE>
  m = /^\/pair(?:@[A-Za-z0-9_]+)?\s+([A-Za-z0-9]{4,32})$/i.exec(trimmed);
  if (m) return m[1].toUpperCase();
  // 3. PAIR <CODE> or PAIR-<CODE>
  m = /^pair(?:[-\s]+)([A-Za-z0-9]{4,32})$/i.exec(trimmed);
  if (m) return m[1].toUpperCase();
  return null;
}

function clearFleetActorCacheForTests(userId) {
  if (userId !== undefined && userId !== null) {
    fleetActorCache.delete(String(userId));
  } else {
    fleetActorCache.clear();
  }
  actorTelegramDirectoryCache = { at: 0, byActorId: new Map() };
}

async function resolveFleetActorForTelegramUser(userId, { forceRefresh = false } = {}) {
  if (userId === undefined || userId === null) return null;
  const key = String(userId).trim();
  if (!key) return null;
  const now = Date.now();
  if (!forceRefresh) {
    const cached = fleetActorCache.get(key);
    if (cached && now < cached.expiresAt) {
      return cached.actor;
    }
    if (cached) fleetActorCache.delete(key);
  } else {
    fleetActorCache.delete(key);
  }

  const { baseUrl, headers } = getGatewayConnection();
  const pathname = `/api/host/actors/by-channel/telegram/${encodeURIComponent(key)}`;
  const targetUrl = new URL(pathname, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  try {
    const res = await fetch(targetUrl, {
      method: "GET",
      headers,
    });
    if (!res.ok) {
      fleetActorCache.delete(key);
      return null;
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    const raw = json?.actor && typeof json.actor === "object" ? json.actor : null;
    if (!raw || !raw.actorId || String(raw.status || "").toLowerCase() !== "active") {
      fleetActorCache.delete(key);
      return null;
    }
    const rawCaps =
      raw.allowedCapabilities ??
      raw.grant?.allowedCapabilities ??
      raw.capabilities ??
      null;
    const allowedCapabilities =
      rawCaps === "*"
        ? ["*"]
        : Array.isArray(rawCaps)
          ? rawCaps
              .map((c) => (typeof c === "string" ? c.trim() : ""))
              .filter(Boolean)
          : [];
    const actor = {
      actorId: String(raw.actorId).trim(),
      name: String(raw.name || raw.actorId).trim(),
      role: String(raw.role || "member").trim(),
      fleetRole: String(raw.fleetRole || raw.role || "member").trim(),
      trustTier: String(raw.trustTier || "private").trim(),
      allowedCapabilities,
      status: "active",
    };
    if (fleetActorCache.size >= FLEET_ACTOR_CACHE_MAX_ENTRIES) {
      for (const [k, entry] of fleetActorCache.entries()) {
        if (entry.expiresAt <= now) fleetActorCache.delete(k);
      }
      if (fleetActorCache.size >= FLEET_ACTOR_CACHE_MAX_ENTRIES) {
        const firstKey = fleetActorCache.keys().next().value;
        fleetActorCache.delete(firstKey);
      }
    }
    fleetActorCache.set(key, {
      actor,
      expiresAt: now + FLEET_ACTOR_CACHE_TTL_MS,
    });
    return actor;
  } catch {
    fleetActorCache.delete(key);
    return null;
  }
}

function getChatPrefs(chatId) {
  const key = String(chatId);
  const p = state.prefsByChat[key] || {};
  return {
    thinking: typeof p.thinking === "boolean" ? p.thinking : false, // CLI default: hidden unless /thinking on
    mode: p.mode === "clean" || p.mode === "verbose" ? p.mode : "cli",
  };
}

function setChatPrefs(chatId, patch) {
  const key = String(chatId);
  state.prefsByChat[key] = { ...getChatPrefs(chatId), ...patch };
  saveState(state);
  return state.prefsByChat[key];
}

function isToolTracesEnabled(chatId) {
  if (chatId !== undefined && chatId !== null) {
    const key = String(chatId);
    if (
      state.showToolTracesByScope &&
      typeof state.showToolTracesByScope === "object" &&
      Object.hasOwn(state.showToolTracesByScope, key) &&
      typeof state.showToolTracesByScope[key] === "boolean"
    ) {
      return state.showToolTracesByScope[key];
    }
  }
  return process.env.TELEGRAM_SHOW_TOOL_TRACES !== undefined
    ? process.env.TELEGRAM_SHOW_TOOL_TRACES === "1"
    : defaultShowToolTraces;
}

function setToolTracesEnabled(chatId, enabled) {
  const key = String(chatId);
  if (!state.showToolTracesByScope || typeof state.showToolTracesByScope !== "object") {
    state.showToolTracesByScope = {};
  }
  state.showToolTracesByScope[key] = Boolean(enabled);
  saveState(state);
  return state.showToolTracesByScope[key];
}

// Runtime registries for active runs, SSE routing, and short callback tokens (Telegram 64-byte limit)
const activeRunsBySession = new Map(); // sessionID -> run context
const childToParentSession = new Map(); // childSessionID -> parentSessionID
const scopeBySession = new Map(); // sessionID -> { chatId, threadId, userId? }
const lastDeliveredMsgIdBySession = new Map(); // sessionID -> last delivered message ID
const callbackCache = new Map(); // shortKey -> payload
const pendingFormsByMsg = new Map(); // `${chatId}:${msgId}` -> form context
let callbackSeq = 1;

function setChildParentMapping(childSessionID, parentSessionID) {
  if (!childSessionID || !parentSessionID || childSessionID === parentSessionID) return;
  childToParentSession.set(childSessionID, parentSessionID);
  if (childToParentSession.size > 500) {
    const firstKey = childToParentSession.keys().next().value;
    childToParentSession.delete(firstKey);
  }
}

function putCallbackPayload(payload) {
  const id = (callbackSeq++).toString(36);
  callbackCache.set(id, payload);
  if (callbackCache.size > 1000) {
    const firstKey = callbackCache.keys().next().value;
    callbackCache.delete(firstKey);
  }
  return id;
}

function getCallbackPayload(id) {
  return callbackCache.get(id) || null;
}

// ---------- omos gateway connection -------------------------------------------
// The standalone omos gateway is the single driver behind this channel
// adapter. Every request authenticates with a bearer token. The helpers below
// keep the OpenCode-shaped surface the rest of this bot was built around;
// `ocFetch` maps those calls onto the channel-agnostic gateway contract.

let gatewayTokenWarned = false;
function getGatewayConnection() {
  const baseUrl = process.env.OMOS_GATEWAY_URL || "http://gateway:3220";
  const token = process.env.OMOS_GATEWAY_TOKEN || "";
  if (!token && !gatewayTokenWarned) {
    gatewayTokenWarned = true;
    console.error("Warning: OMOS_GATEWAY_TOKEN is not set; gateway calls will be unauthenticated.");
  }
  return {
    baseUrl,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  };
}

// Compatibility alias used by the internal media-URL helper below.
function getOpenCodeConnection() {
  const { baseUrl, headers } = getGatewayConnection();
  return { baseUrl, headers };
}

async function gwFetch(pathname, options = {}) {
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
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`Gateway API ${res.status} ${pathname}: ${text.slice(0, 300)}`);
  }
  return json;
}

// ---------- Live Parametrised Company Branding & Admin Command Bridge ----------

const BRANDING_CACHE_TTL_MS = 30 * 1000; // 30s in-memory TTL cache
const BRANDING_FETCH_TIMEOUT_MS = 2500;
const BRANDING_LOGO_MAX_BYTES = 256 * 1024;
const BRANDING_ALLOWED_LOGO_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

let brandingCache = { value: null, expiresAt: 0 };

function getDefaultBranding() {
  const companyName = String(process.env.OMOS_COMPANY_NAME || "OmniSeed").trim() || "OmniSeed";
  const assistantName =
    String(process.env.OMOS_ASSISTANT_NAME || companyName || "OmniSeed").trim() || "OmniSeed";
  const accentColor = "#1e4d3a";
  const surfaceColor = "#f8f7f4";
  return {
    companyName,
    assistantName,
    tagline: "",
    logoUrl: "",
    faviconUrl: "",
    accentColor,
    surfaceColor,
    welcomeHeadline: "",
    welcomeSubtext: "",
    channelGreeting: "",
    supportEmail: "",
    updatedAt: null,
    updatedBy: null,
    cssVars: deriveBrandCssVars(accentColor, surfaceColor),
  };
}

function sanitizeHexColor(raw, fallback) {
  const s = String(raw || "").trim();
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(s)) {
    return s.toLowerCase();
  }
  return fallback;
}

function hexToRgb(hex) {
  const clean = String(hex || "").replace(/^#/, "");
  if (clean.length === 3) {
    return {
      r: parseInt(clean[0] + clean[0], 16),
      g: parseInt(clean[1] + clean[1], 16),
      b: parseInt(clean[2] + clean[2], 16),
    };
  }
  if (clean.length === 6) {
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16),
    };
  }
  return { r: 30, g: 77, b: 58 };
}

function rgbToHex(r, g, b) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return (
    "#" +
    [clamp(r), clamp(g), clamp(b)]
      .map((v) => v.toString(16).padStart(2, "0"))
      .join("")
  );
}

function deriveBrandCssVars(accentColor, surfaceColor, rawVars = {}) {
  const accent = sanitizeHexColor(accentColor, "#1e4d3a");
  const surface = sanitizeHexColor(surfaceColor, "#f8f7f4");
  const { r, g, b } = hexToRgb(accent);
  const hoverFallback = rgbToHex(r * 0.82, g * 0.82, b * 0.82);
  const softFallback = rgbToHex(r + (255 - r) * 0.88, g + (255 - g) * 0.88, b + (255 - b) * 0.88);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  const fgFallback = luminance > 0.62 ? "#111827" : "#ffffff";

  const src = rawVars && typeof rawVars === "object" ? rawVars : {};
  return {
    "--brand-accent": sanitizeHexColor(src["--brand-accent"], accent),
    "--brand-accent-hover": sanitizeHexColor(src["--brand-accent-hover"], hoverFallback),
    "--brand-accent-soft": sanitizeHexColor(src["--brand-accent-soft"], softFallback),
    "--brand-accent-fg": sanitizeHexColor(src["--brand-accent-fg"], fgFallback),
    "--brand-surface": sanitizeHexColor(src["--brand-surface"], surface),
  };
}

function sanitizeBrandingLogoUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return "";
  if (/[\r\n\0"'<>\\]/.test(trimmed)) return "";
  if (trimmed.startsWith("/api/branding/logo")) {
    if (trimmed.startsWith("//")) return "";
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    // ignore invalid URL
  }
  return "";
}

function sanitizeSupportEmail(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().slice(0, 160);
  if (!trimmed) return "";
  if (/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(trimmed)) {
    return trimmed;
  }
  return "";
}

function normalizeBrandingResponse(json) {
  const defaults = getDefaultBranding();
  const raw = json?.branding && typeof json.branding === "object" ? json.branding : json;
  if (!raw || typeof raw !== "object") return defaults;

  const companyName = String(raw.companyName || defaults.companyName).trim().slice(0, 80) || defaults.companyName;
  const assistantName =
    String(raw.assistantName || raw.companyName || defaults.assistantName).trim().slice(0, 80) ||
    defaults.assistantName;
  const accentColor = sanitizeHexColor(raw.accentColor, defaults.accentColor);
  const surfaceColor = sanitizeHexColor(raw.surfaceColor, defaults.surfaceColor);

  return {
    companyName,
    assistantName,
    tagline: String(raw.tagline || "").trim().slice(0, 160),
    logoUrl: sanitizeBrandingLogoUrl(raw.logoUrl),
    faviconUrl: sanitizeBrandingLogoUrl(raw.faviconUrl),
    accentColor,
    surfaceColor,
    welcomeHeadline: String(raw.welcomeHeadline || "").trim().slice(0, 160),
    welcomeSubtext: String(raw.welcomeSubtext || "").trim().slice(0, 280),
    channelGreeting: String(raw.channelGreeting || "").trim().slice(0, 400),
    supportEmail: sanitizeSupportEmail(raw.supportEmail),
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || null,
    cssVars: deriveBrandCssVars(accentColor, surfaceColor, json?.cssVars),
  };
}

function invalidateBrandingCache() {
  brandingCache = { value: null, expiresAt: 0 };
}

async function getLiveBranding({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && brandingCache.value && now < brandingCache.expiresAt) {
    return {
      ...brandingCache.value,
      cssVars: { ...brandingCache.value.cssVars },
    };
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
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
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
    return {
      ...normalized,
      cssVars: { ...normalized.cssVars },
    };
  } catch {
    return getDefaultBranding();
  } finally {
    clearTimeout(timer);
  }
}

function isTelegramFleetAdmin(userId, fleetActor = null) {
  if (state.allowedUserIds.includes(userId)) return true;
  if (!fleetActor || typeof fleetActor !== "object") return false;
  const status = String(fleetActor.status || "active").trim().toLowerCase();
  if (status !== "active") return false;
  const role = String(fleetActor.fleetRole || "").trim().toLowerCase();
  return role === "owner" || role === "admin";
}

async function callGatewayAdminCommand({ commandText, actorId, channel = "telegram", externalId }) {
  const { baseUrl, headers } = getGatewayConnection();
  const targetUrl = new URL(
    "/api/host/admin-command",
    baseUrl.endsWith("/") ? baseUrl : baseUrl + "/"
  );
  const res = await fetch(targetUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      commandText: String(commandText || "").trim(),
      actorId: String(actorId || "").trim(),
      channel,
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
    (ok ? "Command completed." : `Admin command failed (HTTP ${res.status}).`);
  return {
    ok,
    status: json.status || res.status,
    text,
    data: json.data,
    brandingChanged: Boolean(json.brandingChanged),
    error: json.error,
  };
}

async function uploadGatewayBrandingLogo({ dataBase64, mimeType, actorId, channel = "telegram" }) {
  const { baseUrl, headers } = getGatewayConnection();
  const targetUrl = new URL(
    "/api/host/branding/logo",
    baseUrl.endsWith("/") ? baseUrl : baseUrl + "/"
  );
  const res = await fetch(targetUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      dataBase64,
      mimeType,
      actorId: String(actorId || "").trim(),
      channel,
    }),
  });
  const rawText = await res.text();
  let json = null;
  try {
    json = rawText ? JSON.parse(rawText) : null;
  } catch {
    json = null;
  }
  if (!res.ok || !json?.ok) {
    const detail =
      (typeof json?.error === "string" && json.error.trim()) ||
      (typeof json?.text === "string" && json.text.trim()) ||
      `HTTP ${res.status}`;
    return { ok: false, status: res.status, error: detail };
  }
  return {
    ok: true,
    status: res.status,
    branding: json.branding || null,
  };
}

// ---------- Vault Broker & Android Phone Bridge clients -----------------------
// Both services live strictly on the internal sandbox network with Bearer auth.
// Zero secrets ever enter Telegram chat or the LLM context.

function resolveMenuButtonPublicUrl(env = process.env) {
  const candidates = [
    env?.OMOS_PUBLIC_URL,
    env?.OPENCODE_PUBLIC_URL,
    env?.PUBLIC_HOST,
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const raw = typeof candidates[i] === "string" ? candidates[i].trim() : "";
    if (!raw) continue;
    const normalized =
      i === 2 && !/^https?:\/\//i.test(raw) ? `https://${raw}` : raw;
    try {
      const parsed = new URL(normalized);
      if (parsed.protocol !== "https:" || !parsed.hostname) continue;
      return parsed.toString().replace(/\/+$/, "");
    } catch {
      continue;
    }
  }
  return "";
}

function buildChatMenuButtonPayload({ env = process.env, branding = null } = {}) {
  const mode = String(env?.TELEGRAM_MENU_BUTTON_MODE || "")
    .trim()
    .toLowerCase();
  if (mode === "commands") return null;
  const publicUrl = resolveMenuButtonPublicUrl(env);
  if (!publicUrl) return null;
  const rawShortName =
    typeof branding?.shortName === "string" ? branding.shortName.trim() : "";
  const rawCompanyName =
    typeof branding?.companyName === "string" ? branding.companyName.trim() : "";
  const candidateBrand =
    rawShortName ||
    (rawCompanyName && rawCompanyName !== "OmniSeed" ? rawCompanyName : "");
  const text =
    candidateBrand && candidateBrand.length <= 20 ? candidateBrand : "Open App";
  return {
    menu_button: {
      type: "web_app",
      text,
      web_app: { url: publicUrl },
    },
  };
}

function getPublicOrigin() {
  const host = (process.env.PUBLIC_HOST || "").trim();
  if (host) {
    return /^https?:\/\//i.test(host) ? host.replace(/\/+$/, "") : `https://${host.replace(/\/+$/, "")}`;
  }
  for (const candidate of [
    process.env.OMOS_PUBLIC_URL,
    process.env.OPENCODE_PUBLIC_URL,
    process.env.NEO_PUBLIC_URL,
  ]) {
    if (!candidate) continue;
    try {
      return new URL(candidate).origin;
    } catch {
      // ignore invalid URL
    }
  }
  return "";
}

function getVaultConnection() {
  const baseUrl = (process.env.VAULT_BROKER_URL || "http://vault-broker:3230").trim();
  const token = (process.env.VAULT_BROKER_TOKEN || "").trim();
  return {
    baseUrl,
    token,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  };
}

async function vaultFetch(pathname, options = {}) {
  const { baseUrl, token, headers } = getVaultConnection();
  if (!token) {
    throw new Error("VAULT_BROKER_TOKEN is not configured");
  }
  const url = new URL(pathname, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  const res = await fetch(url, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const detail = json?.error || text.slice(0, 200);
    throw new Error(`Vault API ${res.status}: ${detail}`);
  }
  return json;
}

function getPhoneConnection() {
  const baseUrl = (process.env.ANDROID_BRIDGE_URL || "http://android-bridge:3240").trim();
  const token = (process.env.ANDROID_BRIDGE_TOKEN || "").trim();
  return {
    baseUrl,
    token,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  };
}

async function phoneFetch(pathname, options = {}) {
  const { baseUrl, token, headers } = getPhoneConnection();
  if (!token) {
    throw new Error("ANDROID_BRIDGE_TOKEN is not configured");
  }
  const url = new URL(pathname, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  const res = await fetch(url, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const detail = json?.error || text.slice(0, 200);
    throw new Error(`Phone API ${res.status}: ${detail}`);
  }
  return json;
}

function buildVaultHandlesHtml(handles) {
  const list = Array.isArray(handles) ? handles : [];
  if (list.length === 0) {
    return (
      `🔐 <b>Zero-Exposure Vault</b>\n\n` +
      `No saved login handles yet.\n` +
      `Use <code>/vault add [site]</code> or tap below to seal a credential over a single-use HTTPS card (never paste passwords into chat).`
    );
  }
  const lines = list.slice(0, 30).map((h) => {
    const site = escapeHtml(h.site || "unknown");
    const id = escapeHtml(h.id || "");
    const user = h.username ? ` · <code>${escapeHtml(h.username)}</code>` : "";
    const totp = h.hasTotp ? " · 🔑 TOTP" : "";
    const policy = escapeHtml(h.policy || "require_approval");
    return `• <b>${site}</b>${user}${totp}\n  <code>${id}</code> · <i>${policy}</i>`;
  });
  const extra = list.length > 30 ? `\n\n<i>Showing 30 of ${list.length} handles.</i>` : "";
  return (
    `🔐 <b>Zero-Exposure Vault</b> (${list.length} saved)\n\n` +
    lines.join("\n") +
    extra +
    `\n\n<i>Only opaque handle metadata is shown; secrets stay encrypted inside vault-broker.</i>`
  );
}

async function sendVaultMenu(chatId, threadId) {
  const resp = await vaultFetch("/v1/handles", { method: "GET" });
  const handles = Array.isArray(resp?.handles) ? resp.handles : [];
  const text = buildVaultHandlesHtml(handles);
  await tgSendHtmlSafe({
    chat_id: chatId,
    ...(threadId ? { message_thread_id: threadId } : {}),
    text,
    reply_markup: {
      inline_keyboard: [
        [{ text: "➕ Add Login (Secure Card)", callback_data: "vault:card:" }],
      ],
    },
  });
}

async function mintAndSendVaultCard(chatId, threadId, site = "") {
  const cleanSite = String(site || "").trim().slice(0, 128);
  const created = await vaultFetch("/v1/cards", {
    method: "POST",
    body: JSON.stringify(cleanSite ? { site: cleanSite, notify: false } : { notify: false }),
  });
  const origin = getPublicOrigin();
  const cardUrl =
    created?.cardUrl ||
    (origin && created?.cardPath ? `${origin}${created.cardPath}` : "");
  if (!cardUrl) {
    throw new Error("Could not build public Vault Card URL (check PUBLIC_HOST)");
  }
  const siteLine = cleanSite ? ` for <code>${escapeHtml(cleanSite)}</code>` : "";
  await tgSendHtmlSafe({
    chat_id: chatId,
    ...(threadId ? { message_thread_id: threadId } : {}),
    text:
      `🔐 <b>Secure Vault Card</b>${siteLine}\n\n` +
      `Open the single-use 15-minute HTTPS card below to save your sign-in details directly into the vault.\n` +
      `<i>Never paste passwords or TOTP seeds into Telegram chat.</i>\n\n` +
      `<a href="${escapeHtml(cardUrl)}">${escapeHtml(cardUrl)}</a>`,
    reply_markup: {
      inline_keyboard: [
        [{ text: "🔐 Open Secure Vault Card", url: cardUrl }],
      ],
    },
  });
  return { cardUrl, expiresAt: created?.expiresAt };
}

function formatByteSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

async function sendPhoneViewer(chatId, threadId, { editMessageId = null } = {}) {
  const health = await phoneFetch("/health", { method: "GET" });
  const session = await phoneFetch("/v1/phone/sessions", {
    method: "POST",
    body: JSON.stringify({ ttlSeconds: 600 }),
  });
  const [appsResp, pendingResp] = await Promise.all([
    phoneFetch("/v1/phone/apps", { method: "GET" }).catch(() => null),
    phoneFetch("/v1/phone/install-requests?status=pending_approval", { method: "GET" }).catch(
      () => null,
    ),
  ]);
  const origin = getPublicOrigin();
  const viewerUrl =
    origin && session?.viewerPath ? `${origin}${session.viewerPath}` : "";
  if (!viewerUrl) {
    throw new Error("Could not build public Android screen URL (check PUBLIC_HOST)");
  }
  const statusBadge = health?.connected ? "🟢 Connected" : "🟡 Booting / Connecting";
  const apps = Array.isArray(appsResp?.packages) ? appsResp.packages : null;
  const pending = Array.isArray(pendingResp?.requests)
    ? pendingResp.requests.filter((r) => r && r.status === "pending_approval")
    : [];

  const lines = [
    `📱 <b>Android Phone Bridge</b> (${statusBadge})`,
    "",
  ];
  if (apps !== null) {
    lines.push(`📦 <b>Installed Apps:</b> ${apps.length}`);
  }
  if (pending.length > 0) {
    lines.push(`⏳ <b>Pending Install Approvals:</b> ${pending.length}`);
    for (const req of pending.slice(0, 5)) {
      const label = escapeHtml(req.label || req.packageName || req.host || "APK");
      const host = escapeHtml(req.host || "");
      const id = escapeHtml(req.requestId || "");
      lines.push(`• <b>${label}</b> from <code>${host}</code> (<code>${id}</code>)`);
    }
  }
  lines.push(
    "",
    `Owner-only interactive screen link (expires in 10 minutes). Use <code>/phone install &lt;https-url&gt; [name]</code> to queue an APK install.`,
  );

  const inline_keyboard = [
    [
      { text: "📱 Open Live Android Screen", url: viewerUrl },
      { text: "📦 Installed Apps", callback_data: "phone:apps" },
    ],
  ];
  for (const req of pending.slice(0, 5)) {
    const shortLabel = String(req.label || req.host || "APK").slice(0, 22);
    inline_keyboard.push([
      {
        text: `✅ Approve Install: ${shortLabel}`,
        callback_data: `phone:install_approve:${req.requestId}`,
      },
      {
        text: "❌ Reject",
        callback_data: `phone:install_reject:${req.requestId}`,
      },
    ]);
  }

  const payload = {
    chat_id: chatId,
    text: lines.join("\n"),
    reply_markup: { inline_keyboard },
  };
  if (editMessageId) {
    try {
      await tgEditHtmlSafe({ ...payload, message_id: editMessageId });
    } catch {
      await tgSendHtmlSafe({
        ...payload,
        ...(threadId ? { message_thread_id: threadId } : {}),
      });
    }
  } else {
    await tgSendHtmlSafe({
      ...payload,
      ...(threadId ? { message_thread_id: threadId } : {}),
    });
  }
  return {
    viewerUrl,
    connected: Boolean(health?.connected),
    expiresAt: session?.expiresAt,
    appsCount: apps ? apps.length : null,
    pendingCount: pending.length,
  };
}

async function sendPhoneAppsList(chatId, threadId, { editMessageId = null } = {}) {
  const [resp, session] = await Promise.all([
    phoneFetch("/v1/phone/apps", { method: "GET" }),
    phoneFetch("/v1/phone/sessions", {
      method: "POST",
      body: JSON.stringify({ ttlSeconds: 600 }),
    }).catch(() => null),
  ]);
  const packages = Array.isArray(resp?.packages) ? resp.packages : [];
  let text;
  if (packages.length === 0) {
    text =
      `📦 <b>Installed Android Apps</b> (0)\n\n` +
      `No third-party apps installed yet.\n` +
      `Use <code>/phone install &lt;https-url&gt; [name]</code> to request an owner-approved APK install.`;
  } else {
    const listed = packages
      .slice(0, 50)
      .map((pkg) => `• <code>${escapeHtml(pkg)}</code>`)
      .join("\n");
    const extra =
      packages.length > 50 ? `\n\n<i>Showing 50 of ${packages.length} packages.</i>` : "";
    text = `📦 <b>Installed Android Apps</b> (${packages.length})\n\n${listed}${extra}`;
  }
  const origin = getPublicOrigin();
  const viewerUrl =
    origin && session?.viewerPath ? `${origin}${session.viewerPath}` : "";
  const openBtn = viewerUrl
    ? { text: "📱 Open Live Android Screen", url: viewerUrl }
    : { text: "📱 Open Live Android Screen", callback_data: "phone:open" };
  const payload = {
    chat_id: chatId,
    text,
    reply_markup: {
      inline_keyboard: [[openBtn, { text: "⬅️ Back", callback_data: "phone:open" }]],
    },
  };
  if (editMessageId) {
    try {
      await tgEditHtmlSafe({ ...payload, message_id: editMessageId });
    } catch {
      await tgSendHtmlSafe({
        ...payload,
        ...(threadId ? { message_thread_id: threadId } : {}),
      });
    }
  } else {
    await tgSendHtmlSafe({
      ...payload,
      ...(threadId ? { message_thread_id: threadId } : {}),
    });
  }
  return { packages, viewerUrl };
}

async function createAndSendPhoneInstallConfirmation(
  chatId,
  threadId,
  { url, label = "", requestedBy = "" } = {},
) {
  const payload = {
    url: String(url || "").trim(),
    ...(label ? { label: String(label).trim() } : {}),
    ...(requestedBy ? { requestedBy: String(requestedBy).trim() } : {}),
  };
  const created = await phoneFetch("/v1/phone/install-requests", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  const reqId = created?.requestId;
  if (!reqId) {
    throw new Error("Android Bridge did not return a requestId");
  }
  const safeLabel = escapeHtml(created.label || "APK");
  const safeHost = escapeHtml(created.host || "");
  const safeUrl = escapeHtml(created.url || payload.url);
  const safeId = escapeHtml(reqId);
  const text =
    `📦 <b>Confirm Android App Install</b>\n\n` +
    `<b>App:</b> ${safeLabel}\n` +
    `<b>Host:</b> <code>${safeHost}</code>\n` +
    `<b>URL:</b> <code>${safeUrl}</code>\n` +
    `<b>Request:</b> <code>${safeId}</code>\n\n` +
    `<i>Nothing has been downloaded or installed yet. Owner approval expires in 5 minutes.</i>`;

  await tgSendHtmlSafe({
    chat_id: chatId,
    ...(threadId ? { message_thread_id: threadId } : {}),
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ Approve Install", callback_data: `phone:install_approve:${reqId}` },
          { text: "❌ Reject", callback_data: `phone:install_reject:${reqId}` },
        ],
      ],
    },
  });
  return created;
}

// The standalone gateway exposes no session-list / message endpoints, so this
// channel adapter owns transcript bookkeeping and persists it on the shared
// volume. It translates that state back into the OpenCode shapes the renderer
// and the live-preview code already understand.
const REGISTRY_FILE = path.join(STATE_DIR, "gateway-sessions.json");
function loadRegistry() {
  try {
    const parsed = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8"));
    return { sessions: parsed.sessions || {}, transcripts: parsed.transcripts || {}, seq: parsed.seq || 0 };
  } catch {
    return { sessions: {}, transcripts: {}, seq: 0 };
  }
}
const registry = loadRegistry();
function saveRegistry() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(REGISTRY_FILE, JSON.stringify(registry));
  } catch (e) {
    console.error("Failed to persist gateway registry:", e.message);
  }
}
const activeTurnBySession = new Map(); // sessionID -> native turn id
const turnDoneResolvers = new Map(); // turn id -> resolver
const pendingGatewayInputs = new Map(); // `${sessionID}:${requestId}` -> request
const handledGatewayInputs = new Set(); // requestId keys already surfaced in Telegram
let ensureEventStream = () => {}; // installed by startEventStream()

function newSessionId() {
  return crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex");
}
function transcript(sessionID) {
  if (!registry.transcripts[sessionID]) registry.transcripts[sessionID] = [];
  return registry.transcripts[sessionID];
}
function pushMessage(sessionID, msg) {
  const arr = transcript(sessionID);
  registry.seq = (registry.seq || 0) + 1;
  arr.push({ ...msg, id: msg.id || `${sessionID}-m${registry.seq}` });
  if (arr.length > 200) arr.splice(0, arr.length - 200);
  saveRegistry();
}

// A Telegram conversation owns a local registry id, but the native omos engine
// only accepts session ids it created. The real id is carried on SSE `session`
// and `complete` envelopes (`data.conversationId`). Cache it per local session
// so subsequent prompts stay in the same native conversation instead of being
// rejected with `SessionNotFound`.
function getRealSessionId(sessionID) {
  const value = registry.sessions[sessionID]?.realSessionId;
  return typeof value === "string" && value.length ? value : null;
}
function rememberRealSessionId(sessionID, candidate) {
  if (
    !candidate ||
    !registry.sessions[sessionID] ||
    candidate === sessionID ||
    registry.sessions[sessionID].realSessionId === candidate
  ) {
    return;
  }
  registry.sessions[sessionID].realSessionId = candidate;
  saveRegistry();
}
function findGatewayInput(sessionID, key) {
  for (const [k, req] of pendingGatewayInputs.entries()) {
    if (k.startsWith(sessionID + ":") && (String(req.key) === String(key) || String(req.requestId) === String(key))) {
      return req;
    }
  }
  return null;
}
function toOpenCodeMessages(sessionID) {
  return transcript(sessionID)
    .map((m) => ({
      id: m.id,
      type: m.role === "user" ? "user" : "assistant",
      role: m.role,
      time: { created: m.createdAt || Date.now() },
      content: m.content || [],
    }))
    .reverse();
}

async function waitForTurn(sessionID, turnId) {
  if (!turnId) return;
  await new Promise((resolve) => {
    let done = false;
    const started = Date.now();
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      clearTimeout(hardStop);
      const stream = sessionStreams.get(sessionID);
      if (stream && (!stream.turnId || stream.turnId === turnId)) {
        stream.completed = true;
        stream.aborted = true;
        sessionStreams.delete(sessionID);
      }
      const fn = turnDoneResolvers.get(turnId);
      if (fn) turnDoneResolvers.delete(turnId);
      resolve();
    };
    turnDoneResolvers.set(turnId, finish);
    const timer = setInterval(async () => {
      try {
        const params = new URLSearchParams({ turn: turnId });
        const realId = getRealSessionId(sessionID);
        if (realId) params.set("session", realId);
        const info = await gwFetch(`/api/host/agent?${params.toString()}`);
        // Poll the exact turn/session as a safety net. SSE `complete`/`error`
        // remains authoritative while running/waiting.
        if (!info) return;
        if (info.session) rememberRealSessionId(sessionID, info.session);
        const status = info.status;
        const terminal = status && status !== "running" && status !== "waiting";
        if (terminal && Date.now() - started > 8000) {
          const directRun = activeRunsBySession.get(sessionID);
          if (typeof info.text === "string" && info.text.length) {
            foldGatewayText(sessionID, info.text, directRun, { full: true });
          }
          if ((status === "failed" || info.error) && directRun && !directRun.turnError) {
            directRun.turnError =
              typeof info.error === "string" && info.error.trim()
                ? info.error.trim()
                : "Turn failed before completion.";
          }
          finish();
        }
      } catch {}
    }, 2000);
    timer.unref?.();
    const hardStop = setTimeout(finish, 15 * 60 * 1000);
    hardStop.unref?.();
  });
}

async function ocFetch(pathname, options = {}) {
  const method = (options.method || "GET").toUpperCase();
  let m;

  // Session list (local registry). The gateway has no child-session concept in
  // this adapter, so parentID queries return no children.
  if (pathname.startsWith("/api/session?") && method === "GET") {
    const query = new URL(pathname, "http://gateway.local").searchParams;
    if (query.has("parentID") && query.get("parentID") !== "null") return { data: [] };
    const sessions = Object.values(registry.sessions).sort(
      (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)
    );
    return {
      data: sessions.map((s) => ({
        id: s.id,
        title: s.title || "Conversation",
        location: { directory: s.directory || DEFAULT_DIR },
        time: { created: s.createdAt || Date.now(), updated: s.updatedAt || 0 },
      })),
    };
  }

  // Create session (local; the native session is created on first prompt).
  if (pathname === "/api/session" && method === "POST") {
    let body = {};
    try { body = JSON.parse(options.body || "{}"); } catch {}
    const id = newSessionId();
    const directory = body.location?.directory || DEFAULT_DIR;
    const session = {
      id,
      title: body.title || "New conversation",
      directory,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    registry.sessions[id] = session;
    transcript(id);
    saveRegistry();
    return { data: session };
  }

  // Session info.
  if ((m = pathname.match(/^\/api\/session\/([^/?]+)$/)) && method === "GET") {
    const id = decodeURIComponent(m[1]);
    const s = registry.sessions[id] || { id, directory: DEFAULT_DIR, title: "Conversation" };
    const run = activeRunsBySession.get(id);
    let status = "idle";
    try {
      const info = await gwFetch("/api/host/agent");
      if (info?.session === id) status = info.status || "idle";
    } catch {}
    return {
      data: {
        id,
        title: s.title || "Conversation",
        location: { directory: s.directory || DEFAULT_DIR },
        time: {
          created: s.createdAt || Date.now(),
          updated: s.updatedAt || Date.now(),
          busy: run ? Date.now() : 0,
          idle: run ? 0 : Date.now(),
        },
        model: { providerID: "omos", id: "fx" },
        tokens: {},
        cost: 0,
        status,
      },
    };
  }

  // Turn messages (from the locally accumulated transcript).
  if ((m = pathname.match(/^\/api\/session\/([^/?]+)\/message\b/)) && method === "GET") {
    const id = decodeURIComponent(m[1]);
    const url = new URL(pathname, "http://gateway.local");
    const limit = Number(url.searchParams.get("limit") || 50);
    const local = toOpenCodeMessages(id);
    if (local.length) return { data: local.slice(0, limit), cursor: { next: null } };
    // No locally accumulated turn yet (e.g. an anchor lookup before the first
    // prompt, or a channel adapter with an external transcript provider).
    try {
      return await gwFetch(pathname, options);
    } catch {
      return { data: [], cursor: { next: null } };
    }
  }

  // Prompt -> gateway agent turn.
  if ((m = pathname.match(/^\/api\/session\/([^/?]+)\/prompt$/)) && method === "POST") {
    const id = decodeURIComponent(m[1]);
    let body = {};
    try { body = JSON.parse(options.body || "{}"); } catch {}
    const text = String(body.text || "").trim();
    pushMessage(id, { role: "user", createdAt: Date.now(), content: [{ type: "text", text }] });
    if (registry.sessions[id]) { registry.sessions[id].updatedAt = Date.now(); saveRegistry(); }

    // The native omos engine only accepts session ids it created itself. Our
    // registry id is a synthetic UUID; sending it to /api/host/agent makes the
    // native emit `SessionNotFound` with no text and no `complete` event, which
    // is why replies collapsed to "Done.". Use the real native session id we
    // learned from the SSE `session`/`complete` envelope; on the first turn
    // omit `session` so the native creates one for us.
    const realSessionId = getRealSessionId(id);
    const images = [];
    if (Array.isArray(body.files) && body.files.length > 0) {
      const uploadDir = path.join(DEFAULT_DIR, ".telegram-uploads");
      try { fs.mkdirSync(uploadDir, { recursive: true }); } catch {}
      for (const file of body.files.slice(0, 5)) {
        const uri = String(file?.uri || "");
        const match = uri.match(/^data:image\/([a-z0-9+.-]+);base64,(.+)$/i);
        if (match) {
          const ext = match[1].toLowerCase() === "jpeg" ? "jpg" : match[1].toLowerCase().replace(/[^a-z0-9]/g, "");
          const dest = path.join(uploadDir, `${crypto.randomUUID()}.${ext || "jpg"}`);
          try {
            fs.writeFileSync(dest, Buffer.from(match[2], "base64"));
            images.push(dest);
          } catch {}
        } else if (path.isAbsolute(uri) && fs.existsSync(uri)) {
          images.push(uri);
        }
      }
    }
    const useRepoRouting = Boolean(body.repoId || body.replyToTurnId || body.branch);
    const reply = await gwFetch("/api/host/agent", {
      method: "POST",
      body: JSON.stringify({
        text,
        ...(useRepoRouting
          ? {
              ...(body.repoId ? { repoId: body.repoId } : {}),
              ...(body.replyToTurnId ? { replyToTurnId: body.replyToTurnId } : {}),
              ...(body.branch ? { branch: body.branch } : {}),
            }
          : realSessionId
            ? { session: realSessionId }
            : {}),
        ...(body.sender ? { sender: body.sender } : {}),
        ...(body.actorId ? { actorId: body.actorId } : {}),
        ...(body.chatType ? { chatType: body.chatType } : {}),
        ...(body.trustTier ? { trustTier: body.trustTier } : {}),
        ...(body.untrustedMode ? { untrustedMode: body.untrustedMode } : {}),
        ...(body.groupSpeaker ? { groupSpeaker: body.groupSpeaker } : {}),
        ...(body.groupScope ? { groupScope: body.groupScope } : {}),
        sourceChannel: "telegram",
        ...(images.length ? { images } : {}),
      }),
    });
    if (reply?.error) {
      console.error("Gateway agent turn error:", reply.error);
    }
    if (reply?.session) {
      rememberRealSessionId(id, reply.session);
    }
    if (reply?.turn) {
      activeTurnBySession.set(id, reply.turn);
      const curRun = activeRunsBySession.get(id);
      if (curRun) {
        curRun.turnId = reply.turn;
        if (reply.branch) curRun.branch = reply.branch;
        if (reply.branchTitle) curRun.branchTitle = reply.branchTitle;
        if (reply.repoId) curRun.repoId = reply.repoId;
        if (reply.trustTier) curRun.trustTier = reply.trustTier;
      }
      // Subscribe by turn id: it identifies this turn even on the first prompt
      // where the native session id is not known until the SSE `session` event.
      // Re-subscribe for every new turn so deltas stream into the status message.
      ensureEventStream(id, reply.turn);
    }
    return reply;
  }

  // Experimental wait -> resolve when the gateway turn finishes.
  if ((m = pathname.match(/^\/api\/experimental\/session\/([^/?]+)\/wait$/)) && method === "POST") {
    const id = decodeURIComponent(m[1]);
    await waitForTurn(id, activeTurnBySession.get(id));
    return {};
  }

  // Permission reply -> gateway input (approval).
  if ((m = pathname.match(/^\/api\/session\/([^/?]+)\/permission\/([^/?]+)\/reply$/)) && method === "POST") {
    const id = decodeURIComponent(m[1]);
    const requestId = decodeURIComponent(m[2]);
    let body = {};
    try { body = JSON.parse(options.body || "{}"); } catch {}
    const optionId = body.decision === "reject" ? "deny" : "approve";
    const realSessionId = getRealSessionId(id) || id;
    const turn = activeTurnBySession.get(id) || undefined;
    await gwFetch("/api/host/input", {
      method: "POST",
      body: JSON.stringify({ session: realSessionId, turn, requestId, optionId }),
    }).catch(() => {});
    return {};
  }

  // Form reply -> gateway input (question/approval).
  if ((m = pathname.match(/^\/api\/session\/([^/?]+)\/form\/([^/?]+)\/reply$/)) && method === "POST") {
    const id = decodeURIComponent(m[1]);
    let body = {};
    try { body = JSON.parse(options.body || "{}"); } catch {}
    const answer = body.answer || {};
    const key = Object.keys(answer)[0];
    const req = findGatewayInput(id, key);
      const value = answer[key];
      if (req) {
        const rawStr = Array.isArray(value) ? "" : String(value);
        const cleanStr = rawStr.trim().replace(/[.!?]+$/, "").trim().toLowerCase();
        const optionId = Array.isArray(value)
          ? undefined
          : req.options?.find(
              (o) =>
                o.label === rawStr ||
                String(o.label || "").trim().toLowerCase() === cleanStr ||
                String(o.id || "").trim().toLowerCase() === cleanStr
            )?.id;
        const text = Array.isArray(value) ? value.join(", ") : String(value);
      const realSessionId = getRealSessionId(id) || id;
      const turn = req.turnId || activeTurnBySession.get(id) || undefined;
      await gwFetch("/api/host/input", {
        method: "POST",
        body: JSON.stringify({
          session: realSessionId,
          turn,
          requestId: req.requestId,
          ...(optionId ? { optionId } : { text }),
        }),
      }).catch(() => {});
    }
    return {};
  }

  // Gateway contract has no model/agent/compact endpoints: graceful no-ops.
  if (/^\/api\/session\/[^/?]+\/(model|agent|compact)$/.test(pathname)) return {};
  if ((m = pathname.match(/^\/api\/session\/([^/?]+)\/diff$/))) return { data: [] };

  // Stop -> gateway cancel.
  if ((m = pathname.match(/^\/api\/session\/([^/?]+)\/interrupt$/)) && method === "POST") {
    const id = decodeURIComponent(m[1]);
    const realSessionId = getRealSessionId(id) || id;
    const turn = activeTurnBySession.get(id) || undefined;
    await gwFetch("/api/host/cancel", {
      method: "POST",
      body: JSON.stringify({ session: realSessionId, turn }),
    }).catch(() => {});
    return {};
  }

  if (pathname === "/api/model" || pathname === "/api/agent") return { data: [] };
  if (pathname.startsWith("/api/experimental/media/")) {
    throw new Error("Media proxy is not exposed by the gateway channel");
  }
  return gwFetch(pathname, options);
}

async function tgCall(method, body = {}) {
  const res = await fetch(`${TG_API}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram ${method} failed: ${data.description || JSON.stringify(data)}`);
  }
  return data.result;
}

function htmlToPlainText(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote|a|tg-spoiler|span)(?:\s[^>]*)?>/gi, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function downgradeWebAppMarkup(replyMarkup) {
  if (!replyMarkup?.inline_keyboard) return replyMarkup;
  return {
    ...replyMarkup,
    inline_keyboard: replyMarkup.inline_keyboard.map((row) =>
      row.map((btn) => (btn.web_app?.url ? { text: btn.text, url: btn.web_app.url } : btn))
    ),
  };
}

async function tgSendHtmlSafe(params) {
  const body = {
    disable_web_page_preview: true,
    link_preview_options: { is_disabled: true },
    ...params,
    parse_mode: "HTML",
  };
  try {
    return await tgCall("sendMessage", body);
  } catch (err) {
    if (/BUTTON_TYPE_INVALID|web_app/i.test(err.message) && body.reply_markup) {
      return await tgSendHtmlSafe({
        ...params,
        reply_markup: downgradeWebAppMarkup(body.reply_markup),
      });
    }
    if (/parse entities|can't find end of the entity|unsupported start tag/i.test(err.message)) {
      const plain = htmlToPlainText(params.text).slice(0, TG_MAX_CHARS - 16);
      const fallbackParams = { ...body, text: plain };
      delete fallbackParams.parse_mode;
      return await tgCall("sendMessage", fallbackParams);
    }
    throw err;
  }
}

async function tgEditHtmlSafe(params) {
  const body = {
    disable_web_page_preview: true,
    link_preview_options: { is_disabled: true },
    ...params,
    parse_mode: "HTML",
  };
  try {
    return await tgCall("editMessageText", body);
  } catch (err) {
    if (/message is not modified/i.test(err.message)) {
      return null;
    }
    if (/BUTTON_TYPE_INVALID|web_app/i.test(err.message) && body.reply_markup) {
      return await tgEditHtmlSafe({
        ...params,
        reply_markup: downgradeWebAppMarkup(body.reply_markup),
      });
    }
    if (/parse entities|can't find end of the entity|unsupported start tag/i.test(err.message)) {
      const plain = htmlToPlainText(params.text).slice(0, TG_MAX_CHARS - 16);
      const fallbackParams = { ...body, text: plain };
      delete fallbackParams.parse_mode;
      return await tgCall("editMessageText", fallbackParams);
    }
    throw err;
  }
}

async function tgSendDocument(chatId, threadId, filename, content, caption) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (threadId) form.append("message_thread_id", String(threadId));
  if (caption) {
    form.append("caption", caption);
    form.append("parse_mode", "HTML");
  }
  const blob = new Blob([content], { type: "text/markdown; charset=utf-8" });
  form.append("document", blob, filename);

  const res = await fetch(`${TG_API}/sendDocument`, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram sendDocument failed: ${data.description || JSON.stringify(data)}`);
  }
  return data.result;
}

function extractTelegramImageMeta(msg) {
  if (!msg || typeof msg !== "object") return null;
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const best = msg.photo.reduce((a, b) => {
      const scoreA = ((a.width || 0) * (a.height || 0)) || a.file_size || 0;
      const scoreB = ((b.width || 0) * (b.height || 0)) || b.file_size || 0;
      return scoreB >= scoreA ? b : a;
    });
    if (!best?.file_id) return null;
    return {
      fileId: best.file_id,
      mime: "",
      name: `photo-${best.file_unique_id || msg.message_id || "image"}.jpg`,
      isPhoto: true,
    };
  }
  if (
    msg.document &&
    msg.document.file_id &&
    typeof msg.document.mime_type === "string" &&
    msg.document.mime_type.toLowerCase().startsWith("image/")
  ) {
    return {
      fileId: msg.document.file_id,
      mime: msg.document.mime_type.toLowerCase(),
      name: msg.document.file_name || `image-${msg.document.file_unique_id || msg.message_id || "file"}`,
      isPhoto: false,
    };
  }
  return null;
}

const AUDIO_EXT_BY_MIME = {
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/wav": ".wav",
  "audio/flac": ".flac",
  "audio/aac": ".aac",
  "audio/webm": ".webm",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
};

function normalizeAudioInput({ mime, filename, filePath, contentType } = {}) {
  const stripParams = (v) => String(v || "").split(";")[0].trim().toLowerCase();
  const canonicalizeMime = (raw) => {
    const m = stripParams(raw);
    if (!m) return "";
    if (
      m === "audio/oga" ||
      m === "audio/x-oga" ||
      m === "audio/opus" ||
      m === "audio/vorbis" ||
      m === "application/ogg"
    ) {
      return "audio/ogg";
    }
    if (m === "audio/mp3" || m === "audio/x-mp3" || m === "audio/mpeg3") {
      return "audio/mpeg";
    }
    if (m === "audio/m4a" || m === "audio/x-m4a" || m === "audio/mp4a-latm") {
      return "audio/mp4";
    }
    if (m === "audio/x-wav" || m === "audio/wave") {
      return "audio/wav";
    }
    if (m === "audio/x-flac") {
      return "audio/flac";
    }
    if (m.startsWith("audio/") || m.startsWith("video/")) {
      return m;
    }
    return "";
  };

  const inferFromName = (nameOrPath) => {
    const lower = String(nameOrPath || "").toLowerCase();
    if (lower.endsWith(".oga") || lower.endsWith(".ogg") || lower.endsWith(".opus")) {
      return "audio/ogg";
    }
    if (lower.endsWith(".mp3") || lower.endsWith(".mpeg") || lower.endsWith(".mpga")) {
      return "audio/mpeg";
    }
    if (lower.endsWith(".m4a")) return "audio/mp4";
    if (lower.endsWith(".mp4")) return "video/mp4";
    if (lower.endsWith(".wav")) return "audio/wav";
    if (lower.endsWith(".flac")) return "audio/flac";
    if (lower.endsWith(".aac")) return "audio/aac";
    if (lower.endsWith(".webm")) return "audio/webm";
    return "";
  };

  const resolvedMime =
    canonicalizeMime(mime) ||
    inferFromName(filename) ||
    inferFromName(filePath) ||
    canonicalizeMime(contentType) ||
    "audio/ogg";

  let baseName = path.basename(String(filename || filePath || "").trim());
  if (!baseName || baseName === "." || baseName === "/") {
    baseName = resolvedMime === "video/mp4" ? "video-note.mp4" : "voice.ogg";
  }
  baseName = baseName.replace(/\.(?:oga|opus)$/i, ".ogg");
  if (!/\.[a-z0-9]{2,5}$/i.test(baseName)) {
    baseName += AUDIO_EXT_BY_MIME[resolvedMime] || ".ogg";
  }

  return { mime: resolvedMime, filename: baseName };
}

function extractTelegramAudioMeta(msg) {
  if (!msg || typeof msg !== "object") return null;
  if (msg.voice && msg.voice.file_id) {
    const norm = normalizeAudioInput({
      mime: msg.voice.mime_type || "audio/ogg",
      filename: `voice-${msg.voice.file_unique_id || msg.message_id || "note"}.ogg`,
    });
    return {
      fileId: msg.voice.file_id,
      mime: norm.mime,
      name: norm.filename,
      kind: "voice",
      duration: Number(msg.voice.duration) || 0,
    };
  }
  if (msg.audio && msg.audio.file_id) {
    const norm = normalizeAudioInput({
      mime: msg.audio.mime_type || "audio/mpeg",
      filename:
        msg.audio.file_name ||
        `audio-${msg.audio.file_unique_id || msg.message_id || "clip"}`,
    });
    return {
      fileId: msg.audio.file_id,
      mime: norm.mime,
      name: norm.filename,
      kind: "audio",
      duration: Number(msg.audio.duration) || 0,
    };
  }
  if (msg.video_note && msg.video_note.file_id) {
    return {
      fileId: msg.video_note.file_id,
      mime: "video/mp4",
      name: `video-note-${msg.video_note.file_unique_id || msg.message_id || "clip"}.mp4`,
      kind: "video_note",
      duration: Number(msg.video_note.duration) || 0,
    };
  }
  if (
    msg.document &&
    msg.document.file_id &&
    typeof msg.document.mime_type === "string" &&
    msg.document.mime_type.toLowerCase().startsWith("audio/")
  ) {
    const norm = normalizeAudioInput({
      mime: msg.document.mime_type,
      filename:
        msg.document.file_name ||
        `audio-${msg.document.file_unique_id || msg.message_id || "file"}`,
    });
    return {
      fileId: msg.document.file_id,
      mime: norm.mime,
      name: norm.filename,
      kind: "document",
      duration: 0,
    };
  }
  return null;
}

function scrubErrorText(raw) {
  let s = String(raw || "");
  for (const envName of [
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "GEMINI_API_KEY",
    "OPENAI_API_KEY",
    "TELEGRAM_BOT_TOKEN",
  ]) {
    const val = process.env[envName];
    if (val && val.length >= 6) {
      s = s.split(val).join("[REDACTED]");
    }
  }
  return s.slice(0, 240);
}

function cleanTranscriptText(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (
    /^(?:\[\s*inaudible\s*\]|\[\s*silence\s*\]|no\s+intelligible\s+speech(?:\s+detected)?)\.?$/i.test(
      trimmed
    )
  ) {
    return "";
  }
  return trimmed;
}

const GEMINI_TRANSCRIBE_PROMPT =
  "Transcribe the spoken audio verbatim into plain text. Return ONLY the spoken words with normal punctuation and capitalization, with no timestamps, speaker labels, or commentary. If there is no intelligible speech (only silence or background noise), return [INAUDIBLE].";

async function transcribeWithGemini({ buffer, mime }, apiKey) {
  const model = process.env.GEMINI_TRANSCRIBE_MODEL || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const b64 = Buffer.isBuffer(buffer)
    ? buffer.toString("base64")
    : Buffer.from(buffer || "").toString("base64");
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: GEMINI_TRANSCRIBE_PROMPT },
            { inlineData: { mimeType: mime, data: b64 } },
          ],
        },
      ],
      generationConfig: { temperature: 0 },
    }),
  });
  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`Gemini transcription HTTP ${res.status}: ${scrubErrorText(rawText)}`);
  }
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error("Gemini transcription returned invalid JSON");
  }
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  const combined = parts
    .filter((p) => p && !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("")
    .trim();
  return cleanTranscriptText(combined);
}

async function transcribeWithOpenAI({ buffer, mime, filename }, apiKey) {
  const primaryModel = process.env.OPENAI_TRANSCRIBE_MODEL || "gpt-4o-mini-transcribe";
  const modelsToTry =
    primaryModel === "whisper-1" ? ["whisper-1"] : [primaryModel, "whisper-1"];
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
  let lastErr = null;

  for (const model of modelsToTry) {
    const form = new FormData();
    form.append("file", new Blob([buf], { type: mime }), filename);
    form.append("model", model);
    form.append("response_format", "json");

    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
      },
      body: form,
    });
    const rawText = await res.text();
    if (!res.ok) {
      lastErr = new Error(
        `OpenAI transcription (${model}) HTTP ${res.status}: ${scrubErrorText(rawText)}`
      );
      if (
        modelsToTry.length > 1 &&
        model !== "whisper-1" &&
        (res.status === 400 || res.status === 403 || res.status === 404) &&
        /model/i.test(rawText)
      ) {
        continue;
      }
      throw lastErr;
    }
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      return cleanTranscriptText(rawText);
    }
    return cleanTranscriptText(data?.text || "");
  }
  throw lastErr || new Error("OpenAI transcription failed");
}

async function transcribeAudioBuffer({ buffer, mime, filename, filePath, contentType } = {}) {
  if (!buffer || (Buffer.isBuffer(buffer) && buffer.length === 0)) {
    throw new Error("Audio buffer is empty.");
  }
  const normalized = normalizeAudioInput({ mime, filename, filePath, contentType });
  const geminiKey = (
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    ""
  ).trim();
  const openaiKey = (process.env.OPENAI_API_KEY || "").trim();

  if (!geminiKey && !openaiKey) {
    throw new Error(
      "No speech-to-text API key configured (set GOOGLE_GENERATIVE_AI_API_KEY or OPENAI_API_KEY)."
    );
  }

  const errors = [];
  if (geminiKey) {
    try {
      return await transcribeWithGemini(
        { buffer, mime: normalized.mime, filename: normalized.filename },
        geminiKey
      );
    } catch (err) {
      errors.push(scrubErrorText(err?.message || err));
      if (!openaiKey) {
        throw new Error(errors[0]);
      }
    }
  }

  if (openaiKey) {
    try {
      return await transcribeWithOpenAI(
        { buffer, mime: normalized.mime, filename: normalized.filename },
        openaiKey
      );
    } catch (err) {
      errors.push(scrubErrorText(err?.message || err));
      throw new Error(errors.join(" | "));
    }
  }

  throw new Error(errors.join(" | ") || "Transcription failed.");
}

function combineCaptionAndTranscript(caption, transcript) {
  const cap = String(caption || "").trim();
  const tr = String(transcript || "").trim();
  if (!tr) return cap;
  return cap ? `${cap}\n\n[Voice note transcript]: ${tr}` : tr;
}

function formatTranscriptQuoteHtml(transcript, maxChars = 240) {
  const clean = String(transcript || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const preview =
    clean.length > maxChars ? `${clean.slice(0, maxChars - 3).trimEnd()}...` : clean;
  return `🎙️ <i>"${escapeHtml(preview)}"</i>`;
}

function inferImageMime(filePath, explicitMime, contentType) {
  const exp = String(explicitMime || "").split(";")[0].trim().toLowerCase();
  if (exp.startsWith("image/")) return exp;
  const p = String(filePath || "").toLowerCase();
  if (p.endsWith(".png")) return "image/png";
  if (p.endsWith(".webp")) return "image/webp";
  if (p.endsWith(".gif")) return "image/gif";
  if (p.endsWith(".bmp")) return "image/bmp";
  if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (ct.startsWith("image/")) return ct;
  return "image/jpeg";
}

function buildPromptFileAttachment({ buffer, base64, mime, name }) {
  const safeMime =
    typeof mime === "string" && mime.toLowerCase().startsWith("image/")
      ? mime.split(";")[0].trim().toLowerCase()
      : "image/jpeg";
  const b64 =
    typeof base64 === "string" && base64.length > 0
      ? base64.replace(/\s+/g, "")
      : Buffer.isBuffer(buffer)
        ? buffer.toString("base64")
        : Buffer.from(buffer || "").toString("base64");
  const attachment = {
    uri: `data:${safeMime};base64,${b64}`,
    source: { type: "inline" },
  };
  if (name) attachment.name = String(name);
  return attachment;
}

function buildPromptRequestBody(text, files = [], options = {}) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  const hasFiles = Array.isArray(files) && files.length > 0;
  const body = {
    text: trimmed || (hasFiles ? "Please look at this image." : ""),
  };
  if (hasFiles) {
    body.files = files;
  }
  if (options && typeof options === "object") {
    if (options.repoId) body.repoId = String(options.repoId);
    if (options.replyToTurnId) body.replyToTurnId = String(options.replyToTurnId);
    if (options.branch) body.branch = String(options.branch);
    if (options.sender) body.sender = options.sender;
    if (options.actorId) body.actorId = String(options.actorId);
    if (options.chatType) body.chatType = String(options.chatType);
    if (options.trustTier) body.trustTier = String(options.trustTier);
    if (options.trustTier === "untrusted" && options.untrustedMode) {
      body.untrustedMode = String(options.untrustedMode);
    }
    if (options.groupSpeaker && typeof options.groupSpeaker === "object") {
      body.groupSpeaker = options.groupSpeaker;
    }
    if (options.groupScope) {
      body.groupScope = String(options.groupScope);
    }
  }
  return body;
}

async function tgDownloadFile(fileId) {
  const fileInfo = await tgCall("getFile", { file_id: fileId });
  if (!fileInfo?.file_path) {
    throw new Error("Telegram getFile did not return file_path");
  }
  const url = `https://api.telegram.org/file/bot${BOT_TOKEN}/${fileInfo.file_path}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Telegram file download failed: ${res.status}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() || "";
  return { buffer, filePath: fileInfo.file_path, contentType };
}

async function tgSendPhoto(chatId, threadId, image, options = {}) {
  const { replyToMessageId, caption } = options;
  const safeCaption = caption ? String(caption).slice(0, 1024) : "";

  const sendMultipart = async (method, fieldName, buf, mime, filename, useHtml = true) => {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (threadId) form.append("message_thread_id", String(threadId));
    if (replyToMessageId) form.append("reply_to_message_id", String(replyToMessageId));
    if (safeCaption) {
      form.append("caption", useHtml ? safeCaption : htmlToPlainText(safeCaption));
      if (useHtml) form.append("parse_mode", "HTML");
    }
    const blob = new Blob([buf], { type: mime || "image/png" });
    form.append(fieldName, blob, filename || "image.png");

    const res = await fetch(`${TG_API}/${method}`, {
      method: "POST",
      body: form,
    });
    const data = await res.json();
    if (!data.ok) {
      throw new Error(`Telegram ${method} failed: ${data.description || JSON.stringify(data)}`);
    }
    return data.result;
  };

  let buf = image.buffer || null;
  let mime = image.mime || "image/png";
  const ext = mime.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
  const filename = image.name || `image.${ext === "jpeg" ? "jpg" : ext}`;

  if (!buf && image.data) {
    buf = Buffer.from(image.data, "base64");
  }

  if (!buf && image.url) {
    const rawUrl = String(image.url);
    const { baseUrl, headers } = getOpenCodeConnection();
    const isInternalOpenCode = rawUrl.startsWith("/") || rawUrl.startsWith(baseUrl);

    if (isInternalOpenCode) {
      const targetUrl = new URL(rawUrl, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
      const authHeaders = {};
      if (headers.authorization) authHeaders.authorization = headers.authorization;
      const res = await fetch(targetUrl, { headers: authHeaders });
      if (!res.ok) {
        throw new Error(`Failed to fetch workspace media ${targetUrl}: ${res.status}`);
      }
      const ct = res.headers.get("content-type")?.split(";")[0]?.trim();
      if (ct && ct.startsWith("image/")) mime = ct;
      buf = Buffer.from(await res.arrayBuffer());
    } else if (/^https?:\/\//i.test(rawUrl)) {
      try {
        return await tgCall("sendPhoto", {
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
          ...(safeCaption ? { caption: safeCaption, parse_mode: "HTML" } : {}),
          photo: rawUrl,
        });
      } catch (urlErr) {
        const res = await fetch(rawUrl);
        if (!res.ok) throw urlErr;
        const ct = res.headers.get("content-type")?.split(";")[0]?.trim();
        if (ct && ct.startsWith("image/")) mime = ct;
        buf = Buffer.from(await res.arrayBuffer());
      }
    } else if (rawUrl.startsWith("file://")) {
      const filePath = new URL(rawUrl).pathname;
      buf = fs.readFileSync(filePath);
    }
  }

  if (!buf) {
    throw new Error("No image data or reachable URL to send.");
  }

  try {
    return await sendMultipart("sendPhoto", "photo", buf, mime, filename, true);
  } catch (err) {
    if (/parse entities|can't find end of the entity|unsupported start tag/i.test(err.message)) {
      return await sendMultipart("sendPhoto", "photo", buf, mime, filename, false);
    }
    if (/IMAGE_PROCESS_FAILED|PHOTO_INVALID_DIMENSIONS|PHOTO_EXT_INVALID|WEBPAGE_MEDIA_EMPTY|file is too big/i.test(err.message)) {
      return await sendMultipart("sendDocument", "document", buf, mime, filename, true);
    }
    throw err;
  }
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(str) {
  return escapeHtml(str).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// ---------- Markdown -> Telegram HTML Renderer ----------

function formatInlineMarkdown(raw) {
  if (!raw) return "";
  const tokens = [];
  const putToken = (html) => {
    const id = `\x00T${tokens.length}\x00`;
    tokens.push(html);
    return id;
  };

  let s = String(raw);

  // 1. Protect backslash escapes
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, (_, ch) => putToken(escapeHtml(ch)));

  // 2. Protect inline code spans
  s = s.replace(/(`+)([^\n]*?)\1/g, (full, ticks, inner) => {
    if (!inner && ticks.length > 2) return full;
    const trimmed =
      inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim().length > 0
        ? inner.slice(1, -1)
        : inner;
    return putToken(`<code>${escapeHtml(trimmed)}</code>`);
  });

  // 3. Protect Markdown links [label](url)
  s = s.replace(
    /!?\[([^\]]+)\]\((<[^>\n]+>|(?:[^()\s\n]|\([^()\s\n]*\))+)(?:\s+"[^"\n]*")?\)/g,
    (full, label, rawUrl) => {
      const url = rawUrl.startsWith("<") && rawUrl.endsWith(">") ? rawUrl.slice(1, -1) : rawUrl;
      if (!/^(?:https?:\/\/|mailto:|tg:\/\/)/i.test(url)) {
        return full;
      }
      const renderedLabel = formatInlineMarkdown(label);
      return putToken(`<a href="${escapeHtmlAttr(url)}">${renderedLabel}</a>`);
    }
  );

  // 4. Escape HTML special chars
  s = escapeHtml(s);

  // 5. Bold + Italic
  s = s.replace(/\*\*\*(.+?)\*\*\*/g, "<b><i>$1</i></b>");
  s = s.replace(/(?<![\p{L}\p{N}_])___([^\n]+?)___(?![\p{L}\p{N}_])/gu, "<b><i>$1</i></b>");

  // 6. Bold
  s = s.replace(/\*\*([^\n*](?:[^\n]*?[^\n*])?)\*\*/g, "<b>$1</b>");
  s = s.replace(/(?<![\p{L}\p{N}_])__([^\n_](?:[^\n]*?[^\n_])?)__(?![\p{L}\p{N}_])/gu, "<b>$1</b>");

  // 7. Strikethrough
  s = s.replace(/~~([^\n~](?:[^\n]*?[^\n~])?)~~/g, "<s>$1</s>");

  // 8. Italic (without breaking snake_case_identifiers)
  s = s.replace(/(?<!\*)\*([^\s*](?:[^\n*]*?[^\s*])?)\*(?!\*)/g, "<i>$1</i>");
  s = s.replace(/(?<![\p{L}\p{N}_])_([^\s_\n](?:[^\n_]*?[^\s_\n])?)_(?![\p{L}\p{N}_])/gu, "<i>$1</i>");

  // 9. Restore placeholders
  s = s.replace(/\x00T(\d+)\x00/g, (_, idx) => tokens[Number(idx)] ?? "");
  return s;
}

function isTableSeparatorLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function buildTableBlock(headerLine, sepLine, dataLines) {
  const header = splitTableRow(headerLine);
  const sep = splitTableRow(sepLine);
  const rows = [header, ...dataLines.map(splitTableRow)];
  const colCount = Math.max(...rows.map((r) => r.length), sep.length);
  const aligns = Array.from({ length: colCount }, (_, i) => {
    const s = sep[i] || "";
    if (s.startsWith(":") && s.endsWith(":")) return "center";
    if (s.endsWith(":")) return "right";
    return "left";
  });

  const stripMd = (v) =>
    String(v ?? "")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");

  const plainRows = rows.map((r) =>
    Array.from({ length: colCount }, (_, i) => stripMd(r[i] || ""))
  );
  const widths = Array.from({ length: colCount }, (_, c) =>
    Math.max(3, ...plainRows.map((r) => r[c].length))
  );
  const totalWidth = widths.reduce((a, b) => a + b, 0) + Math.max(0, colCount - 1) * 3;

  // Compact tables fit nicely in <pre> on phones; wider tables render as clean mobile card lines
  if (totalWidth <= 52 && colCount <= 4) {
    const pad = (txt, w, align) => {
      const diff = Math.max(0, w - txt.length);
      if (align === "right") return " ".repeat(diff) + txt;
      if (align === "center") {
        const left = Math.floor(diff / 2);
        return " ".repeat(left) + txt + " ".repeat(diff - left);
      }
      return txt + " ".repeat(diff);
    };
    const fmtRow = (r) => r.map((cell, c) => pad(cell, widths[c], aligns[c])).join(" | ");
    const divider = widths.map((w) => "-".repeat(w)).join("-+-");
    return {
      type: "table",
      mode: "pre",
      lines: [fmtRow(plainRows[0]), divider, ...plainRows.slice(1).map(fmtRow)],
    };
  }

  // Mobile card layout for wide tables
  const cardLines = dataLines.map((rawLine) => {
    const cells = splitTableRow(rawLine);
    if (colCount === 2) {
      return `• <b>${formatInlineMarkdown(cells[0] || "")}</b>: ${formatInlineMarkdown(cells[1] || "")}`;
    }
    const pairs = [];
    for (let c = 0; c < colCount; c++) {
      const label = stripMd(header[c] || `Col ${c + 1}`);
      const val = cells[c] || "";
      if (c === 0) {
        pairs.push(`<b>${formatInlineMarkdown(val)}</b>`);
      } else if (val) {
        pairs.push(`<i>${escapeHtml(label)}:</i> ${formatInlineMarkdown(val)}`);
      }
    }
    return `• ${pairs.join(" · ")}`;
  });

  return {
    type: "table",
    mode: "cards",
    lines: cardLines.length > 0 ? cardLines : [`• ${header.map((h) => `<b>${formatInlineMarkdown(h)}</b>`).join(" | ")}`],
  };
}

function parseMarkdownBlocks(markdown) {
  const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 1. Fenced code block (``` or ~~~)
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const fenceChar = fence[0];
      const fenceLen = fence.length;
      const info = fenceMatch[2].trim();
      const langMatch = info.match(/^([a-zA-Z0-9_+-]+)/);
      const lang = langMatch ? langMatch[1] : "";
      const codeLines = [];
      i++;
      while (i < lines.length) {
        const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
        if (closeRe.test(lines[i])) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: "code", lang, lines: codeLines });
      continue;
    }

    // 2. Markdown table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headerLine = line;
      const sepLine = lines[i + 1];
      const dataLines = [];
      i += 2;
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
        dataLines.push(lines[i]);
        i++;
      }
      blocks.push(buildTableBlock(headerLine, sepLine, dataLines));
      continue;
    }

    // 3. Blockquote (> ...)
    if (/^\s{0,3}>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i++;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }

    // 4. Horizontal rule
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // 5. Heading (# .. ######)
    const headingMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      blocks.push({ type: "heading", level: headingMatch[1].length, text: headingMatch[2] });
      i++;
      continue;
    }

    // 6. Blank lines
    if (line.trim() === "") {
      while (i < lines.length && lines[i].trim() === "") i++;
      if (blocks.length > 0 && blocks[blocks.length - 1].type !== "blank") {
        blocks.push({ type: "blank" });
      }
      continue;
    }

    // 7. List item
    const listMatch = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (listMatch) {
      blocks.push({
        type: "list",
        indentSpaces: listMatch[1].length,
        marker: listMatch[2],
        text: listMatch[3],
      });
      i++;
      continue;
    }

    // 8. Paragraph lines
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (
        cur.trim() === "" ||
        /^\s{0,3}(`{3,}|~{3,})/.test(cur) ||
        /^\s{0,3}>\s?/.test(cur) ||
        /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(cur) ||
        /^\s{0,3}(#{1,6})\s+/.test(cur) ||
        /^(\s*)([-*+]|\d+[.)])\s+/.test(cur) ||
        (cur.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(cur);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: "paragraph", lines: paraLines });
    }
  }

  while (blocks.length > 0 && blocks[blocks.length - 1].type === "blank") {
    blocks.pop();
  }
  return blocks;
}

function renderCodeBlockHtml(lang, lines) {
  const escaped = escapeHtml(lines.join("\n"));
  if (lang) {
    return `<pre><code class="language-${escapeHtmlAttr(lang)}">${escaped}</code></pre>`;
  }
  return `<pre>${escaped}</pre>`;
}

function renderListLineHtml(indentSpaces, marker, text) {
  const depth = Math.min(3, Math.floor(indentSpaces / 2));
  const indent = "  ".repeat(depth);
  const taskMatch = text.match(/^\[([ xX])\]\s+(.*)$/);
  if (taskMatch) {
    const icon = taskMatch[1].toLowerCase() === "x" ? "☑" : "☐";
    return `${indent}${icon} ${formatInlineMarkdown(taskMatch[2])}`;
  }
  if (/^\d+[.)]$/.test(marker)) {
    return `${indent}${marker} ${formatInlineMarkdown(text)}`;
  }
  const bullet = depth === 0 ? "•" : "◦";
  return `${indent}${bullet} ${formatInlineMarkdown(text)}`;
}

function renderHeadingHtml(level, text) {
  const inner = formatInlineMarkdown(text);
  return level <= 2 ? `<b><u>${inner}</u></b>` : `<b>${inner}</b>`;
}

function renderBlockToHtml(block) {
  switch (block.type) {
    case "code":
      return renderCodeBlockHtml(block.lang, block.lines);
    case "table":
      return block.mode === "cards"
        ? block.lines.join("\n")
        : `<pre>${escapeHtml(block.lines.join("\n"))}</pre>`;
    case "blockquote":
      return `<blockquote>${block.lines.map((l) => formatInlineMarkdown(l)).join("\n")}</blockquote>`;
    case "hr":
      return "──────────";
    case "heading":
      return renderHeadingHtml(block.level, block.text);
    case "list":
      return renderListLineHtml(block.indentSpaces, block.marker, block.text);
    case "paragraph":
      return block.lines.map((l) => formatInlineMarkdown(l)).join("\n");
    case "blank":
      return "";
    default:
      return "";
  }
}

function markdownToTelegramHtml(markdown) {
  const blocks = parseMarkdownBlocks(markdown);
  const out = [];
  for (const b of blocks) {
    if (b.type === "blank") {
      if (out.length > 0 && out[out.length - 1] !== "") {
        out.push("");
      }
      continue;
    }
    const html = renderBlockToHtml(b);
    const needsLeadSpace =
      (b.type === "code" || b.type === "table" || b.type === "heading") &&
      out.length > 0 &&
      out[out.length - 1] !== "";
    if (needsLeadSpace) out.push("");
    out.push(html);
  }
  return out.join("\n").trim();
}

function splitTextHard(str, maxLen) {
  const parts = [];
  let rest = str;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf(" ", maxLen);
    if (cut < Math.floor(maxLen * 0.4)) cut = maxLen;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

function splitBlockIntoHtmlPieces(block, maxLen) {
  const rendered = renderBlockToHtml(block);
  if (rendered.length <= maxLen) return [rendered];

  if (block.type === "code" || (block.type === "table" && block.mode === "pre")) {
    const lang = block.type === "code" ? block.lang : "";
    const openTag = lang ? `<pre><code class="language-${escapeHtmlAttr(lang)}">` : "<pre>";
    const closeTag = lang ? "</code></pre>" : "</pre>";
    const innerBudget = Math.max(100, maxLen - openTag.length - closeTag.length - 4);
    const pieces = [];
    let curLines = [];
    let curLen = 0;

    const flush = () => {
      if (curLines.length > 0) {
        pieces.push(`${openTag}${curLines.join("\n")}${closeTag}`);
        curLines = [];
        curLen = 0;
      }
    };

    for (const rawLine of block.lines) {
      const escLine = escapeHtml(rawLine);
      if (escLine.length > innerBudget) {
        flush();
        const subBudget = Math.max(50, Math.floor(innerBudget * 0.8));
        let rem = rawLine;
        while (rem.length > 0) {
          let take = Math.min(rem.length, subBudget);
          while (take > 1 && escapeHtml(rem.slice(0, take)).length > innerBudget) {
            take = Math.floor(take * 0.85);
          }
          pieces.push(`${openTag}${escapeHtml(rem.slice(0, take))}${closeTag}`);
          rem = rem.slice(take);
        }
        continue;
      }
      const addLen = (curLines.length > 0 ? 1 : 0) + escLine.length;
      if (curLen + addLen > innerBudget) flush();
      curLines.push(escLine);
      curLen += (curLines.length > 1 ? 1 : 0) + escLine.length;
    }
    flush();
    return pieces;
  }

  if (block.type === "table" && block.mode === "cards") {
    const pieces = [];
    let cur = [];
    let curLen = 0;
    for (const line of block.lines) {
      const addLen = (cur.length > 0 ? 1 : 0) + line.length;
      if (cur.length > 0 && curLen + addLen > maxLen) {
        pieces.push(cur.join("\n"));
        cur = [];
        curLen = 0;
      }
      cur.push(line);
      curLen += (cur.length > 1 ? 1 : 0) + line.length;
    }
    if (cur.length > 0) pieces.push(cur.join("\n"));
    return pieces;
  }

  if (block.type === "blockquote") {
    const innerBudget = Math.max(100, maxLen - "<blockquote></blockquote>".length - 4);
    const pieces = [];
    let curLines = [];
    let curLen = 0;
    const flush = () => {
      if (curLines.length > 0) {
        pieces.push(`<blockquote>${curLines.join("\n")}</blockquote>`);
        curLines = [];
        curLen = 0;
      }
    };
    for (const rawLine of block.lines) {
      const htmlLine = formatInlineMarkdown(rawLine);
      if (htmlLine.length > innerBudget) {
        flush();
        for (const sub of splitTextHard(rawLine, Math.max(50, Math.floor(innerBudget * 0.7)))) {
          pieces.push(`<blockquote>${formatInlineMarkdown(sub)}</blockquote>`);
        }
        continue;
      }
      const addLen = (curLines.length > 0 ? 1 : 0) + htmlLine.length;
      if (curLen + addLen > innerBudget) flush();
      curLines.push(htmlLine);
      curLen += (curLines.length > 1 ? 1 : 0) + htmlLine.length;
    }
    flush();
    return pieces;
  }

  const rawLines = block.type === "paragraph" ? block.lines : [block.text];
  const pieces = [];
  let cur = "";
  const safeBudget = Math.max(80, Math.floor(maxLen * 0.72));
  const renderLine = (txt) => {
    if (block.type === "heading") return renderHeadingHtml(block.level, txt);
    if (block.type === "list") return renderListLineHtml(block.indentSpaces, block.marker, txt);
    return formatInlineMarkdown(txt);
  };

  for (const line of rawLines) {
    if (renderLine(line).length > maxLen) {
      if (cur) {
        pieces.push(renderLine(cur));
        cur = "";
      }
      for (const sub of splitTextHard(line, safeBudget)) {
        pieces.push(renderLine(sub));
      }
      continue;
    }
    const candidate = cur ? `${cur}\n${line}` : line;
    if (renderLine(candidate).length > maxLen) {
      if (cur) pieces.push(renderLine(cur));
      cur = line;
    } else {
      cur = candidate;
    }
  }
  if (cur) pieces.push(renderLine(cur));
  return pieces;
}

function renderTelegramHtmlChunks(markdown, options = {}) {
  const maxLen = options.maxLen || 3950;
  const prefixHtml = options.prefixHtml || "";
  const suffixHtml = options.suffixHtml || "";
  const blocks = parseMarkdownBlocks(markdown);

  if (blocks.length === 0) {
    const single = `${prefixHtml}${suffixHtml}`.trim();
    return single ? [single] : [""];
  }

  const segments = [];
  for (const block of blocks) {
    if (block.type === "blank") {
      segments.push({ sep: true, html: "" });
      continue;
    }
    const needLead =
      (block.type === "code" || block.type === "table" || block.type === "heading") &&
      segments.length > 0 &&
      !segments[segments.length - 1].sep;
    if (needLead) segments.push({ sep: true, html: "" });

    const pieceMax = Math.max(400, maxLen - prefixHtml.length - suffixHtml.length - 20);
    const pieces = splitBlockIntoHtmlPieces(block, pieceMax);
    for (const p of pieces) {
      segments.push({ sep: false, html: p });
    }
  }

  const chunks = [];
  let curParts = [];
  let curLen = prefixHtml.length;

  const flushChunk = () => {
    while (curParts.length > 0 && curParts[curParts.length - 1] === "") curParts.pop();
    while (curParts.length > 0 && curParts[0] === "") curParts.shift();
    if (curParts.length > 0 || (chunks.length === 0 && prefixHtml)) {
      const body = curParts.join("\n");
      chunks.push(chunks.length === 0 ? `${prefixHtml}${body}` : body);
    }
    curParts = [];
    curLen = 0;
  };

  for (const seg of segments) {
    if (seg.sep) {
      if (curParts.length > 0 && curParts[curParts.length - 1] !== "") {
        curParts.push("");
        curLen += 1;
      }
      continue;
    }
    const joinerLen = curParts.length > 0 ? 1 : 0;
    if (curParts.length > 0 && curLen + joinerLen + seg.html.length > maxLen) {
      flushChunk();
    }
    curParts.push(seg.html);
    curLen += (curParts.length > 1 ? 1 : 0) + seg.html.length;
  }
  flushChunk();

  if (chunks.length === 0) {
    return [`${prefixHtml}${suffixHtml}`];
  }

  if (suffixHtml) {
    const lastIdx = chunks.length - 1;
    if (chunks[lastIdx].length + suffixHtml.length <= maxLen) {
      chunks[lastIdx] += suffixHtml;
    } else {
      chunks.push(suffixHtml.trimStart());
    }
  }

  return chunks;
}

// ---------- Session, Tool & Turn Helpers ----------

function getOpenCodePublicUrl() {
  if (process.env.OMOS_PUBLIC_URL) return process.env.OMOS_PUBLIC_URL;
  if (process.env.OPENCODE_PUBLIC_URL) return process.env.OPENCODE_PUBLIC_URL;
  if (process.env.VSCODE_PROXY_URI) {
    return process.env.VSCODE_PROXY_URI.replaceAll("{{port}}", "4096");
  }
  return process.env.OPENCODE_API_URL || "http://localhost:4096";
}

function getNeoPublicUrl() {
  return process.env.NEO_PUBLIC_URL || "";
}

const NEO_AUTH_PORT = Number(process.env.NEO_AUTH_PORT || 8090);
let cachedAuthSecret = null;
function getNeoAuthSecret() {
  if (cachedAuthSecret) return cachedAuthSecret;
  const seed = process.env.NEO_AUTH_SECRET || process.env.OPENCODE_PASSWORD || BOT_TOKEN;
  if (seed) {
    cachedAuthSecret = crypto.createHash("sha256").update(`neo-auth:${seed}`).digest();
  } else {
    cachedAuthSecret = crypto.randomBytes(32);
  }
  return cachedAuthSecret;
}

function signHmacPayload(payloadObj) {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getNeoAuthSecret())
    .update(payloadB64)
    .digest("base64url");
  return `${payloadB64}.${sig}`;
}

function verifyHmacToken(tokenStr) {
  if (!tokenStr || typeof tokenStr !== "string") return null;
  const dot = tokenStr.indexOf(".");
  if (dot <= 0) return null;
  const payloadB64 = tokenStr.slice(0, dot);
  const sigB64 = tokenStr.slice(dot + 1);
  const expected = crypto
    .createHmac("sha256", getNeoAuthSecret())
    .update(payloadB64)
    .digest("base64url");
  const a = Buffer.from(sigB64);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    if (!parsed || typeof parsed.exp !== "number" || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

const usedNeoTokenJtis = new Map(); // jti -> expMs

function pruneUsedJtis() {
  const now = Date.now();
  for (const [jti, exp] of usedNeoTokenJtis.entries()) {
    if (exp <= now) usedNeoTokenJtis.delete(jti);
  }
}

const NEO_COOKIE_TTL_SEC = 30 * 24 * 3600; // 30 days (2592000s)
const NEO_COOKIE_TTL_MS = NEO_COOKIE_TTL_SEC * 1000;
const NEO_COOKIE_ROLL_THRESHOLD_MS = 15 * 24 * 3600 * 1000; // Refresh cookie when < 15 days left

const ADMIN_COOKIE_TTL_SEC = 8 * 3600; // 8 hours (28800s)
const ADMIN_COOKIE_TTL_MS = ADMIN_COOKIE_TTL_SEC * 1000;
const ADMIN_COOKIE_ROLL_THRESHOLD_MS = 4 * 3600 * 1000; // Refresh admin cookie when < 4 hours left

const ACTOR_COOKIE_TTL_SEC = 30 * 24 * 3600; // 30 days (2592000s)
const ACTOR_COOKIE_TTL_MS = ACTOR_COOKIE_TTL_SEC * 1000;
const ACTOR_COOKIE_ROLL_THRESHOLD_MS = 15 * 24 * 3600 * 1000; // Refresh actor cookie when < 15 days left
function getActorVerifyCacheTtlMs() {
  const raw = process.env.OMOS_ACTOR_VERIFY_CACHE_MS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}
const ACTOR_VERIFY_CACHE_TTL_MS = getActorVerifyCacheTtlMs(); // Default 0ms (instant lockout, zero stale window)
const ACTOR_VERIFY_CACHE_MAX_ENTRIES = 10000;

const actorVerifyCache = new Map(); // `${actorId}:${ep}` -> { valid: true, name, role, expiresAt }
const actorVerifyInFlight = new Map(); // `${actorId}:${ep}` -> Promise<{ valid, name?, role? }>
let actorVerifyRevokeGeneration = 0;

const WEB_LOGIN_TTL_MS = 3 * 60 * 1000; // 3 minutes (180s)
const WEB_LOGIN_RATE_WINDOW_MS = 60 * 1000; // 60 seconds
const WEB_LOGIN_MAX_PER_IP = 5;
const WEB_LOGIN_MAX_GLOBAL = 10;

const webLoginRequests = new Map(); // reqId -> { id, claimToken, pairCode, next, isAdmin, status, epoch, createdAt, expiresAt, approvedBy, clientIp, userAgent, chatId, messageId }
const webLoginGlobalTimestamps = [];
const webLoginIpTimestamps = new Map(); // ip -> number[]

function getAdminHost() {
  const explicit = String(process.env.ADMIN_HOST || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:443$/, "");
  if (explicit) return explicit;
  const pub = String(process.env.PUBLIC_HOST || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:443$/, "");
  if (pub) return `admin.${pub}`;
  return "";
}

function getRequestHost(req) {
  const xfh = String(req?.headers?.["x-forwarded-host"] || "")
    .split(",")[0]
    .trim();
  const raw = xfh || String(req?.headers?.host || "").trim();
  return raw.toLowerCase().replace(/:443$/, "");
}

function isAdminHostRequest(req) {
  const adminHost = getAdminHost();
  if (!adminHost) return false;
  return getRequestHost(req) === adminHost;
}

function buildNeoAuthSetCookie(cookieVal, maxAgeSec = NEO_COOKIE_TTL_SEC) {
  return `neo_auth=${cookieVal}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

function buildAdminAuthSetCookie(cookieVal, maxAgeSec = ADMIN_COOKIE_TTL_SEC) {
  return `omos_admin_auth=${cookieVal}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

function buildActorAuthSetCookie(cookieVal, maxAgeSec = ACTOR_COOKIE_TTL_SEC) {
  return `omos_actor_auth=${cookieVal}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

function sanitizeHttpHeaderValue(raw) {
  return String(raw ?? "")
    .replace(/[\r\n\0\x00-\x1f\x7f]/g, " ")
    .trim()
    .slice(0, 200);
}

function mintNeoToken(userId, ttlMs = 5 * 60 * 1000) {
  const jti = crypto.randomBytes(12).toString("base64url");
  return signHmacPayload({
    k: "t",
    u: userId || 0,
    ep: state.neoAuthEpoch || 1,
    jti,
    exp: Date.now() + ttlMs,
  });
}

function mintNeoCookie(userId, ttlMs = NEO_COOKIE_TTL_MS) {
  return signHmacPayload({
    k: "c",
    u: userId || 0,
    ep: state.neoAuthEpoch || 1,
    exp: Date.now() + ttlMs,
  });
}

function mintAdminToken(userId, ttlMs = 5 * 60 * 1000) {
  const jti = crypto.randomBytes(12).toString("base64url");
  return signHmacPayload({
    k: "admin_t",
    u: userId || 0,
    ep: state.neoAuthEpoch || 1,
    jti,
    exp: Date.now() + ttlMs,
  });
}

function mintAdminCookie(userId, ttlMs = ADMIN_COOKIE_TTL_MS) {
  return signHmacPayload({
    k: "admin_c",
    u: userId || 0,
    ep: state.neoAuthEpoch || 1,
    exp: Date.now() + ttlMs,
  });
}

function mintActorCookie(actor = {}, ttlSec = ACTOR_COOKIE_TTL_SEC) {
  const cleanActorId = String(actor?.actorId || "").trim();
  if (!cleanActorId) {
    throw new Error("mintActorCookie requires a non-empty actorId");
  }
  const cleanName = String(actor?.name || cleanActorId).trim();
  const cleanRole = String(actor?.role || "member").trim();
  const cleanEp = Number.isFinite(Number(actor?.ep)) ? Number(actor.ep) : 1;
  const ttlMs =
    typeof ttlSec === "number" && Number.isFinite(ttlSec) && ttlSec > 0
      ? ttlSec * 1000
      : ACTOR_COOKIE_TTL_MS;
  return signHmacPayload({
    k: "actor",
    actorId: cleanActorId,
    name: cleanName,
    role: cleanRole,
    ep: cleanEp,
    exp: Date.now() + ttlMs,
  });
}

function verifyActorCookie(cookieVal) {
  const data = verifyHmacToken(cookieVal);
  if (
    !data ||
    data.k !== "actor" ||
    typeof data.actorId !== "string" ||
    !data.actorId.trim() ||
    typeof data.ep !== "number" ||
    !Number.isFinite(data.ep)
  ) {
    return null;
  }
  return {
    k: "actor",
    actorId: data.actorId.trim(),
    name:
      typeof data.name === "string" && data.name.trim()
        ? data.name.trim()
        : data.actorId.trim(),
    role:
      typeof data.role === "string" && data.role.trim()
        ? data.role.trim()
        : "member",
    ep: data.ep,
    exp: data.exp,
  };
}

function clearActorVerifyCacheForTests() {
  actorVerifyRevokeGeneration++;
  actorVerifyCache.clear();
  actorVerifyInFlight.clear();
}

function evictActorCaches(actorId) {
  const cleanId = String(actorId || "").trim();
  if (!cleanId) return { verifyEvicted: 0, fleetEvicted: 0, directoryEvicted: 0 };

  actorVerifyRevokeGeneration++;

  let verifyEvicted = 0;
  const verifyPrefix = `${cleanId}:`;
  for (const key of Array.from(actorVerifyCache.keys())) {
    if (key === cleanId || key.startsWith(verifyPrefix)) {
      actorVerifyCache.delete(key);
      verifyEvicted++;
    }
  }
  for (const key of Array.from(actorVerifyInFlight.keys())) {
    if (key === cleanId || key.startsWith(verifyPrefix)) {
      actorVerifyInFlight.delete(key);
    }
  }

  let fleetEvicted = 0;
  for (const [key, entry] of Array.from(fleetActorCache.entries())) {
    if (entry?.actor?.actorId === cleanId) {
      fleetActorCache.delete(key);
      fleetEvicted++;
    }
  }

  let directoryEvicted = 0;
  if (actorTelegramDirectoryCache?.byActorId?.delete(cleanId)) {
    directoryEvicted = 1;
  }

  return { verifyEvicted, fleetEvicted, directoryEvicted };
}

function revokeAllNeoSessions() {
  state.neoAuthEpoch = (state.neoAuthEpoch || 1) + 1;
  actorVerifyRevokeGeneration++;
  usedNeoTokenJtis.clear();
  webLoginRequests.clear();
  actorVerifyCache.clear();
  actorVerifyInFlight.clear();
  fleetActorCache.clear();
  actorTelegramDirectoryCache.byActorId.clear();
  actorTelegramDirectoryCache.at = 0;
  saveState(state);
  return state.neoAuthEpoch;
}

function sanitizeNextPath(raw) {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed) return "/";
  if (!trimmed.startsWith("/")) return "/";
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return "/";
  if (/[\r\n\0]/.test(trimmed)) return "/";
  if (trimmed === "/auth" || trimmed.startsWith("/auth/")) return "/";
  try {
    const parsed = new URL(trimmed, "http://local.invalid");
    if (parsed.origin !== "http://local.invalid") return "/";
    const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (!normalized.startsWith("/") || normalized.startsWith("//")) return "/";
    if (normalized === "/auth" || normalized.startsWith("/auth/")) return "/";
    return normalized;
  } catch {
    return "/";
  }
}

function pruneWebLoginRequests(now = Date.now()) {
  for (const [id, entry] of webLoginRequests.entries()) {
    if (entry.status === "pending" && now >= entry.expiresAt) {
      entry.status = "expired";
    }
    if (now >= entry.expiresAt + 60 * 1000) {
      webLoginRequests.delete(id);
    }
  }
}

function getWebLoginClientIp(req) {
  const xff = String(req?.headers?.["x-forwarded-for"] || "").trim();
  if (xff) {
    const first = xff.split(",")[0].trim();
    if (first) return first.slice(0, 64);
  }
  const xri = String(req?.headers?.["x-real-ip"] || "").trim();
  if (xri) return xri.slice(0, 64);
  return String(req?.socket?.remoteAddress || "unknown").slice(0, 64);
}

function summarizeUserAgent(rawUa) {
  const ua = String(rawUa || "").trim();
  if (!ua) return "Unknown browser";
  let browser = "Browser";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = "Safari";
  else if (/curl\//i.test(ua)) browser = "curl";

  let os = "";
  if (/iPhone|iPad/i.test(ua)) os = "iOS";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Linux/i.test(ua)) os = "Linux";

  if (browser !== "Browser" || os) {
    return os ? `${browser} on ${os}` : browser;
  }
  return ua.slice(0, 80);
}

function checkWebLoginRateLimit(ip, now = Date.now()) {
  const cutoff = now - WEB_LOGIN_RATE_WINDOW_MS;
  while (webLoginGlobalTimestamps.length > 0 && webLoginGlobalTimestamps[0] <= cutoff) {
    webLoginGlobalTimestamps.shift();
  }
  if (webLoginGlobalTimestamps.length >= WEB_LOGIN_MAX_GLOBAL) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((webLoginGlobalTimestamps[0] + WEB_LOGIN_RATE_WINDOW_MS - now) / 1000)
    );
    return { allowed: false, retryAfterSec };
  }
  const ipKey = ip || "unknown";
  const ipList = (webLoginIpTimestamps.get(ipKey) || []).filter((ts) => ts > cutoff);
  if (ipList.length === 0) {
    webLoginIpTimestamps.delete(ipKey);
  } else {
    webLoginIpTimestamps.set(ipKey, ipList);
  }
  if (ipList.length >= WEB_LOGIN_MAX_PER_IP) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((ipList[0] + WEB_LOGIN_RATE_WINDOW_MS - now) / 1000)
    );
    return { allowed: false, retryAfterSec };
  }
  if (webLoginIpTimestamps.size > 500) {
    for (const [k, list] of webLoginIpTimestamps.entries()) {
      const kept = list.filter((ts) => ts > cutoff);
      if (kept.length === 0) webLoginIpTimestamps.delete(k);
      else webLoginIpTimestamps.set(k, kept);
    }
  }
  webLoginGlobalTimestamps.push(now);
  ipList.push(now);
  webLoginIpTimestamps.set(ipKey, ipList);
  return { allowed: true, retryAfterSec: 0 };
}

function resetWebLoginStateForTests() {
  webLoginRequests.clear();
  webLoginGlobalTimestamps.length = 0;
  webLoginIpTimestamps.clear();
  actorVerifyRevokeGeneration++;
  actorVerifyCache.clear();
  actorVerifyInFlight.clear();
}

function renderBrandMarkHtml(brand, fallbackSvgHtml) {
  const safeLogo = sanitizeBrandingLogoUrl(brand?.logoUrl || "");
  if (safeLogo) {
    const alt = escapeHtmlAttr(brand?.companyName || "Workspace");
    return `<img class="brand-logo" src="${escapeHtmlAttr(safeLogo)}" alt="${alt}" />`;
  }
  return fallbackSvgHtml;
}

function renderWebLoginPageHtml(safeNext, options = {}) {
  const isAdmin = Boolean(options?.isAdmin);
  const brand = normalizeBrandingResponse(options?.branding || getDefaultBranding());
  const cssVars = brand.cssVars || deriveBrandCssVars(brand.accentColor, brand.surfaceColor);
  const safeNextJson = JSON.stringify(safeNext).replace(/</g, "\\u003c");
  const companyLabel = brand.companyName;
  const workspaceBrand = companyLabel === "OmniSeed" ? "OmniSeedOS" : companyLabel;
  const pageTitleText = isAdmin
    ? `${companyLabel} Fleet Admin`
    : `${workspaceBrand} Workspace`;
  const headingText = isAdmin
    ? `${companyLabel} Fleet Admin`
    : brand.welcomeHeadline || `${workspaceBrand} Workspace`;
  const subtitleText = isAdmin
    ? "Company Admin sign-in required (8-hour isolated session)."
    : brand.welcomeSubtext || "Owner sign-in required to access your private workspace.";
  const showAssistantMeta =
    brand.assistantName &&
    brand.assistantName.toLowerCase() !== companyLabel.toLowerCase();
  const safeTitle = escapeHtml(pageTitleText);
  const safeHeading = escapeHtml(headingText);
  const safeSubtitle = escapeHtml(subtitleText);
  const safeCompany = escapeHtml(companyLabel);
  const safeAssistant = escapeHtml(brand.assistantName);
  const safeSupportEmail = sanitizeSupportEmail(brand.supportEmail);
  const buttonLabel = isAdmin ? "Approve Admin Sign-In in Telegram" : "Approve in Telegram";
  const buttonLabelJson = JSON.stringify(buttonLabel).replace(/</g, "\\u003c");
  const footnoteHtml = isAdmin
    ? `Or send <code>/admin</code> in Telegram for a one-tap link.`
    : `Or send <code>/web</code> in Telegram for an instant one-tap link.`;
  const supportHtml = safeSupportEmail
    ? `<p class="support-line">Need help? <a href="mailto:${escapeHtmlAttr(safeSupportEmail)}">${escapeHtml(safeSupportEmail)}</a></p>`
    : "";
  const brandMarkHtml = renderBrandMarkHtml(
    brand,
    `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
        <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
      </svg>`
  );
  const assistantLineHtml = showAssistantMeta
    ? `<div class="brand-meta">${safeCompany} · Assistant: ${safeAssistant}</div>`
    : brand.welcomeHeadline && !isAdmin
      ? `<div class="brand-meta">${safeCompany}</div>`
      : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    :root {
      color-scheme: light;
      --bg: ${cssVars["--brand-surface"]};
      --card: #ffffff;
      --border: #e3e7e2;
      --text: #16211c;
      --muted: #5a6861;
      --accent: ${cssVars["--brand-accent"]};
      --accent-hover: ${cssVars["--brand-accent-hover"]};
      --accent-soft: ${cssVars["--brand-accent-soft"]};
      --accent-fg: ${cssVars["--brand-accent-fg"]};
      --danger: #b42318;
      --danger-bg: #fef3f2;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Helvetica, Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    body {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
    }
    .card {
      width: 100%;
      max-width: 400px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 32px 28px 26px;
      box-shadow: 0 8px 30px rgba(22, 33, 28, 0.06);
      text-align: center;
    }
    .brand {
      width: 48px;
      height: 48px;
      border-radius: 12px;
      background: var(--accent-soft);
      color: var(--accent);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 14px;
      overflow: hidden;
    }
    .brand-logo {
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
    }
    .brand-meta {
      margin: 0 0 8px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.02em;
      color: var(--accent);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 21px;
      font-weight: 650;
      letter-spacing: -0.02em;
    }
    .subtitle {
      margin: 0 0 24px;
      font-size: 14px;
      line-height: 1.5;
      color: var(--muted);
    }
    .btn {
      width: 100%;
      border: none;
      border-radius: 10px;
      background: var(--accent);
      color: var(--accent-fg);
      font-size: 15px;
      font-weight: 600;
      padding: 13px 18px;
      cursor: pointer;
      transition: background 0.15s ease, transform 0.05s ease, opacity 0.15s ease;
    }
    .btn:hover:not(:disabled) { background: var(--accent-hover); }
    .btn:active:not(:disabled) { transform: translateY(1px); }
    .btn:disabled { opacity: 0.65; cursor: default; }
    .pending-box {
      display: none;
      margin-top: 6px;
      padding: 20px 16px;
      border-radius: 12px;
      background: var(--accent-soft);
      border: 1px solid #d7e2dc;
    }
    .pending-box.visible { display: block; }
    .code-label {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--muted);
      margin-bottom: 8px;
    }
    .code-value {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 34px;
      font-weight: 700;
      letter-spacing: 0.22em;
      padding-left: 0.22em;
      color: var(--accent);
      margin: 0 0 12px;
    }
    .status-row {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      font-size: 13.5px;
      line-height: 1.45;
      color: var(--text);
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--accent);
      animation: pulse 1.4s ease-in-out infinite;
      flex: 0 0 auto;
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.35; transform: scale(0.82); }
    }
    .error-box {
      display: none;
      margin-top: 14px;
      padding: 11px 13px;
      border-radius: 10px;
      background: var(--danger-bg);
      color: var(--danger);
      font-size: 13.5px;
      line-height: 1.45;
    }
    .error-box.visible { display: block; }
    .retry-btn {
      margin-top: 14px;
      display: none;
    }
    .retry-btn.visible { display: block; }
    .footnote {
      margin: 22px 0 0;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      font-size: 12.5px;
      color: var(--muted);
      line-height: 1.5;
    }
    .footnote code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      background: #f0f2ef;
      color: var(--text);
      padding: 2px 5px;
      border-radius: 5px;
      font-size: 12px;
    }
    .support-line {
      margin: 8px 0 0;
      font-size: 12px;
      color: var(--muted);
    }
    .support-line a {
      color: var(--accent);
      text-decoration: underline;
      text-underline-offset: 2px;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand" aria-hidden="true">
      ${brandMarkHtml}
    </div>
    ${assistantLineHtml}
    <h1>${safeHeading}</h1>
    <p class="subtitle">${safeSubtitle}</p>

    <button id="approveBtn" class="btn" type="button">${buttonLabel}</button>

    <div id="pendingBox" class="pending-box" role="status" aria-live="polite">
      <div class="code-label">Verification Code</div>
      <div id="codeValue" class="code-value">----</div>
      <div class="status-row">
        <span class="dot" aria-hidden="true"></span>
        <span id="statusText">Check Telegram on your phone and tap Approve</span>
      </div>
    </div>

    <div id="errorBox" class="error-box" role="alert"></div>
    <button id="retryBtn" class="btn retry-btn" type="button">Try Again</button>

    <p class="footnote">${footnoteHtml}</p>
    ${supportHtml}
  </main>

  <script>
    (function () {
      var NEXT_PATH = ${safeNextJson};
      var BUTTON_LABEL = ${buttonLabelJson};
      var approveBtn = document.getElementById("approveBtn");
      var pendingBox = document.getElementById("pendingBox");
      var codeValue = document.getElementById("codeValue");
      var statusText = document.getElementById("statusText");
      var errorBox = document.getElementById("errorBox");
      var retryBtn = document.getElementById("retryBtn");
      var pollTimer = null;

      function stopPolling() {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }

      function showError(msg) {
        stopPolling();
        pendingBox.classList.remove("visible");
        errorBox.textContent = msg;
        errorBox.classList.add("visible");
        approveBtn.style.display = "none";
        retryBtn.classList.add("visible");
        retryBtn.disabled = false;
      }

      async function startRequest() {
        stopPolling();
        errorBox.classList.remove("visible");
        retryBtn.classList.remove("visible");
        approveBtn.style.display = "block";
        approveBtn.disabled = true;
        approveBtn.textContent = "Sending request...";

        try {
          var res = await fetch("/auth/request", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ next: NEXT_PATH }),
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.ok) {
            throw new Error(data.error || "Could not start sign-in request.");
          }

          approveBtn.style.display = "none";
          codeValue.textContent = data.code;
          statusText.textContent = "Check Telegram on your phone and tap Approve";
          pendingBox.classList.add("visible");

          var reqId = data.id;
          var claim = data.claim;

          pollTimer = setInterval(async function () {
            try {
              var sRes = await fetch(
                "/auth/status?id=" + encodeURIComponent(reqId) + "&claim=" + encodeURIComponent(claim),
                { credentials: "same-origin", cache: "no-store" }
              );
              if (!sRes.ok) {
                showError("Sign-in request expired. Please try again.");
                return;
              }
              var sData = await sRes.json().catch(function () { return {}; });
              if (sData.status === "approved") {
                stopPolling();
                statusText.textContent = "Approved! Signing you in...";
                window.location.replace(
                  "/auth/complete?id=" + encodeURIComponent(reqId) + "&claim=" + encodeURIComponent(claim)
                );
              } else if (sData.status === "denied") {
                showError("Sign-in request was denied in Telegram.");
              } else if (sData.status === "expired") {
                showError("Sign-in request expired. Tap below to try again.");
              }
            } catch (_e) {
              // Keep polling across transient network blips
            }
          }, 1500);
        } catch (err) {
          approveBtn.disabled = false;
          approveBtn.textContent = BUTTON_LABEL;
          showError(err && err.message ? err.message : "Could not send request.");
        }
      }

      approveBtn.addEventListener("click", startRequest);
      retryBtn.addEventListener("click", startRequest);
    })();
  </script>
</body>
</html>`;
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
  }
  return out;
}

function verifyBasicAuthHeader(authHeader) {
  const expectedPass = process.env.OPENCODE_PASSWORD || "";
  if (!expectedPass || !authHeader || !authHeader.startsWith("Basic ")) return false;
  try {
    const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 0) return false;
    const user = decoded.slice(0, colon);
    const pass = decoded.slice(colon + 1);
    if (user !== "opencode") return false;
    const a = Buffer.from(pass);
    const b = Buffer.from(expectedPass);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function timingSafeEqualSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractBearerToken(req) {
  const header = String(req?.headers?.authorization || "");
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return match ? match[1] : null;
}

function sendJsonResponse(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
}

async function readHttpBody(req, maxBytes = 64 * 1024) {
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
  return Buffer.concat(chunks).toString("utf8");
}

const VAULT_ANDROID_SURFACE_RE = /(?:android|phone|instagram|whatsapp|tiktok|okta[\s._-]*verify)/i;

function resolveVaultEventSurface(event) {
  if (String(event?.surface || "").trim().toLowerCase() === "android") return "android";
  const haystack = `${event?.site || ""} ${event?.reason || ""}`;
  if (VAULT_ANDROID_SURFACE_RE.test(haystack)) return "android";
  return "web";
}

function sanitizeHttpUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // ignore invalid URL
  }
  return "";
}

async function handleInternalVaultEvent(req, res) {
  try {
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "POST") {
      sendJsonResponse(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }

    const expectedToken = (process.env.VAULT_BROKER_TOKEN || "").trim();
    const providedToken = extractBearerToken(req);
    if (!expectedToken || !providedToken || !timingSafeEqualSecret(providedToken, expectedToken)) {
      sendJsonResponse(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }

    const rawText = await readHttpBody(req);
    let event;
    try {
      event = rawText.trim() ? JSON.parse(rawText) : {};
    } catch {
      sendJsonResponse(res, 400, { ok: false, error: "Malformed JSON body" });
      return;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      sendJsonResponse(res, 400, { ok: false, error: "Event payload must be a JSON object" });
      return;
    }

    const rawNamespace =
      typeof event.namespace === "string" ? event.namespace.trim() : "";
    let targetActorId =
      typeof event.ownerActorId === "string" && event.ownerActorId.trim()
        ? event.ownerActorId.trim()
        : null;
    if (!targetActorId && rawNamespace.startsWith("personal/")) {
      const extracted = rawNamespace.slice("personal/".length).trim();
      if (extracted) targetActorId = extracted;
    }
    const isScopedPersonalActor = Boolean(
      targetActorId &&
        targetActorId !== "owner" &&
        targetActorId !== "local-owner",
    );

    const surface = resolveVaultEventSurface(event);
    let targetChatId = null;
    if (isScopedPersonalActor) {
      targetChatId = await resolveTelegramChatIdForActor(targetActorId);
      if (!targetChatId) {
        targetChatId = await resolveTelegramChatIdForActor(targetActorId, {
          forceRefresh: true,
        });
      }
      if (!targetChatId) {
        sendJsonResponse(res, 200, {
          ok: true,
          notified: false,
          reason: "actor_telegram_not_paired",
          targetActorId,
          surface,
          hasAndroidViewer: false,
        });
        return;
      }
    } else {
      targetChatId = Array.isArray(state.allowedUserIds)
        ? state.allowedUserIds[0]
        : null;
      if (!targetChatId) {
        sendJsonResponse(res, 503, {
          ok: false,
          error: "No owner chat configured",
        });
        return;
      }
    }

    const site = String(event.site || "").trim().slice(0, 128) || "site";
    const reason = String(event.reason || "").trim().slice(0, 256);
    const username = String(event.username || "").trim().slice(0, 128);
    const requestId =
      typeof event.requestId === "string" && event.requestId.trim()
        ? event.requestId.trim().slice(0, 64)
        : "";
    const hasSavedCredential = Boolean(event.hasSavedCredential);
    const hasTotp = Boolean(event.hasTotp);
    const cardUrl = sanitizeHttpUrl(event.cardUrl);

    const lines = [`🔐 <b>Login Required:</b> <code>${escapeHtml(site)}</code>`];
    if (reason) {
      lines.push(`<b>Reason:</b> ${escapeHtml(reason)}`);
    }
    if (username) {
      lines.push(
        `<b>Account:</b> <code>${escapeHtml(username)}</code>${hasTotp ? " · 🔑 TOTP" : ""}`
      );
    }
    lines.push("");
    if (hasSavedCredential && requestId) {
      lines.push(`Tap below to approve 1-time out-of-band autofill (zero secrets enter chat).`);
    } else if (cardUrl) {
      lines.push(
        `No saved login yet. Tap below to save your sign-in details via a single-use 15-minute HTTPS login card.`
      );
    } else {
      lines.push(`Use <code>/vault</code> to review or save sign-in details out-of-band.`);
    }

    const inline_keyboard = [];
    if (hasSavedCredential && requestId) {
      inline_keyboard.push([
        { text: "✅ Approve 1-Time Autofill", callback_data: `vault:approve:${requestId}` },
        { text: "❌ Reject", callback_data: `vault:reject:${requestId}` },
      ]);
      if (cardUrl) {
        inline_keyboard.push([
          { text: "🔐 Update Credentials (Vault Card)", url: cardUrl },
        ]);
      }
    } else if (!hasSavedCredential && cardUrl) {
      inline_keyboard.push([
        { text: "🔐 Open Secure Login Card", url: cardUrl },
      ]);
    }

    let viewerUrl = "";
    const androidBridgeUrl = (process.env.ANDROID_BRIDGE_URL || "").trim();
    const androidBridgeToken = (process.env.ANDROID_BRIDGE_TOKEN || "").trim();
    if (surface === "android" && androidBridgeUrl && androidBridgeToken) {
      try {
        const session = await phoneFetch("/v1/phone/sessions", {
          method: "POST",
          body: JSON.stringify({ ttlSeconds: 600 }),
        });
        const origin = getPublicOrigin();
        viewerUrl = sanitizeHttpUrl(
          session?.viewerUrl ||
            (origin && session?.viewerPath ? `${origin}${session.viewerPath}` : "")
        );
        if (viewerUrl) {
          inline_keyboard.push([
            { text: "📱 Open Live Android Screen", url: viewerUrl },
          ]);
        }
      } catch (err) {
        console.error("Vault event Android viewer session failed:", err?.message || err);
      }
    }

    await tgSendHtmlSafe({
      chat_id: targetChatId,
      text: lines.join("\n"),
      ...(inline_keyboard.length > 0 ? { reply_markup: { inline_keyboard } } : {}),
    });

    sendJsonResponse(res, 200, {
      ok: true,
      notified: true,
      surface,
      hasAndroidViewer: Boolean(viewerUrl),
      targetChatId,
      ...(targetActorId ? { targetActorId } : {}),
    });
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    sendJsonResponse(res, status, {
      ok: false,
      error: status >= 500 ? "Internal error handling vault event" : err.message,
    });
  }
}

async function handleInternalActorRevoked(req, res) {
  try {
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "POST") {
      sendJsonResponse(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }

    const expectedToken = (process.env.OMOS_GATEWAY_TOKEN || "").trim();
    const providedToken = extractBearerToken(req);
    if (!expectedToken || !providedToken || !timingSafeEqualSecret(providedToken, expectedToken)) {
      sendJsonResponse(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }

    const rawText = await readHttpBody(req, 16 * 1024);
    let body;
    try {
      body = rawText.trim() ? JSON.parse(rawText) : {};
    } catch {
      sendJsonResponse(res, 400, { ok: false, error: "Malformed JSON body" });
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJsonResponse(res, 400, { ok: false, error: "Payload must be a JSON object" });
      return;
    }

    const actorId = typeof body.actorId === "string" ? body.actorId.trim() : "";
    if (!actorId) {
      sendJsonResponse(res, 400, { ok: false, error: "actorId is required" });
      return;
    }

    evictActorCaches(actorId);
    sendJsonResponse(res, 200, { ok: true, evicted: actorId });
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    sendJsonResponse(res, status, {
      ok: false,
      error: status >= 500 ? "Internal error handling actor revocation" : err.message,
    });
  }
}

async function handleWebLoginRequest(req, res) {
  try {
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "POST") {
      sendJsonResponse(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }

    const ownerChatId = state.allowedUserIds[0];
    if (!ownerChatId) {
      sendJsonResponse(res, 503, { ok: false, error: "Workspace owner is not configured." });
      return;
    }

    const clientIp = getWebLoginClientIp(req);
    const rate = checkWebLoginRateLimit(clientIp);
    if (!rate.allowed) {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(429, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "retry-after": String(rate.retryAfterSec),
        });
        res.end(
          JSON.stringify({
            ok: false,
            error: "Too many sign-in requests. Please wait a moment and try again.",
            retryAfterSec: rate.retryAfterSec,
          })
        );
      }
      return;
    }

    const rawText = await readHttpBody(req, 16 * 1024);
    let body = {};
    if (rawText && rawText.trim()) {
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed;
        }
      } catch {
        sendJsonResponse(res, 400, { ok: false, error: "Malformed JSON body" });
        return;
      }
    }

    pruneWebLoginRequests();
    const isAdmin = isAdminHostRequest(req);
    const safeNext = sanitizeNextPath(body.next || "/");
    const reqId = crypto.randomBytes(16).toString("hex");
    const claimToken = crypto.randomBytes(24).toString("base64url");
    const pairCode = String(crypto.randomInt(1000, 10000));
    const now = Date.now();
    const userAgent = String(req.headers?.["user-agent"] || "").slice(0, 300);

    const entry = {
      id: reqId,
      claimToken,
      pairCode,
      next: safeNext,
      isAdmin,
      status: "pending",
      epoch: state.neoAuthEpoch || 1,
      createdAt: now,
      expiresAt: now + WEB_LOGIN_TTL_MS,
      approvedBy: null,
      clientIp,
      userAgent,
      chatId: ownerChatId,
      messageId: null,
    };
    webLoginRequests.set(reqId, entry);

    const uaSummary = summarizeUserAgent(userAgent);
    const tgText = isAdmin
      ? `🛡️ <b>Fleet Admin Console Sign-In (8h)</b>\n\n` +
        `Verification code: <b><code>${escapeHtml(pairCode)}</code></b>\n` +
        `Client: <code>${escapeHtml(uaSummary)}</code> · <code>${escapeHtml(clientIp)}</code>\n` +
        `Expires in 3 minutes.`
      : `🔐 <b>Web Workspace Sign-In Request</b>\n\n` +
        `Verification code: <b><code>${escapeHtml(pairCode)}</code></b>\n` +
        `Client: <code>${escapeHtml(uaSummary)}</code> · <code>${escapeHtml(clientIp)}</code>\n` +
        `Expires in 3 minutes.`;

    try {
      const sent = await tgSendHtmlSafe({
        chat_id: ownerChatId,
        text: tgText,
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: isAdmin ? "✅ Approve Admin Sign-In" : "✅ Approve Sign-In",
                callback_data: `weblogin:approve:${reqId}`,
              },
              { text: "❌ Deny", callback_data: `weblogin:deny:${reqId}` },
            ],
          ],
        },
      });
      entry.messageId = sent?.message_id || null;
    } catch (err) {
      webLoginRequests.delete(reqId);
      sendJsonResponse(res, 502, {
        ok: false,
        error: isAdmin
          ? "Could not send approval request to Telegram. Try /admin directly."
          : "Could not send approval request to Telegram. Try /web directly.",
      });
      return;
    }

    sendJsonResponse(res, 200, {
      ok: true,
      id: reqId,
      claim: claimToken,
      code: pairCode,
      expiresInSec: Math.round(WEB_LOGIN_TTL_MS / 1000),
    });
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    sendJsonResponse(res, status, {
      ok: false,
      error: status >= 500 ? "Internal error creating sign-in request" : err.message,
    });
  }
}

function renderInvitePageHtml({ name, role, token, expiresAt, branding }) {
  const brand = normalizeBrandingResponse(branding || getDefaultBranding());
  const cssVars = brand.cssVars || deriveBrandCssVars(brand.accentColor, brand.surfaceColor);
  const companyLabel = brand.companyName;
  const workspaceBrand = companyLabel === "OmniSeed" ? "OmniSeedOS" : companyLabel;
  const safeBrand = escapeHtml(workspaceBrand);
  const safeName = escapeHtml(name || "Team Member");
  const safeRole = escapeHtml(role || "member");
  const safeTokenAttr = escapeHtmlAttr(token || "");
  const safeSupportEmail = sanitizeSupportEmail(brand.supportEmail);
  const brandMarkHtml = renderBrandMarkHtml(
    brand,
    `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
      </svg>`
  );
  let expiryNote = "Single-use invite link";
  if (expiresAt) {
    const parsed = Date.parse(expiresAt);
    if (Number.isFinite(parsed)) {
      expiryNote = `Single-use invite · Expires ${escapeHtml(new Date(parsed).toUTCString())}`;
    }
  }
  const supportHtml = safeSupportEmail
    ? `<p class="support-line">Need help? <a href="mailto:${escapeHtmlAttr(safeSupportEmail)}">${escapeHtml(safeSupportEmail)}</a></p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Welcome to ${safeBrand}</title>
  <style>
    :root {
      color-scheme: light;
      --bg: ${cssVars["--brand-surface"]};
      --card: #ffffff;
      --border: #dfe4ea;
      --text: #111827;
      --muted: #4b5563;
      --accent: ${cssVars["--brand-accent"]};
      --accent-hover: ${cssVars["--brand-accent-hover"]};
      --accent-soft: ${cssVars["--brand-accent-soft"]};
      --accent-fg: ${cssVars["--brand-accent-fg"]};
      --pill-border: #cbd5e1;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Helvetica, Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    body {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 36px 32px 28px;
      box-shadow: 0 10px 32px rgba(15, 23, 42, 0.07);
      text-align: center;
    }
    .brand {
      width: 48px;
      height: 48px;
      border-radius: 12px;
      background: var(--accent-soft);
      color: var(--accent);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 18px;
      border: 1px solid var(--border);
      overflow: hidden;
    }
    .brand-logo {
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
    }
    .role-badge {
      display: inline-flex;
      align-items: center;
      padding: 4px 11px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.02em;
      background: var(--accent-soft);
      color: var(--accent);
      border: 1px solid var(--pill-border);
      margin-bottom: 14px;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 22px;
      font-weight: 650;
      letter-spacing: -0.025em;
      line-height: 1.25;
    }
    .promise {
      margin: 0 0 24px;
      padding: 14px 16px;
      border-radius: 12px;
      background: var(--accent-soft);
      border: 1px solid var(--border);
      font-size: 13.5px;
      line-height: 1.55;
      color: var(--muted);
      text-align: left;
      display: flex;
      align-items: flex-start;
      gap: 10px;
    }
    .promise svg {
      flex: 0 0 auto;
      margin-top: 2px;
      color: var(--accent);
    }
    .btn {
      width: 100%;
      border: none;
      border-radius: 10px;
      background: var(--accent);
      color: var(--accent-fg);
      font-size: 15px;
      font-weight: 600;
      padding: 13px 18px;
      cursor: pointer;
      transition: background 0.15s ease, transform 0.05s ease;
    }
    .btn:hover { background: var(--accent-hover); }
    .btn:active { transform: translateY(1px); }
    .footnote {
      margin: 20px 0 0;
      padding-top: 14px;
      border-top: 1px solid var(--border);
      font-size: 12px;
      color: var(--muted);
    }
    .support-line {
      margin: 8px 0 0;
      font-size: 12px;
      color: var(--muted);
    }
    .support-line a {
      color: var(--accent);
      text-decoration: underline;
      text-underline-offset: 2px;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand" aria-hidden="true">
      ${brandMarkHtml}
    </div>
    <div><span class="role-badge">${safeRole}</span></div>
    <h1>Welcome to ${safeBrand}, ${safeName}</h1>
    <div class="promise" role="note">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
        <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
      </svg>
      <span>Your browser sessions, personal uploads, and private conversations stay strictly isolated to you.</span>
    </div>
    <form method="POST" action="/auth/invite/accept">
      <input type="hidden" name="token" value="${safeTokenAttr}" />
      <button type="submit" class="btn">Activate My Workspace</button>
    </form>
    <p class="footnote">${expiryNote}</p>
    ${supportHtml}
  </main>
</body>
</html>`;
}

function renderInviteErrorPageHtml(message, branding) {
  const brand = normalizeBrandingResponse(branding || getDefaultBranding());
  const cssVars = brand.cssVars || deriveBrandCssVars(brand.accentColor, brand.surfaceColor);
  const workspaceBrand = brand.companyName === "OmniSeed" ? "OmniSeedOS" : brand.companyName;
  const safeBrand = escapeHtml(workspaceBrand);
  const safeSupportEmail = sanitizeSupportEmail(brand.supportEmail);
  const safeMsg = escapeHtml(
    message ||
      "This invite link has expired or already been used. Ask your workspace admin for a fresh invite link."
  );
  const supportHtml = safeSupportEmail
    ? `<p class="support-line">Need help? <a href="mailto:${escapeHtmlAttr(safeSupportEmail)}">${escapeHtml(safeSupportEmail)}</a></p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Invite Link Unavailable · ${safeBrand}</title>
  <style>
    :root {
      color-scheme: light;
      --bg: ${cssVars["--brand-surface"]};
      --card: #ffffff;
      --border: #dfe4ea;
      --text: #111827;
      --muted: #4b5563;
      --accent: ${cssVars["--brand-accent"]};
      --accent-soft: ${cssVars["--brand-accent-soft"]};
      --danger: #991b1b;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Helvetica, Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    body {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 36px 32px 30px;
      box-shadow: 0 10px 32px rgba(15, 23, 42, 0.07);
      text-align: center;
    }
    .icon {
      width: 46px;
      height: 46px;
      border-radius: 12px;
      background: var(--accent-soft);
      color: var(--danger);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 16px;
      border: 1px solid var(--border);
    }
    h1 {
      margin: 0 0 10px;
      font-size: 20px;
      font-weight: 650;
      letter-spacing: -0.02em;
    }
    p {
      margin: 0;
      font-size: 14px;
      line-height: 1.55;
      color: var(--muted);
    }
    .support-line {
      margin-top: 16px;
      font-size: 12px;
    }
    .support-line a {
      color: var(--accent);
      text-decoration: underline;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="icon" aria-hidden="true">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10"></circle>
        <line x1="12" y1="8" x2="12" y2="12"></line>
        <line x1="12" y1="16" x2="12.01" y2="16"></line>
      </svg>
    </div>
    <h1>Invite Link Unavailable</h1>
    <p>${safeMsg}</p>
    ${supportHtml}
  </main>
</body>
</html>`;
}

function renderActorRevokedPageHtml(branding) {
  const brand = normalizeBrandingResponse(branding || getDefaultBranding());
  const cssVars = brand.cssVars || deriveBrandCssVars(brand.accentColor, brand.surfaceColor);
  const companyLabel = brand.companyName;
  const workspaceBrand = companyLabel === "OmniSeed" ? "OmniSeedOS" : companyLabel;
  const safeBrand = escapeHtml(workspaceBrand);
  const safeCompany = escapeHtml(companyLabel);
  const safeSupportEmail = sanitizeSupportEmail(brand.supportEmail);
  const bodyCopy =
    companyLabel === "OmniSeed"
      ? "Your workspace session has ended. Contact your company admin for a fresh invite link."
      : `Your ${safeCompany} workspace session has ended. Contact your company admin for a fresh invite link.`;
  const supportHtml = safeSupportEmail
    ? `<p class="support-line">Support: <a href="mailto:${escapeHtmlAttr(safeSupportEmail)}">${escapeHtml(safeSupportEmail)}</a></p>`
    : "";
  const brandMarkHtml = renderBrandMarkHtml(
    brand,
    `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
        <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
      </svg>`
  );
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Session Ended · ${safeBrand}</title>
  <style>
    :root {
      color-scheme: light;
      --bg: ${cssVars["--brand-surface"]};
      --card: #ffffff;
      --border: #e5e5e5;
      --text: #111111;
      --muted: #525252;
      --accent: ${cssVars["--brand-accent"]};
      --surface: ${cssVars["--brand-accent-soft"]};
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Helvetica, Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    body {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 36px 32px 30px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.05);
      text-align: center;
    }
    .icon {
      width: 48px;
      height: 48px;
      border-radius: 12px;
      background: var(--surface);
      color: var(--accent);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 18px;
      border: 1px solid var(--border);
      overflow: hidden;
    }
    .brand-logo {
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 20px;
      font-weight: 650;
      letter-spacing: -0.02em;
    }
    p {
      margin: 0;
      font-size: 14px;
      line-height: 1.55;
      color: var(--muted);
    }
    .support-line {
      margin-top: 12px;
      font-size: 13px;
    }
    .support-line a {
      color: var(--accent);
      text-decoration: underline;
      text-underline-offset: 2px;
    }
    .footnote {
      margin-top: 22px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      font-size: 12px;
      color: var(--muted);
    }
    .footnote a {
      color: var(--accent);
      text-decoration: underline;
      text-underline-offset: 2px;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="icon" aria-hidden="true">
      ${brandMarkHtml}
    </div>
    <h1>Workspace Session Ended</h1>
    <p>${bodyCopy}</p>
    ${supportHtml}
    <p class="footnote">Workspace owner? <a href="/auth/login">Sign in here</a></p>
  </main>
</body>
</html>`;
}

async function verifyActorSessionWithGateway(actorData) {
  const cacheKey = `${actorData.actorId}:${actorData.ep}`;
  const cacheTtlMs = getActorVerifyCacheTtlMs();
  const now = Date.now();
  if (cacheTtlMs > 0) {
    const cached = actorVerifyCache.get(cacheKey);
    if (cached && now < cached.expiresAt) {
      return { valid: true, name: cached.name, role: cached.role };
    }
    if (cached) actorVerifyCache.delete(cacheKey);

    const existingInFlight = actorVerifyInFlight.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }
  } else {
    actorVerifyCache.delete(cacheKey);
  }

  const startGen = actorVerifyRevokeGeneration;
  const runVerify = async () => {
    const { baseUrl, headers } = getGatewayConnection();
    const pathname = `/api/host/actors/${encodeURIComponent(actorData.actorId)}/verify-session?epoch=${encodeURIComponent(String(actorData.ep))}`;
    const targetUrl = new URL(pathname, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
    try {
      const res = await fetch(targetUrl, {
        method: "GET",
        headers,
      });
      if (!res.ok) {
        actorVerifyCache.delete(cacheKey);
        return { valid: false };
      }
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      if (!json || json.valid !== true) {
        actorVerifyCache.delete(cacheKey);
        return { valid: false };
      }
      const resolvedName =
        (typeof json.name === "string" && json.name.trim()) ||
        (typeof json.actor?.name === "string" && json.actor.name.trim()) ||
        actorData.name;
      const resolvedRole =
        (typeof json.fleetRole === "string" && json.fleetRole.trim()) ||
        (typeof json.actor?.fleetRole === "string" && json.actor.fleetRole.trim()) ||
        (typeof json.role === "string" && json.role.trim()) ||
        (typeof json.actor?.role === "string" && json.actor.role.trim()) ||
        actorData.role;

      if (cacheTtlMs > 0 && actorVerifyRevokeGeneration === startGen) {
        const writeNow = Date.now();
        if (actorVerifyCache.size >= ACTOR_VERIFY_CACHE_MAX_ENTRIES) {
          for (const [k, entry] of actorVerifyCache.entries()) {
            if (entry.expiresAt <= writeNow) actorVerifyCache.delete(k);
          }
          if (actorVerifyCache.size >= ACTOR_VERIFY_CACHE_MAX_ENTRIES) {
            const firstKey = actorVerifyCache.keys().next().value;
            actorVerifyCache.delete(firstKey);
          }
        }
        actorVerifyCache.set(cacheKey, {
          valid: true,
          name: resolvedName,
          role: resolvedRole,
          expiresAt: writeNow + cacheTtlMs,
        });
      }
      return { valid: true, name: resolvedName, role: resolvedRole };
    } catch {
      actorVerifyCache.delete(cacheKey);
      return { valid: false };
    }
  };

  if (cacheTtlMs <= 0) {
    return runVerify();
  }

  const inFlightPromise = runVerify().finally(() => {
    if (actorVerifyInFlight.get(cacheKey) === inFlightPromise) {
      actorVerifyInFlight.delete(cacheKey);
    }
  });
  actorVerifyInFlight.set(cacheKey, inFlightPromise);
  return inFlightPromise;
}

async function handleInviteInspectRequest(req, res, url) {
  try {
    if (isAdminHostRequest(req)) {
      res.writeHead(404, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end("Not Found");
      return;
    }
    const method = String(req.method || "GET").toUpperCase();
    if (method === "HEAD") {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }
    if (method !== "GET") {
      res.writeHead(405, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end("Method not allowed");
      return;
    }
    const token = String(url.searchParams.get("token") || "").trim();
    if (!token) {
      const branding = await getLiveBranding();
      res.writeHead(400, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
      });
      res.end(renderInviteErrorPageHtml(undefined, branding));
      return;
    }

    const { baseUrl, headers } = getGatewayConnection();
    const targetUrl = new URL(
      `/api/host/invites/inspect?token=${encodeURIComponent(token)}`,
      baseUrl.endsWith("/") ? baseUrl : baseUrl + "/"
    );
    const [gwRes, branding] = await Promise.all([
      fetch(targetUrl, {
        method: "GET",
        headers,
      }),
      getLiveBranding(),
    ]);
    const text = await gwRes.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    if (!gwRes.ok || !json || json.valid === false || json.ok === false) {
      const errStatus = gwRes.status === 400 ? 400 : 410;
      res.writeHead(errStatus, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
      });
      res.end(renderInviteErrorPageHtml(undefined, branding));
      return;
    }

    const inviteObj =
      (json.invite && typeof json.invite === "object" && json.invite) ||
      (json.actor && typeof json.actor === "object" && json.actor) ||
      json;
    const name = String(json.name || inviteObj.name || json.actor?.name || inviteObj.actorId || "Team Member").trim();
    const role = String(
      json.role || inviteObj.role || json.actor?.role || inviteObj.fleetRole || "member"
    ).trim();
    const expiresAt = json.expiresAt || inviteObj.expiresAt || null;

    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
    });
    res.end(renderInvitePageHtml({ name, role, token, expiresAt, branding }));
  } catch {
    if (!res.destroyed && !res.writableEnded) {
      const branding = await getLiveBranding().catch(() => getDefaultBranding());
      res.writeHead(410, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
      });
      res.end(renderInviteErrorPageHtml(undefined, branding));
    }
  }
}

async function handleInviteAcceptRequest(req, res) {
  try {
    if (isAdminHostRequest(req)) {
      res.writeHead(404, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end("Not Found");
      return;
    }
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "POST") {
      res.writeHead(405, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end("Method not allowed");
      return;
    }

    const rawText = await readHttpBody(req, 16 * 1024);
    const contentType = String(req.headers?.["content-type"] || "").toLowerCase();
    let token = "";
    if (contentType.includes("application/json") || rawText.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed.token === "string") {
          token = parsed.token.trim();
        }
      } catch {
        token = "";
      }
    } else {
      try {
        const params = new URLSearchParams(rawText);
        token = String(params.get("token") || "").trim();
      } catch {
        token = "";
      }
    }

    if (!token) {
      res.writeHead(400, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
      });
      res.end(renderInviteErrorPageHtml());
      return;
    }

    const { baseUrl, headers } = getGatewayConnection();
    const targetUrl = new URL(
      "/api/host/invites/accept",
      baseUrl.endsWith("/") ? baseUrl : baseUrl + "/"
    );
    const gwRes = await fetch(targetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ token }),
    });
    const text = await gwRes.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    if (!gwRes.ok || !json || json.ok === false || json.valid === false) {
      const errStatus = gwRes.status === 400 ? 400 : 410;
      res.writeHead(errStatus, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
      });
      res.end(renderInviteErrorPageHtml());
      return;
    }

    const actorObj =
      (json.actor && typeof json.actor === "object" && json.actor) ||
      (json.invite && typeof json.invite === "object" && json.invite) ||
      json;
    const actorId = String(json.actorId || actorObj.actorId || "").trim();
    if (!actorId) {
      res.writeHead(410, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
      });
      res.end(renderInviteErrorPageHtml());
      return;
    }

    const name = String(json.name || actorObj.name || actorId).trim();
    const role = String(
      json.fleetRole || actorObj.fleetRole || json.role || actorObj.role || "member"
    ).trim();
    const rawEpoch = json.grantEpoch ?? json.ep ?? actorObj.grantEpoch ?? actorObj.ep;
    const ep = Number.isFinite(Number(rawEpoch)) ? Number(rawEpoch) : 1;

    const cookieVal = mintActorCookie({ actorId, name, role, ep });
    res.writeHead(302, {
      Location: "/?onboarding=1",
      "Set-Cookie": [
        buildActorAuthSetCookie(cookieVal),
        buildNeoAuthSetCookie("", 0),
      ],
      "Cache-Control": "no-store",
    });
    res.end();
  } catch (err) {
    if (!res.destroyed && !res.writableEnded) {
      const status = Number.isInteger(err?.status) ? err.status : 410;
      res.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
      });
      res.end(renderInviteErrorPageHtml());
    }
  }
}

function respondUnauthenticatedAuthCheck(
  req,
  res,
  { isAdminHost, method, clearActorCookie = false, revokedActor = false }
) {
  const forwardedUri = String(req.headers?.["x-forwarded-uri"] || "");
  const forwardedMethod = String(req.headers?.["x-forwarded-method"] || method || "GET").toUpperCase();
  const acceptHeader = String(req.headers?.accept || "").toLowerCase();
  const upgradeHeader = String(req.headers?.upgrade || "").toLowerCase();
  const isApiOrWs =
    forwardedUri === "/api" ||
    forwardedUri.startsWith("/api/") ||
    forwardedUri.startsWith("/websockify") ||
    upgradeHeader === "websocket";
  const isBrowserHtmlNav =
    (forwardedMethod === "GET" || forwardedMethod === "HEAD") &&
    acceptHeader.includes("text/html") &&
    !isApiOrWs;

  if (isBrowserHtmlNav) {
    const safeNext = sanitizeNextPath(forwardedUri || "/");
    const location =
      revokedActor && !isAdminHost
        ? "/auth/login?revoked=1"
        : `/auth/login?next=${encodeURIComponent(safeNext)}`;
    const headers = {
      Location: location,
      "Cache-Control": "no-store",
    };
    if (clearActorCookie) {
      headers["Set-Cookie"] = buildActorAuthSetCookie("", 0);
    }
    res.writeHead(302, headers);
    res.end();
    return;
  }

  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  if (clearActorCookie) {
    headers["Set-Cookie"] = buildActorAuthSetCookie("", 0);
  }
  if (revokedActor && !isAdminHost) {
    res.writeHead(401, headers);
    res.end(
      JSON.stringify({
        ok: false,
        error: "session_revoked",
        message: "Your workspace session has ended. Contact your company admin for a fresh invite link.",
      })
    );
    return;
  }
  res.writeHead(403, headers);
  res.end(
    JSON.stringify({
      ok: false,
      error: "unauthorized",
      message: isAdminHost
        ? "Admin authentication required."
        : "Authentication required.",
    })
  );
}

async function handleActorAuthCheck(req, res, rawActorCookie, method) {
  try {
    const actorData = verifyActorCookie(rawActorCookie);
    if (!actorData) {
      respondUnauthenticatedAuthCheck(req, res, {
        isAdminHost: false,
        method,
        clearActorCookie: true,
        revokedActor: true,
      });
      return;
    }

    const verified = await verifyActorSessionWithGateway(actorData);
    if (!verified.valid) {
      respondUnauthenticatedAuthCheck(req, res, {
        isAdminHost: false,
        method,
        clearActorCookie: true,
        revokedActor: true,
      });
      return;
    }

    const resolvedName = verified.name || actorData.name;
    const resolvedRole = verified.role || actorData.role;
    const okHeaders = {
      "cache-control": "no-store",
      "X-Omos-Actor-Id": sanitizeHttpHeaderValue(actorData.actorId),
      "X-Omos-Actor-Name": sanitizeHttpHeaderValue(resolvedName),
      "X-Omos-Actor-Role": sanitizeHttpHeaderValue(resolvedRole),
    };
    if (actorData.exp - Date.now() < ACTOR_COOKIE_ROLL_THRESHOLD_MS) {
      okHeaders["Set-Cookie"] = buildActorAuthSetCookie(
        mintActorCookie({
          actorId: actorData.actorId,
          name: resolvedName,
          role: resolvedRole,
          ep: actorData.ep,
        })
      );
    }
    res.writeHead(200, okHeaders);
    res.end("OK");
  } catch {
    if (!res.destroyed && !res.writableEnded) {
      respondUnauthenticatedAuthCheck(req, res, {
        isAdminHost: false,
        method,
        clearActorCookie: true,
        revokedActor: true,
      });
    }
  }
}

async function handleActorLoginRedirectCheck(req, res, rawActorCookie, safeNext) {
  try {
    const actorData = verifyActorCookie(rawActorCookie);
    if (actorData) {
      const verified = await verifyActorSessionWithGateway(actorData);
      if (verified.valid) {
        const headers = {
          Location: safeNext,
          "Cache-Control": "no-store",
        };
        if (actorData.exp - Date.now() < ACTOR_COOKIE_ROLL_THRESHOLD_MS) {
          headers["Set-Cookie"] = buildActorAuthSetCookie(
            mintActorCookie({
              actorId: actorData.actorId,
              name: verified.name || actorData.name,
              role: verified.role || actorData.role,
              ep: actorData.ep,
            })
          );
        }
        res.writeHead(302, headers);
        res.end();
        return;
      }
    }
    const branding = await getLiveBranding();
    res.writeHead(401, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "Set-Cookie": buildActorAuthSetCookie("", 0),
    });
    res.end(renderActorRevokedPageHtml(branding));
  } catch {
    if (!res.destroyed && !res.writableEnded) {
      const branding = await getLiveBranding().catch(() => getDefaultBranding());
      res.writeHead(401, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "Set-Cookie": buildActorAuthSetCookie("", 0),
      });
      res.end(renderActorRevokedPageHtml(branding));
    }
  }
}

async function handleNeoAuthRequest(req, res) {
  const url = new URL(req.url || "/", "http://localhost");
  if (url.pathname === "/internal/vault-event") {
    return handleInternalVaultEvent(req, res);
  }
  if (url.pathname === "/internal/actor-revoked") {
    return handleInternalActorRevoked(req, res);
  }

  const currentEpoch = state.neoAuthEpoch || 1;
  const method = String(req.method || "GET").toUpperCase();
  const isAdminHost = isAdminHostRequest(req);

  // Strict origin-separated cookie reader:
  // - admin.<PUBLIC_HOST> accepts ONLY omos_admin_auth (k: "admin_c", 8h rolling < 4h)
  // - <PUBLIC_HOST> accepts ONLY neo_auth (k: "c", 30d rolling < 15d)
  // ZERO cross-origin cookie acceptance.
  function verifyHostCookie(reqObj) {
    const cookies = parseCookies(reqObj.headers?.cookie);
    if (isAdminHost) {
      const data = verifyHmacToken(cookies.omos_admin_auth);
      if (data && data.k === "admin_c" && data.ep === currentEpoch) {
        return data;
      }
      return null;
    }
    const data = verifyHmacToken(cookies.neo_auth);
    if (data && data.k === "c" && data.ep === currentEpoch) {
      return data;
    }
    return null;
  }

  function maybeBuildRollingSetCookie(cookieData) {
    if (isAdminHost) {
      if (cookieData.exp - Date.now() < ADMIN_COOKIE_ROLL_THRESHOLD_MS) {
        return buildAdminAuthSetCookie(mintAdminCookie(cookieData.u));
      }
      return null;
    }
    if (cookieData.exp - Date.now() < NEO_COOKIE_ROLL_THRESHOLD_MS) {
      return buildNeoAuthSetCookie(mintNeoCookie(cookieData.u));
    }
    return null;
  }

  // Employee single-use invite endpoints (strictly on PUBLIC_HOST, never on ADMIN_HOST)
  if (url.pathname === "/auth/invite") {
    return handleInviteInspectRequest(req, res, url);
  }
  if (url.pathname === "/auth/invite/accept") {
    return handleInviteAcceptRequest(req, res);
  }

  // Owner web / Fleet Admin sign-in endpoints (/auth/*)
  if (url.pathname === "/auth/login") {
    const safeNext = sanitizeNextPath(url.searchParams.get("next") || "/");
    const isRevokedView = !isAdminHost && url.searchParams.get("revoked") === "1";
    const cookieData = verifyHostCookie(req);
    if (cookieData) {
      const headers = {
        Location: safeNext,
        "Cache-Control": "no-store",
      };
      const refreshed = maybeBuildRollingSetCookie(cookieData);
      if (refreshed) headers["Set-Cookie"] = refreshed;
      res.writeHead(302, headers);
      res.end();
      return;
    }
    if (!isAdminHost) {
      const cookies = parseCookies(req.headers?.cookie);
      if (isRevokedView) {
        const branding = await getLiveBranding();
        const headers = {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff",
        };
        if (cookies.omos_actor_auth) {
          headers["Set-Cookie"] = buildActorAuthSetCookie("", 0);
        }
        res.writeHead(401, headers);
        res.end(renderActorRevokedPageHtml(branding));
        return;
      }
      if (cookies.omos_actor_auth) {
        return handleActorLoginRedirectCheck(req, res, cookies.omos_actor_auth, safeNext);
      }
    }
    const branding = await getLiveBranding();
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
    });
    res.end(renderWebLoginPageHtml(safeNext, { isAdmin: isAdminHost, branding }));
    return;
  }

  if (url.pathname === "/auth/request") {
    return handleWebLoginRequest(req, res);
  }

  if (url.pathname === "/auth/status") {
    if (method !== "GET" && method !== "HEAD") {
      sendJsonResponse(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    pruneWebLoginRequests();
    const id = String(url.searchParams.get("id") || "").trim();
    const claim = String(url.searchParams.get("claim") || "").trim();
    const entry = id ? webLoginRequests.get(id) : null;
    if (!entry) {
      sendJsonResponse(res, 404, { ok: false, error: "Sign-in request not found" });
      return;
    }
    if (Boolean(entry.isAdmin) !== isAdminHost) {
      sendJsonResponse(res, 403, { ok: false, error: "Sign-in request origin mismatch" });
      return;
    }
    if (!timingSafeEqualSecret(claim, entry.claimToken)) {
      sendJsonResponse(res, 403, { ok: false, error: "Invalid claim token" });
      return;
    }
    if (entry.epoch !== currentEpoch) {
      entry.status = "expired";
    } else if (entry.status === "pending" && Date.now() >= entry.expiresAt) {
      entry.status = "expired";
    }
    sendJsonResponse(res, 200, { status: entry.status });
    return;
  }

  if (url.pathname === "/auth/complete") {
    if (method !== "GET") {
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Method not allowed");
      return;
    }
    pruneWebLoginRequests();
    const id = String(url.searchParams.get("id") || "").trim();
    const claim = String(url.searchParams.get("claim") || "").trim();
    if (!id || !claim) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Missing sign-in parameters.");
      return;
    }
    const entry = webLoginRequests.get(id);
    if (!entry) {
      res.writeHead(410, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Sign-in request expired or already used.");
      return;
    }
    if (Boolean(entry.isAdmin) !== isAdminHost) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Sign-in request origin mismatch.");
      return;
    }
    if (!timingSafeEqualSecret(claim, entry.claimToken)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Invalid sign-in claim.");
      return;
    }
    if (
      entry.status !== "approved" ||
      entry.epoch !== currentEpoch ||
      Date.now() >= entry.expiresAt
    ) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Sign-in request is not approved or has expired.");
      return;
    }
    // Single-use consume
    webLoginRequests.delete(id);
    const approvedUid = entry.approvedBy || state.allowedUserIds[0] || 0;
    const setCookieHeader = isAdminHost
      ? buildAdminAuthSetCookie(mintAdminCookie(approvedUid))
      : buildNeoAuthSetCookie(mintNeoCookie(approvedUid));
    const redirectTo = sanitizeNextPath(entry.next);
    res.writeHead(302, {
      Location: redirectTo,
      "Set-Cookie": setCookieHeader,
      "Cache-Control": "no-store",
    });
    res.end();
    return;
  }

  if (url.pathname === "/auth/logout") {
    if (method !== "GET" && method !== "POST") {
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Method not allowed");
      return;
    }
    const cookies = parseCookies(req.headers?.cookie);
    const clearCookies = isAdminHost
      ? buildAdminAuthSetCookie("", 0)
      : cookies.omos_actor_auth
        ? [buildNeoAuthSetCookie("", 0), buildActorAuthSetCookie("", 0)]
        : buildNeoAuthSetCookie("", 0);
    res.writeHead(302, {
      Location: "/auth/login",
      "Set-Cookie": clearCookies,
      "Cache-Control": "no-store",
    });
    res.end();
    return;
  }

  const token = url.searchParams.get("t");
  const isWebLoginPath = url.pathname === "/" || url.pathname === "/web" || url.pathname === "/web/";

  if (token) {
    if (method === "HEAD") {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }
    pruneUsedJtis();
    const verified = verifyHmacToken(token);
    if (isAdminHost) {
      if (
        verified &&
        verified.k === "admin_t" &&
        verified.ep === currentEpoch &&
        verified.jti &&
        !usedNeoTokenJtis.has(verified.jti)
      ) {
        usedNeoTokenJtis.set(verified.jti, verified.exp);
        const cookieVal = mintAdminCookie(verified.u);
        res.writeHead(302, {
          Location: "/",
          "Set-Cookie": buildAdminAuthSetCookie(cookieVal),
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }
      res.writeHead(403, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(
        "<h3>Link expired or already used</h3><p>Send <code>/admin</code> in Telegram for a fresh Fleet Admin link.</p>"
      );
      return;
    }

    if (
      verified &&
      verified.k === "t" &&
      verified.ep === currentEpoch &&
      verified.jti &&
      !usedNeoTokenJtis.has(verified.jti)
    ) {
      usedNeoTokenJtis.set(verified.jti, verified.exp);
      const cookieVal = mintNeoCookie(verified.u);
      const redirectLocation = isWebLoginPath
        ? "/"
        : "/neo/vnc.html?autoconnect=1&resize=scale&reconnect=1&reconnect_delay=1000&path=neo/websockify";
      res.writeHead(302, {
        Location: redirectLocation,
        "Set-Cookie": buildNeoAuthSetCookie(cookieVal),
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }
    res.writeHead(403, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(
      isWebLoginPath
        ? "<h3>Link expired or already used</h3><p>Send <code>/web</code> in Telegram for a fresh link.</p>"
        : "<h3>Link expired or already used</h3><p>Send <code>/neo</code> in Telegram for a fresh link.</p>"
    );
    return;
  }

  // On PUBLIC_HOST ONLY: prefer an active per-actor omos_actor_auth cookie so
  // activating an employee invite cleanly takes precedence over any older owner cookie.
  // CRITICAL 3-ORIGIN SECURITY: ADMIN_HOST strictly rejects omos_actor_auth and Basic auth;
  // ONLY omos_admin_auth is ever accepted on ADMIN_HOST.
  if (!isAdminHost) {
    const cookies = parseCookies(req.headers?.cookie);
    if (cookies.omos_actor_auth) {
      return handleActorAuthCheck(req, res, cookies.omos_actor_auth, method);
    }
  }

  const cookieData = verifyHostCookie(req);
  if (cookieData) {
    const okHeaders = { "cache-control": "no-store" };
    if (!isAdminHost) {
      let resolvedActorId = "local-owner";
      let resolvedActorName = "Workspace owner";
      let resolvedActorRole = "owner";
      if (process.env.OMOS_FLEET_MULTI_ACTOR === "1" && cookieData.u) {
        const pairedActor = await resolveFleetActorForTelegramUser(cookieData.u);
        if (pairedActor && pairedActor.status === "active" && pairedActor.actorId) {
          const safeId = sanitizeHttpHeaderValue(pairedActor.actorId);
          if (safeId) {
            resolvedActorId = safeId;
            resolvedActorName =
              sanitizeHttpHeaderValue(pairedActor.name || safeId) || safeId;
            resolvedActorRole =
              sanitizeHttpHeaderValue(
                pairedActor.fleetRole || pairedActor.role || "owner"
              ) || "owner";
          }
        }
      }
      okHeaders["X-Omos-Actor-Id"] = resolvedActorId;
      okHeaders["X-Omos-Actor-Name"] = resolvedActorName;
      okHeaders["X-Omos-Actor-Role"] = resolvedActorRole;
    }
    const refreshed = maybeBuildRollingSetCookie(cookieData);
    if (refreshed) okHeaders["Set-Cookie"] = refreshed;
    res.writeHead(200, okHeaders);
    res.end("OK");
    return;
  }

  if (!isAdminHost && verifyBasicAuthHeader(req.headers?.authorization)) {
    res.writeHead(200, {
      "cache-control": "no-store",
      "X-Omos-Actor-Id": "local-owner",
      "X-Omos-Actor-Name": "Workspace owner",
      "X-Omos-Actor-Role": "owner",
    });
    res.end("OK");
    return;
  }

  // Unauthenticated /auth-check: redirect interactive browser HTML page navigations
  // to the clean /auth/login screen; keep API/WebSocket/non-HTML callers on 403.
  respondUnauthenticatedAuthCheck(req, res, { isAdminHost, method });
}

function startNeoAuthServer() {
  const server = http.createServer(handleNeoAuthRequest);
  // Tune HTTP keep-alive & backlog for 5,000+ concurrent employee forward_auth
  // checks behind Caddy without premature 5s idle socket resets or SYN drops.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;
  server.maxRequestsPerSocket = 0;
  server.listen({ port: NEO_AUTH_PORT, host: "0.0.0.0", backlog: 2048 }, () => {
    console.log(`Neo auth server listening on 0.0.0.0:${NEO_AUTH_PORT}`);
  });
  return server;
}

function getWebSignedUrl(userId) {
  const origin = getPublicOrigin();
  if (!origin) return "";
  return `${origin}/?t=${encodeURIComponent(mintNeoToken(userId))}`;
}

function getAdminSignedUrl(userId) {
  const adminHost = getAdminHost();
  if (!adminHost) return "";
  return `https://${adminHost}/?t=${encodeURIComponent(mintAdminToken(userId))}`;
}

function getNeoSignedUrl(userId) {
  const base = getNeoPublicUrl();
  if (!base) return "";
  try {
    const u = new URL(base);
    u.searchParams.set("t", mintNeoToken(userId));
    return u.toString();
  } catch {
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}t=${encodeURIComponent(mintNeoToken(userId))}`;
  }
}

function getPublicWorkspaceOrigin() {
  const host = String(process.env.PUBLIC_HOST || "").trim();
  if (!host) return "";
  return /^https?:\/\//i.test(host)
    ? host.replace(/\/+$/, "")
    : `https://${host}`;
}

function getPublicWorkspaceUrl() {
  const origin = getPublicWorkspaceOrigin();
  return origin ? `${origin}/` : "";
}

function getPublicBrowserUrl() {
  const origin = getPublicWorkspaceOrigin();
  return origin ? `${origin}/browser` : "";
}

function buildInlineWebButton(text, targetUrl, { isGroup = false } = {}) {
  const cleanUrl = String(targetUrl || "").trim();
  if (!isGroup && /^https:\/\//i.test(cleanUrl)) {
    return { text, web_app: { url: cleanUrl } };
  }
  return { text, url: cleanUrl };
}

function buildNeoKeyboard(chatId, userId, includeUrlFallback = true) {
  const signedUrl = getNeoSignedUrl(userId);
  if (!signedUrl) return null;
  if (Number(chatId) > 0) {
    const row = [{ text: "📱 Open Browser in Telegram", web_app: { url: signedUrl } }];
    if (includeUrlFallback) {
      return {
        inline_keyboard: [row, [{ text: "🌐 Open in External Browser", url: signedUrl }]],
      };
    }
    return { inline_keyboard: [row] };
  }
  return {
    inline_keyboard: [[{ text: "🌐 Open Browser", url: signedUrl }]],
  };
}

function buildUiKeyboard(chatId, userId, branding = null) {
  const companyName = String(branding?.companyName || "").trim();
  const wsLabel = companyName ? `Open ${companyName} Workspace` : "Open Workspace";
  const isGroup = Number(chatId) < 0;
  const rows = [[buildInlineWebButton(`🌐 ${wsLabel}`, getOpenCodePublicUrl(), { isGroup })]];
  const neoKb = buildNeoKeyboard(chatId, userId, false);
  if (neoKb) {
    rows.push(...neoKb.inline_keyboard);
  }
  return { inline_keyboard: rows };
}

function shouldAttachNeoButton(rawText) {
  if ((!getNeoPublicUrl() && !getPublicBrowserUrl()) || !rawText) return false;
  return /(?:^|\s)\/(?:neo|browser)\b|\b(?:browseros\s+neo|neo\s+browser|private\s+browser)\b/i.test(rawText);
}

const BROWSER_TOOL_NAME_RE =
  /(?:mcp[_-]?browseros[-_]?neo|browseros[-_]?neo|^browser[._-]|browser[_-](?:open|navigate|act|snapshot|read|click|screenshot|tabs|run))/i;

function didTurnUseBrowserTools(toolSteps = [], toolsUsed = []) {
  if (Array.isArray(toolSteps)) {
    for (const step of toolSteps) {
      const candidate = String(step?.name || step?.tool || step?.title || "").trim();
      if (candidate && BROWSER_TOOL_NAME_RE.test(candidate)) return true;
    }
  }
  if (Array.isArray(toolsUsed)) {
    for (const name of toolsUsed) {
      const candidate = String(name || "").trim();
      if (candidate && BROWSER_TOOL_NAME_RE.test(candidate)) return true;
    }
  }
  return false;
}

function buildOpenBrowserKeyboard(chatId, userId, isGroup = false) {
  if (isGroup) return null;
  const browserUrl = getPublicBrowserUrl();
  if (browserUrl) {
    return {
      inline_keyboard: [[buildInlineWebButton("🌐 Open Browser", browserUrl, { isGroup: false })]],
    };
  }
  if (state.allowedUserIds.includes(userId)) {
    return buildNeoKeyboard(chatId, userId, false);
  }
  return null;
}

const INTERNAL_XML_ENVELOPE_TAGS = [
  "branch_handoff",
  "thread_repo_status",
  "company_promotion_hint",
  "omos_realisation_assignment",
  "vault_login_hint",
  "personal_uploads",
  "uploaded_files",
  "group_speaker_context",
  "system-reminder",
  "system-update",
];

function stripInternalXmlEnvelopes(rawText) {
  if (typeof rawText !== "string" || !rawText) return "";
  let text = rawText;
  for (const tag of INTERNAL_XML_ENVELOPE_TAGS) {
    const escaped = tag.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
    const pairedRe = new RegExp(
      `<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}>`,
      "gi",
    );
    text = text.replace(pairedRe, "");
    const openOnlyRe = new RegExp(`<${escaped}(?:\\s[^>]*)?>`, "gi");
    const closeOnlyRe = new RegExp(`<\\/${escaped}>`, "gi");
    text = text.replace(openOnlyRe, "").replace(closeOnlyRe, "");
  }
  return text;
}

function sanitizeUserFacingReplyText(rawText) {
  if (typeof rawText !== "string" || !rawText) return "";
  return stripInternalXmlEnvelopes(rawText)
    .replace(
      /`?(?:[A-Za-z0-9._/-]*\/)?runtime\/conversations\/[a-f0-9]{16,128}\.json`?/gi,
      "",
    )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function scopeKey(chatId, threadId) {
  return `${chatId}:${threadId || 0}`;
}

function isGroupChat(chat) {
  const t = typeof chat === "string" ? chat : chat?.type;
  return t === "group" || t === "supergroup";
}

function repoIdForScope(chatId, threadId, chatType = "private") {
  if (threadId) return `topic:${chatId}:${threadId}`;
  if (isGroupChat(chatType)) return `group:${chatId}`;
  return `dm:${chatId}`;
}

function extractTelegramSender(msg) {
  const from = msg?.from;
  if (!from || typeof from !== "object") return null;
  const id = from.id !== undefined && from.id !== null ? String(from.id) : null;
  const nameParts = [from.first_name, from.last_name]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean);
  const username =
    typeof from.username === "string" && from.username.trim()
      ? from.username.trim().replace(/^@+/, "")
      : null;
  const name = nameParts.join(" ") || (username ? `@${username}` : id);
  if (!id && !name && !username) return null;
  return { id, name, username };
}

function escapeRegExpLiteral(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shouldHandleGroupMessage(
  msg,
  {
    botId = null,
    botUsername = null,
    isKnownBotTurn = false,
    isPendingForm = false,
    isDedicatedBranchTopic = false,
  } = {}
) {
  if (!msg || !msg.chat) return false;
  if (!isGroupChat(msg.chat)) return true;
  if (msg.from?.is_bot) return false;

  // 1. Inside a dedicated auto-created branch topic (non-bot human message)
  if (isDedicatedBranchTopic) return true;

  // 2. Swipe-reply to bot message, tracked bot turn, or pending interactive form
  if (isPendingForm || isKnownBotTurn) return true;
  const replyFrom = msg.reply_to_message?.from;
  if (botId !== null && botId !== undefined && replyFrom?.id !== undefined && replyFrom?.id !== null) {
    if (Number(replyFrom.id) === Number(botId)) return true;
  }
  const cleanBot =
    typeof botUsername === "string" && botUsername.trim()
      ? botUsername.trim().replace(/^@+/, "").toLowerCase()
      : "";
  if (
    cleanBot &&
    typeof replyFrom?.username === "string" &&
    replyFrom.username.trim().toLowerCase() === cleanBot
  ) {
    return true;
  }

  const rawText = typeof msg.text === "string" ? msg.text : typeof msg.caption === "string" ? msg.caption : "";
  const trimmed = rawText.trim();

  // 3. Slash command addressed to the bot (/cmd or /cmd@<botUsername>, ignoring /cmd@OtherBot!)
  const cmdMatch = trimmed.match(/^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s|$)/);
  if (cmdMatch) {
    const targetBot = cmdMatch[2] ? cmdMatch[2].toLowerCase() : "";
    if (targetBot) {
      return Boolean(cleanBot && targetBot === cleanBot);
    }
    return true;
  }

  // 4. Explicit @mention in Telegram entities or raw text/caption
  const entities = [
    ...(Array.isArray(msg.entities) ? msg.entities : []),
    ...(Array.isArray(msg.caption_entities) ? msg.caption_entities : []),
  ];
  for (const ent of entities) {
    if (!ent || typeof ent !== "object") continue;
    if (ent.type === "mention" && cleanBot && typeof ent.offset === "number" && typeof ent.length === "number") {
      const slice = rawText.slice(ent.offset, ent.offset + ent.length).toLowerCase();
      if (slice === `@${cleanBot}`) return true;
    }
    if (ent.type === "text_mention" && ent.user) {
      if (
        botId !== null &&
        botId !== undefined &&
        ent.user.id !== undefined &&
        Number(ent.user.id) === Number(botId)
      ) {
        return true;
      }
      if (
        cleanBot &&
        typeof ent.user.username === "string" &&
        ent.user.username.trim().toLowerCase() === cleanBot
      ) {
        return true;
      }
    }
  }

  if (cleanBot && rawText) {
    const mentionRe = new RegExp(`(^|[^A-Za-z0-9_])@${escapeRegExpLiteral(cleanBot)}(?![A-Za-z0-9_])`, "i");
    if (mentionRe.test(rawText)) return true;
  }

  return false;
}

function stripBotMention(text, botUsername) {
  const raw = String(text || "");
  if (!raw.trim()) return "";
  const cleanBot =
    typeof botUsername === "string" && botUsername.trim()
      ? botUsername.trim().replace(/^@+/, "")
      : "";
  if (!cleanBot) return raw.trim();
  const escaped = escapeRegExpLiteral(cleanBot);
  // 1. Normalize `/cmd@botUsername` -> `/cmd`
  let out = raw.replace(new RegExp(`^(\\s*\\/[A-Za-z0-9_]+)@${escaped}(?=\\s|$)`, "i"), "$1");
  // 2. Remove standalone `@botUsername` mentions
  out = out.replace(
    new RegExp(`(^|[\\s(\\[{"'])@${escaped}(?=$|[\\s,.:;!?\\)\\]}"'])`, "gi"),
    "$1"
  );
  // Trim leading punctuation/spaces left behind by a leading mention (e.g., "@bot, hello" -> "hello")
  out = out.replace(/^[\s,:;-]+(?=\S)/, "");
  return out
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .join("\n")
    .trim();
}

function formatSquashMergeSummary(assistantText, userText = "") {
  const cleaned = String(assistantText || "")
    .replace(/\u2014/g, " - ")
    .replace(/```[\s\S]*?```/g, "[code block]")
    .replace(/~~~[\s\S]*?~~~/g, "[code block]")
    .trim();
  if (cleaned) {
    const rawLines = cleaned
      .split(/\r?\n/)
      .map((line) => line.replace(/^#{1,6}\s+/, "").trim())
      .filter((line) => line.length > 0 && !/^[-*_]{3,}$/.test(line));
    const picked = [];
    let totalChars = 0;
    for (const line of rawLines) {
      const compact =
        line.length <= 140 ? line : line.slice(0, 137).trimEnd() + "...";
      if (!compact) continue;
      if (totalChars + compact.length > 460 && picked.length > 0) break;
      picked.push(compact);
      totalChars += compact.length + 1;
      if (picked.length >= 5) break;
    }
    if (picked.length > 0) return picked.join("\n");
  }
  const req = String(userText || "").replace(/\s+/g, " ").trim().slice(0, 120);
  return req ? `Completed: ${req}` : "Completed.";
}

const MAX_BRANCH_TOPICS = 500;

function rememberBranchTopic(chatId, threadId, { repoId, branch, branchTitle = null }) {
  if (!chatId || !threadId || !repoId || !branch) return;
  if (!state.branchTopics || typeof state.branchTopics !== "object") {
    state.branchTopics = {};
  }
  if (!state.branchTopicByBranch || typeof state.branchTopicByBranch !== "object") {
    state.branchTopicByBranch = {};
  }
  const threadKey = `${chatId}:${threadId}`;
  const branchKey = `${repoId}::${branch}`;
  state.branchTopics[threadKey] = {
    repoId,
    branch,
    branchTitle: branchTitle || branch,
  };
  state.branchTopicByBranch[branchKey] = Number(threadId);

  const keys = Object.keys(state.branchTopics);
  if (keys.length > MAX_BRANCH_TOPICS) {
    for (const k of keys.slice(0, keys.length - MAX_BRANCH_TOPICS)) {
      const evicted = state.branchTopics[k];
      if (evicted?.repoId && evicted?.branch) {
        const revKey = `${evicted.repoId}::${evicted.branch}`;
        if (String(state.branchTopicByBranch[revKey]) === k.split(":")[1]) {
          delete state.branchTopicByBranch[revKey];
        }
      }
      delete state.branchTopics[k];
    }
  }
  const revKeys = Object.keys(state.branchTopicByBranch);
  if (revKeys.length > MAX_BRANCH_TOPICS) {
    for (const k of revKeys.slice(0, revKeys.length - MAX_BRANCH_TOPICS)) {
      delete state.branchTopicByBranch[k];
    }
  }
  saveState(state);
}

function getBranchTopicByThread(chatId, threadId) {
  if (!chatId || !threadId || !state.branchTopics) return null;
  return state.branchTopics[`${chatId}:${threadId}`] || null;
}

function getBranchTopicThreadId(repoId, branch) {
  if (!repoId || !branch || !state.branchTopicByBranch) return null;
  const tid = state.branchTopicByBranch[`${repoId}::${branch}`];
  return tid !== undefined && tid !== null ? tid : null;
}

function isBranchHeadersEnabled() {
  return process.env.TELEGRAM_SHOW_BRANCH_HEADERS === "1";
}

function formatBranchBadgeHtml(branch) {
  if (!isBranchHeadersEnabled()) return "";
  if (!branch || branch === "main") return "";
  return `🌿 <code>${escapeHtml(branch)}</code>`;
}

function formatTrustBadgeHtml(trustTier, branch) {
  if (!isBranchHeadersEnabled()) return "";
  const tier =
    trustTier === "shared" || trustTier === "untrusted" ? trustTier : "private";
  const hasStreamBranch = Boolean(branch && branch !== "main");
  if (tier === "private") {
    return hasStreamBranch ? `🌿 <code>${escapeHtml(branch)}</code>` : "";
  }
  if (tier === "shared") {
    return hasStreamBranch
      ? `👥 🌿 <code>${escapeHtml(branch)}</code>`
      : `👥 <code>main</code>`;
  }
  if (hasStreamBranch && branch !== "stream/guest") {
    return `🌐 🌿 <code>${escapeHtml(branch)}</code>`;
  }
  return `🌐 <code>guest</code>`;
}

function rememberMessageTurn(chatId, messageId, meta = {}) {
  if (!messageId || !meta) return;
  const turnId = meta.turnId || null;
  const branch = meta.branch || "main";
  if (!turnId && (!branch || branch === "main")) return;
  if (!state.turnByMessage || typeof state.turnByMessage !== "object") {
    state.turnByMessage = {};
  }
  state.turnByMessage[`${chatId}:${messageId}`] = {
    turnId,
    branch,
    ...(meta.branchTitle ? { branchTitle: meta.branchTitle } : {}),
    ...(meta.repoId ? { repoId: meta.repoId } : {}),
    ...(meta.sessionID ? { sessionID: meta.sessionID } : {}),
  };
  const keys = Object.keys(state.turnByMessage);
  if (keys.length > 1000) {
    for (const k of keys.slice(0, keys.length - 1000)) {
      delete state.turnByMessage[k];
    }
  }
  saveState(state);
}

function getMessageTurn(chatId, messageId) {
  if (!messageId || !state.turnByMessage) return null;
  return state.turnByMessage[`${chatId}:${messageId}`] || null;
}

function findScopeForSession(sessionID, visited = new Set()) {
  if (!sessionID || visited.has(sessionID)) return null;
  visited.add(sessionID);
  if (scopeBySession.has(sessionID)) return scopeBySession.get(sessionID);
  const parentID = childToParentSession.get(sessionID);
  if (parentID) {
    const parentScope = findScopeForSession(parentID, visited);
    if (parentScope) return parentScope;
  }
  for (const [k, sid] of Object.entries(state.activeSessionByScope)) {
    if (sid === sessionID) {
      const [cid, tid] = k.split(":");
      return { chatId: Number(cid), threadId: Number(tid) || undefined };
    }
  }
  return null;
}

function rememberMessageSession(chatId, messageId, sessionID) {
  if (!messageId || !sessionID) return;
  state.sessionByMessage[`${chatId}:${messageId}`] = sessionID;
  const keys = Object.keys(state.sessionByMessage);
  if (keys.length > 500) {
    for (const k of keys.slice(0, keys.length - 500)) {
      delete state.sessionByMessage[k];
    }
  }
  saveState(state);
}

async function listSessions(limit = 8) {
  const res = await ocFetch(`/api/session?limit=${limit}&order=desc&parentID=null`);
  return res?.data || [];
}

async function createSession(directory, title) {
  const res = await ocFetch(`/api/session`, {
    method: "POST",
    body: JSON.stringify({
      location: { directory: directory || DEFAULT_DIR },
      ...(title ? { title } : {}),
    }),
  });
  return res?.data;
}

async function ensureActiveSession(chatId, threadId) {
  const key = scopeKey(chatId, threadId);
  let sessionID = state.activeSessionByScope[key];
  if (sessionID) {
    try {
      const info = await ocFetch(`/api/session/${encodeURIComponent(sessionID)}`);
      if (info?.data?.id) {
        scopeBySession.set(info.data.id, { chatId, threadId });
        return info.data;
      }
    } catch {}
  }
  const dir = state.directoryByChat[String(chatId)] || DEFAULT_DIR;
  if (threadId) {
    const created = await createSession(dir, `Telegram Topic #${threadId}`);
    state.activeSessionByScope[key] = created.id;
    saveState(state);
    scopeBySession.set(created.id, { chatId, threadId });
    return created;
  }
  const recent = await listSessions(1);
  if (recent.length > 0) {
    state.activeSessionByScope[key] = recent[0].id;
    saveState(state);
    scopeBySession.set(recent[0].id, { chatId, threadId });
    return recent[0];
  }
  const created = await createSession(dir);
  state.activeSessionByScope[key] = created.id;
  saveState(state);
  scopeBySession.set(created.id, { chatId, threadId });
  return created;
}

function summarizeToolPart(part, options = {}) {
  const name = part.name || "tool";
  const status = part.state?.status || (part.executed ? "completed" : "running");
  const input = part.state?.input || part.input || {};
  let detail = "";
  if ((name === "shell" || name === "run_command") && (input.command || input.progress || input.summary)) {
    detail = String(input.command || input.progress || input.summary).split("\n")[0].trim();
  } else if (
    (name === "read" || name === "write" || name === "edit" || name === "read_file" || name === "write_file" || name === "edit_file" || name === "apply_patch") &&
    (input.path || input.filePath || input.progress || input.summary)
  ) {
    detail = String(input.path || input.filePath || input.progress || input.summary);
  } else if ((name === "grep" || name === "glob" || name === "grep_files" || name === "glob_files") && (input.pattern || input.progress || input.summary)) {
    detail = String(input.pattern || input.progress || input.summary);
  } else if (name === "webfetch" && input.url) {
    detail = String(input.url);
  } else if (name === "websearch" && input.query) {
    detail = String(input.query);
  } else if (name === "subagent" && (input.description || input.agent)) {
    detail = String(input.description || input.agent);
  } else if (input.progress || input.summary || input.action || input.path) {
    detail = String(input.progress || input.summary || input.action || input.path).split("\n")[0].trim();
  } else if (part.state?.title) {
    detail = String(part.state.title);
  }
  if (detail.length > 64) detail = detail.slice(0, 61) + "…";
  const createdAt = Number(part.time?.created ?? part.time?.ran ?? options.messageTime ?? 0) || 0;
  const childSessionID =
    name === "subagent"
      ? String(part.state?.metadata?.sessionID || input.sessionID || "")
      : "";
  const step = {
    id: part.id || "",
    name,
    status,
    detail,
    createdAt,
    seq: Number.isFinite(options.seq) ? options.seq : 0,
  };
  if (options.agent) step.agent = String(options.agent);
  if (options.sessionID) step.sessionID = String(options.sessionID);
  if (childSessionID) step.childSessionID = childSessionID;
  return step;
}

function formatToolStepPlain(step) {
  const icon = step.status === "error" ? "✗" : step.status === "completed" ? "✓" : "▸";
  const prefix = step.agent ? `[${step.agent}] ` : "";
  if (step.detail) {
    return step.name === "shell"
      ? `${icon} ${prefix}$ ${step.detail}`
      : `${icon} ${prefix}${step.name} ${step.detail}`;
  }
  return `${icon} ${prefix}${step.name}`;
}

function formatToolStepHtml(step) {
  const icon = step.status === "error" ? "✗" : step.status === "completed" ? "✓" : "▸";
  const prefix = step.agent ? `[${escapeHtml(step.agent)}] ` : "";
  if (step.detail) {
    const label = step.name === "shell" ? `$ ${step.detail}` : `${step.name} ${step.detail}`;
    return `${icon} ${prefix}<code>${escapeHtml(label)}</code>`;
  }
  return `${icon} ${prefix}<code>${escapeHtml(step.name)}</code>`;
}

function extractChildToolSteps(messagesDesc, sinceTime, options = {}) {
  if (!Array.isArray(messagesDesc) || messagesDesc.length === 0) return [];
  let turnDesc = messagesDesc;
  if (sinceTime) {
    turnDesc = messagesDesc.filter((m) => (m.time?.created || 0) >= sinceTime - 2000);
  } else {
    const latestUserIdx = messagesDesc.findIndex((m) => m.type === "user");
    if (latestUserIdx >= 0) {
      turnDesc = messagesDesc.slice(0, latestUserIdx);
    }
  }

  const assistantMsgsDesc = turnDesc.filter((m) => m.type === "assistant");
  const steps = [];
  let seq = 0;
  for (const msg of [...assistantMsgsDesc].reverse()) {
    const msgTime = msg.time?.created || 0;
    const agent = options.agent || msg.agent || "worker";
    for (const part of msg.content || []) {
      if (part.type === "tool" && part.name) {
        steps.push(
          summarizeToolPart(part, {
            agent,
            sessionID: options.sessionID || "",
            messageTime: msgTime,
            seq: seq++,
          })
        );
      }
    }
  }
  return steps;
}

function mergeToolSteps(parentSteps = [], childSteps = []) {
  const activeChildIds = new Set(
    childSteps.map((s) => s?.sessionID).filter(Boolean)
  );

  const combined = [];
  const seen = new Set();
  let order = 0;

  const pushStep = (step, isChild) => {
    if (!step) return;
    if (
      !isChild &&
      step.name === "subagent" &&
      step.childSessionID &&
      activeChildIds.has(step.childSessionID)
    ) {
      return;
    }
    const dedupKey = step.id ? `${step.sessionID || (isChild ? "child" : "parent")}:${step.id}` : "";
    if (dedupKey && seen.has(dedupKey)) return;
    if (dedupKey) seen.add(dedupKey);
    combined.push({ step, order: order++ });
  };

  for (const s of parentSteps) pushStep(s, false);
  for (const s of childSteps) pushStep(s, true);

  combined.sort((a, b) => {
    const ta = a.step.createdAt || 0;
    const tb = b.step.createdAt || 0;
    if (ta !== tb) return ta - tb;
    return a.order - b.order;
  });

  return combined.map((item) => item.step);
}

function buildToolTraceBlockquote(toolSteps, maxChars = 1200) {
  if (!Array.isArray(toolSteps) || toolSteps.length === 0) return "";
  const lines = toolSteps.slice(-20).map(formatToolStepPlain);
  let omitted = toolSteps.length - lines.length;

  const buildTrace = () =>
    (omitted > 0 ? `… ${omitted} earlier step${omitted === 1 ? "" : "s"}\n` : "") +
    lines.join("\n");

  let trace = buildTrace();
  while (lines.length > 1 && trace.length > maxChars) {
    lines.shift();
    omitted += 1;
    trace = buildTrace();
  }
  if (trace.length > maxChars) {
    trace = trace.slice(0, Math.max(1, maxChars - 1)) + "…";
  }
  return `\n\n<blockquote expandable>${escapeHtml(trace)}</blockquote>`;
}

async function fetchTurnMessages(sessionID, sinceTime, anchorMessageId) {
  const collected = [];
  let cursorParam = "";
  for (let page = 0; page < 5; page++) {
    const res = await ocFetch(
      `/api/session/${encodeURIComponent(sessionID)}/message?limit=50&order=desc${cursorParam}`
    );
    const items = res?.data || [];
    if (items.length === 0) break;

    let hitBoundary = false;
    for (const m of items) {
      if (anchorMessageId && m.id === anchorMessageId) {
        hitBoundary = true;
        break;
      }
      if (!anchorMessageId && sinceTime && (m.time?.created || 0) < sinceTime - 2000) {
        hitBoundary = true;
        break;
      }
      collected.push(m);
    }
    if (hitBoundary || !res?.cursor?.next || items.length < 50) break;
    cursorParam = `&cursor=${encodeURIComponent(res.cursor.next)}`;
  }
  return collected;
}

function parseDataUri(uri) {
  if (typeof uri !== "string") return null;
  const m = uri.trim().match(/^data:([^;,\s]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  return {
    mime: m[1].toLowerCase(),
    data: m[2].replace(/\s+/g, ""),
  };
}

function isImageUrlLike(url) {
  if (typeof url !== "string") return false;
  const s = url.trim();
  if (/^data:image\//i.test(s)) return true;
  if (/^\/api\/experimental\/media\/[a-f0-9]+/i.test(s)) return true;
  if (/^(?:https?:\/\/|\/|file:\/\/)[^\s?#]+\.(?:png|jpe?g|gif|webp|bmp)(?:[?#].*)?$/i.test(s)) return true;
  return false;
}

function extractImageFromPart(part) {
  if (!part || typeof part !== "object") return null;
  const type = part.type;
  if (type !== "image" && type !== "file") return null;

  const rawMime = String(
    part.mime || part.mimeType || part.media_type || part.mediaType || part.source?.media_type || ""
  )
    .split(";")[0]
    .trim()
    .toLowerCase();

  const rawUri =
    (typeof part.uri === "string" && part.uri) ||
    (typeof part.url === "string" && part.url) ||
    (typeof part.image_url === "string" && part.image_url) ||
    (typeof part.image_url?.url === "string" && part.image_url.url) ||
    (typeof part.source?.url === "string" && part.source.url) ||
    "";

  const rawData =
    (typeof part.data === "string" && part.data) ||
    (typeof part.source?.data === "string" && part.source.data) ||
    "";

  const name = part.name || part.filename || undefined;
  const caption = part.caption || part.alt || undefined;

  const parsedFromUri = parseDataUri(rawUri);
  if (parsedFromUri) {
    if (!parsedFromUri.mime.startsWith("image/")) return null;
    return {
      kind: "base64",
      data: parsedFromUri.data,
      mime: parsedFromUri.mime,
      ...(name ? { name } : {}),
      ...(caption ? { caption } : {}),
    };
  }

  const parsedFromData = parseDataUri(rawData);
  if (parsedFromData) {
    if (!parsedFromData.mime.startsWith("image/")) return null;
    return {
      kind: "base64",
      data: parsedFromData.data,
      mime: parsedFromData.mime,
      ...(name ? { name } : {}),
      ...(caption ? { caption } : {}),
    };
  }

  if (type === "file") {
    if (rawMime && !rawMime.startsWith("image/")) return null;
    if (!rawMime && !isImageUrlLike(rawUri)) return null;
  }

  if (rawData) {
    const mime = rawMime && rawMime.startsWith("image/") ? rawMime : "image/png";
    return {
      kind: "base64",
      data: rawData.replace(/\s+/g, ""),
      mime,
      ...(name ? { name } : {}),
      ...(caption ? { caption } : {}),
    };
  }

  if (rawUri) {
    const mime = rawMime && rawMime.startsWith("image/") ? rawMime : "image/png";
    return {
      kind: "url",
      url: rawUri.trim(),
      mime,
      ...(name ? { name } : {}),
      ...(caption ? { caption } : {}),
    };
  }

  return null;
}

function extractAssistantReply(messagesDesc, sinceTime) {
  let turnDesc = messagesDesc;
  const latestUserIdx = messagesDesc.findIndex(
    (m) => m.type === "user" && (!sinceTime || (m.time?.created || 0) >= sinceTime - 5000)
  );
  if (latestUserIdx >= 0) {
    turnDesc = messagesDesc.slice(0, latestUserIdx);
  } else if (sinceTime) {
    turnDesc = messagesDesc.filter((m) => (m.time?.created || 0) >= sinceTime - 2000);
  }

  const assistantMsgsDesc = turnDesc.filter((m) => m.type === "assistant");
  const targetList =
    assistantMsgsDesc.length > 0
      ? assistantMsgsDesc
      : messagesDesc.filter((m) => m.type === "assistant").slice(0, 1);

  const textParts = [];
  const thinkingParts = [];
  const toolsUsed = [];
  const toolSteps = [];
  const images = [];
  const seenImages = new Set();

  const addImage = (img) => {
    if (!img) return;
    const key = `${img.kind}:${img.url || ""}:${img.data ? `${img.data.length}:${img.data.slice(0, 64)}` : ""}`;
    if (seenImages.has(key)) return;
    seenImages.add(key);
    images.push(img);
  };

  let toolSeq = 0;
  for (const msg of [...targetList].reverse()) {
    const msgTime = msg.time?.created || 0;
    for (const part of msg.content || []) {
      if (part.type === "text" && part.text?.trim()) {
        textParts.push(part.text.trim());
      } else if (part.type === "reasoning" || part.type === "thinking") {
        const rawThinking = (part.text || part.thinking || "").trim();
        if (rawThinking) thinkingParts.push(rawThinking);
      } else if (part.type === "tool" && part.name) {
        if (!toolsUsed.includes(part.name)) toolsUsed.push(part.name);
        toolSteps.push(summarizeToolPart(part, { messageTime: msgTime, seq: toolSeq++ }));
        if (Array.isArray(part.state?.content)) {
          for (const item of part.state.content) {
            addImage(extractImageFromPart(item));
          }
        }
      } else {
        addImage(extractImageFromPart(part));
      }
    }
  }
  return {
    text: textParts.join("\n\n").trim(),
    thinking: thinkingParts.join("\n\n").trim(),
    toolsUsed,
    toolSteps,
    images,
  };
}

const EMPTY_TURN_INTERRUPTED_NOTICE =
  "That request was interrupted before a reply finished. Please send your message again and I will pick right back up.";

const LONG_STEP_PROGRESS_PHASES = [
  "Reviewing your workspace...",
  "Analyzing records...",
  "Preparing your reply...",
];
const LONG_STEP_ROTATE_AFTER_MS = 20_000;
const LONG_STEP_ROTATE_INTERVAL_MS = 20_000;

function describeHumanProgressStatus({
  text = "",
  toolSteps = [],
  toolsUsed = [],
  startedAt = 0,
  lastToolEventAt = 0,
  now = Date.now(),
  rotateAfterMs = LONG_STEP_ROTATE_AFTER_MS,
  rotateIntervalMs = LONG_STEP_ROTATE_INTERVAL_MS,
} = {}) {
  const steps = Array.isArray(toolSteps) ? toolSteps : [];
  const runningStep = [...steps].reverse().find((s) => s && s.status === "running");
  const latestStep = runningStep || steps[steps.length - 1] || null;
  const activeName = String(
    latestStep?.name ||
      latestStep?.tool ||
      latestStep?.title ||
      (Array.isArray(toolsUsed) && toolsUsed.length ? toolsUsed[toolsUsed.length - 1] : "") ||
      "",
  )
    .trim()
    .toLowerCase();

  if (text && !runningStep) {
    return "Drafting response...";
  }

  const latestStepTime = steps.reduce(
    (acc, s) => Math.max(acc, Number(s?.createdAt) || 0),
    0,
  );
  const lastActivityAt = Math.max(
    Number(lastToolEventAt) || 0,
    latestStepTime,
    Number(startedAt) || 0,
  );
  const thresholdMs =
    Number.isFinite(rotateAfterMs) && rotateAfterMs > 0
      ? rotateAfterMs
      : LONG_STEP_ROTATE_AFTER_MS;
  const stepIntervalMs =
    Number.isFinite(rotateIntervalMs) && rotateIntervalMs > 0
      ? rotateIntervalMs
      : LONG_STEP_ROTATE_INTERVAL_MS;
  const quietMs = lastActivityAt > 0 ? Math.max(0, now - lastActivityAt) : 0;

  if (!text && quietMs >= thresholdMs) {
    const phaseIdx =
      Math.floor((quietMs - thresholdMs) / stepIntervalMs) %
      LONG_STEP_PROGRESS_PHASES.length;
    return LONG_STEP_PROGRESS_PHASES[phaseIdx];
  }

  if (activeName) {
    if (BROWSER_TOOL_NAME_RE.test(activeName) || activeName.includes("browser")) {
      return "Checking your browser...";
    }
    if (
      activeName.includes("capability") ||
      activeName.includes("fossil") ||
      activeName.includes("contract") ||
      activeName.includes("skill")
    ) {
      return "Reviewing company contracts...";
    }
    if (
      activeName.includes("read") ||
      activeName.includes("glob") ||
      activeName.includes("grep") ||
      activeName.includes("list") ||
      activeName.includes("find") ||
      activeName.includes("search")
    ) {
      return "Reading workspace documents...";
    }
    if (
      activeName.includes("write") ||
      activeName.includes("edit") ||
      activeName.includes("patch") ||
      activeName.includes("create")
    ) {
      return "Updating workspace documents...";
    }
    if (activeName.includes("web") || activeName.includes("fetch") || activeName.includes("http")) {
      return "Researching online...";
    }
    if (activeName.includes("checkin") || activeName.includes("calendar") || activeName.includes("schedule")) {
      return "Checking your schedule...";
    }
    if (activeName.includes("vault") || activeName.includes("login")) {
      return "Checking secure credentials...";
    }
    if (activeName.includes("bash") || activeName.includes("shell") || activeName.includes("exec") || activeName.includes("command")) {
      return "Running workspace tools...";
    }
    return "Working on your request...";
  }
  return text ? "Drafting response..." : "Thinking...";
}

function buildLivePreviewHtml(
  sessionID,
  {
    text,
    thinking,
    toolsUsed,
    toolSteps,
    branch,
    trustTier,
    transcriptQuoteHtml,
    showToolTraces,
    startedAt,
    lastToolEventAt,
    now,
    rotateAfterMs,
    rotateIntervalMs,
  } = {}
) {
  const tracesEnabled =
    typeof showToolTraces === "boolean"
      ? showToolTraces
      : isToolTracesEnabled(findScopeForSession(sessionID)?.chatId);
  const badge = trustTier
    ? formatTrustBadgeHtml(trustTier, branch)
    : formatBranchBadgeHtml(branch);

  const cleanText = sanitizeUserFacingReplyText(text);
  let statusLine;
  if (tracesEnabled) {
    statusLine = cleanText ? "⏳ <b>Responding...</b>" : "⏳ <b>Working...</b>";
  } else {
    const humanVerb = describeHumanProgressStatus({
      text: cleanText,
      toolSteps,
      toolsUsed,
      startedAt,
      lastToolEventAt,
      ...(Number.isFinite(now) ? { now } : {}),
      ...(Number.isFinite(rotateAfterMs) ? { rotateAfterMs } : {}),
      ...(Number.isFinite(rotateIntervalMs) ? { rotateIntervalMs } : {}),
    });
    statusLine = `<i>${escapeHtml(humanVerb)}</i>`;
  }

  const header = [badge, transcriptQuoteHtml, statusLine].filter(Boolean).join("\n");
  let toolBlock = "";
  if (tracesEnabled) {
    if (Array.isArray(toolSteps) && toolSteps.length > 0) {
      const recent = toolSteps.slice(-5).map(formatToolStepHtml);
      const hiddenCount = toolSteps.length - recent.length;
      const prefix = hiddenCount > 0 ? `\n<i>… ${hiddenCount} earlier step${hiddenCount === 1 ? "" : "s"}</i>` : "";
      toolBlock = `${prefix}\n${recent.join("\n")}`;
    } else if (toolsUsed && toolsUsed.length > 0) {
      toolBlock = `\n▸ <code>${escapeHtml(toolsUsed.join(", ").slice(0, 300))}</code>`;
    }
  }

  const thinkingSnippet =
    !cleanText && thinking ? `\n💭 <i>${escapeHtml(thinking.slice(-400))}</i>` : "";

  const fixedLen = header.length + toolBlock.length + thinkingSnippet.length + 12;
  const replyBudget = Math.max(300, 3850 - fixedLen);

  let replyHtml = "";
  if (cleanText) {
    let snippet = cleanText;
    if (snippet.length > replyBudget) {
      snippet = "…\n" + snippet.slice(-(replyBudget - 20));
      const nl = snippet.indexOf("\n", 2);
      if (nl > 0 && nl < 120) snippet = "…\n" + snippet.slice(nl + 1);
    }
    const chunks = renderTelegramHtmlChunks(snippet, { maxLen: replyBudget });
    replyHtml = chunks.length > 0 ? `\n\n${chunks[chunks.length - 1]}` : "";
  }

  return `${header}${toolBlock}${thinkingSnippet}${replyHtml}`.slice(0, TG_MAX_CHARS - 16);
}

// ---------- Interactive Permissions & Forms ----------

async function notifyPermissionAsked(perm) {
  const scope = findScopeForSession(perm.sessionID);
  if (!scope) return;
  const resources = Array.isArray(perm.resources) && perm.resources.length
    ? perm.resources.map((r) => `• <code>${escapeHtml(r)}</code>`).join("\n")
    : "";
  const msgLine = perm.message ? `\n${escapeHtml(perm.message)}` : "";
  const onceId = putCallbackPayload({ kind: "perm", ownerOnlyApproval: true, sessionID: perm.sessionID, requestID: perm.id, decision: "once" });
  const alwaysId = putCallbackPayload({ kind: "perm", ownerOnlyApproval: true, sessionID: perm.sessionID, requestID: perm.id, decision: "always" });
  const rejectId = putCallbackPayload({ kind: "perm", ownerOnlyApproval: true, sessionID: perm.sessionID, requestID: perm.id, decision: "reject" });

  await tgSendHtmlSafe({
    chat_id: scope.chatId,
    ...(scope.threadId ? { message_thread_id: scope.threadId } : {}),
    text:
      `🔐 <b>Permission Required:</b> <code>${escapeHtml(perm.action)}</code>` +
      msgLine +
      (resources ? `\n${resources}` : ""),
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ Allow once", callback_data: `cb:${onceId}` },
          { text: "✅ Always", callback_data: `cb:${alwaysId}` },
          { text: "❌ Reject", callback_data: `cb:${rejectId}` },
        ],
      ],
    },
  }).catch((err) => console.error("Failed to send permission prompt:", err.message));
}

async function sendFormPrompt(form, scope) {
  const fields = Array.isArray(form.fields) ? form.fields.filter((f) => !f.hidden) : [];
  if (fields.length === 0) return;

  // Send one prompt message per field (most agent questions have 1 field, or sequential)
  const field = fields[0];
  const title = form.title ? `❓ <b>${escapeHtml(form.title)}</b>\n\n` : "";
  const fieldTitle = field.title ? `<b>${escapeHtml(field.title)}</b>\n` : "";
  const desc = field.description ? `${escapeHtml(field.description)}\n` : "";
  const options = Array.isArray(field.options) ? field.options : [];

  const inline_keyboard = [];
  if (field.type === "boolean") {
    const yesId = putCallbackPayload({ kind: "form_single", sessionID: form.sessionID, formID: form.id, key: field.key, value: true });
    const noId = putCallbackPayload({ kind: "form_single", sessionID: form.sessionID, formID: form.id, key: field.key, value: false });
    inline_keyboard.push([
      { text: "Yes", callback_data: `cb:${yesId}` },
      { text: "No", callback_data: `cb:${noId}` },
    ]);
  } else if (options.length > 0 && field.type !== "multiselect") {
    for (const opt of options.slice(0, 12)) {
      const label = opt.label || String(opt.value ?? opt);
      const val = opt.value !== undefined ? opt.value : label;
      const cid = putCallbackPayload({ kind: "form_single", sessionID: form.sessionID, formID: form.id, key: field.key, value: val });
      inline_keyboard.push([{ text: label.slice(0, 60), callback_data: `cb:${cid}` }]);
    }
  } else if (options.length > 0 && field.type === "multiselect") {
    const stateKey = `${form.id}:${field.key}`;
    const selected = new Set(Array.isArray(field.default) ? field.default : []);
    for (const opt of options.slice(0, 10)) {
      const label = opt.label || String(opt.value ?? opt);
      const val = String(opt.value !== undefined ? opt.value : label);
      const cid = putCallbackPayload({ kind: "form_toggle", sessionID: form.sessionID, formID: form.id, key: field.key, value: val, stateKey, selected });
      inline_keyboard.push([{ text: `${selected.has(val) ? "☑" : "☐"} ${label}`.slice(0, 60), callback_data: `cb:${cid}` }]);
    }
    const submitId = putCallbackPayload({ kind: "form_submit_multi", sessionID: form.sessionID, formID: form.id, key: field.key, selected });
    inline_keyboard.push([{ text: "✅ Submit selection", callback_data: `cb:${submitId}` }]);
  }

  const replyHint =
    inline_keyboard.length === 0 || field.custom
      ? `\n<i>Reply to this message with your answer.</i>`
      : "";

  const sent = await tgSendHtmlSafe({
    chat_id: scope.chatId,
    ...(scope.threadId ? { message_thread_id: scope.threadId } : {}),
    text: `${title}${fieldTitle}${desc}${replyHint}`.trim(),
    ...(inline_keyboard.length > 0 ? { reply_markup: { inline_keyboard } } : {}),
  }).catch((err) => {
    console.error("Failed to send form prompt:", err.message);
    return null;
  });

  if (sent) {
    pendingFormsByMsg.set(`${scope.chatId}:${sent.message_id}`, {
      sessionID: form.sessionID,
      formID: form.id,
      field,
    });
  }
}

// ---------- Gateway interactive input ----------

async function notifyGatewayInput(sessionID, req, meta = {}) {
  const requestKey = String(req.requestId || "");
  const resolvedTurnId = meta.turnId || activeTurnBySession.get(sessionID) || undefined;
  const dedupKey = resolvedTurnId ? `${resolvedTurnId}:${requestKey}` : requestKey;
  if (!requestKey || handledGatewayInputs.has(dedupKey)) return;
  handledGatewayInputs.add(dedupKey);
  if (handledGatewayInputs.size > 1000) {
    handledGatewayInputs.delete(handledGatewayInputs.values().next().value);
  }
  const scope = findScopeForSession(sessionID);
  if (!scope) return;

  const resolvedBranch =
    meta.branch || activeRunsBySession.get(sessionID)?.branch || "main";
  const resolvedTrustTier =
    meta.trustTier ||
    activeRunsBySession.get(sessionID)?.trustTier ||
    (Number(scope.chatId) < 0 ? "shared" : "private");
  const resolvedRepoId =
    meta.repoId || activeRunsBySession.get(sessionID)?.repoId || null;
  const resolvedProposalId = meta.proposalId || req.proposalId || null;
  const ownerOnlyApproval = Boolean(
    meta.ownerOnlyApproval ||
      req.ownerOnlyApproval ||
      (req.kind === "approval" &&
        (resolvedTrustTier !== "private" || Number(scope.chatId) < 0))
  );

  pendingGatewayInputs.set(`${sessionID}:${requestKey}`, {
    ...req,
    key: requestKey,
    turnId: resolvedTurnId,
    branch: resolvedBranch,
    trustTier: resolvedTrustTier,
    ownerOnlyApproval,
    proposalId: resolvedProposalId,
    options: req.options || [],
  });

  const inline_keyboard = [];
  const options = Array.isArray(req.options) ? req.options : [];
  for (const opt of options.slice(0, 12)) {
    const id = putCallbackPayload({
      kind: "gw_input",
      inputKind: req.kind || "question",
      ownerOnlyApproval,
      proposalId: resolvedProposalId,
      repoId: resolvedRepoId,
      trustTier: resolvedTrustTier,
      sessionID,
      turnId: resolvedTurnId,
      branch: resolvedBranch,
      requestId: requestKey,
      optionId: opt.id,
      label: opt.label,
    });
    inline_keyboard.push([{ text: String(opt.label).slice(0, 60), callback_data: `cb:${id}` }]);
  }

  const freeform = req.allowFreeform !== false && options.length === 0;
  const badge = formatTrustBadgeHtml(resolvedTrustTier, resolvedBranch);
  const title = req.kind === "approval" ? "🔐 <b>Approval Required</b>" : "❓ <b>Question</b>";
  const ownerNote = ownerOnlyApproval
    ? `\n🔒 <i>Owner approval required${resolvedProposalId ? ` (${escapeHtml(resolvedProposalId)})` : ""}</i>`
    : "";
  const text =
    (badge ? `${badge}\n` : "") +
    `${title}\n${escapeHtml(req.prompt || "")}` +
    ownerNote +
    (freeform ? `\n<i>Reply to this message with your answer.</i>` : "");

  const sent = await tgSendHtmlSafe({
    chat_id: scope.chatId,
    ...(scope.threadId ? { message_thread_id: scope.threadId } : {}),
    text,
    ...(inline_keyboard.length ? { reply_markup: { inline_keyboard } } : {}),
  }).catch((err) => {
    console.error("Failed to send gateway input prompt:", err.message);
    return null;
  });

  if (sent) {
    rememberMessageTurn(scope.chatId, sent.message_id, {
      turnId: resolvedTurnId || null,
      branch: resolvedBranch,
      sessionID,
    });
    if (req.allowFreeform !== false || options.length > 0) {
      pendingFormsByMsg.set(`${scope.chatId}:${sent.message_id}`, {
        sessionID,
        formID: requestKey,
        ownerOnlyApproval,
        field: { key: requestKey, type: "string" },
      });
    }
  }
}

// ---------- SSE Event Stream ----------

// The gateway streams events per conversation rather than from one global
// /api/event feed. Each active session gets its own lazily-created, resilient
// SSE connection to /api/host/events?conversationId=<session>.
const sessionStreams = new Map(); // sessionID -> { aborted }

function gatewayToolSteps(sessionID) {
  const steps = [];
  let seq = 0;
  for (const msg of transcript(sessionID)) {
    if (msg.role !== "assistant") continue;
    for (const part of msg.content || []) {
      if (part.type !== "tool") continue;
      steps.push(
        summarizeToolPart(
          {
            id: part.id,
            name: part.name,
            state: { status: part.status, input: part.input || {} },
            time: { created: part.createdAt },
          },
          { seq: seq++, sessionID }
        )
      );
    }
  }
  return steps;
}

const TG_RICH_MARKDOWN_RE =
  /(?:\*\*[^*\n]+\*\*|__[^_\n]+__|(?:^|\n)[ \t]*[-*+][ \t]+\S|(?:^|\n)[ \t]*#{1,6}[ \t]+\S|`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))/;

function telegramMarkdownRichnessScore(text) {
  if (typeof text !== "string" || !text) return 0;
  let score = 0;
  const bolds = text.match(/\*\*[^*\n]+\*\*|__[^_\n]+__/g);
  if (bolds) score += bolds.length * 3;
  const bullets = text.match(/(?:^|\n)[ \t]*[-*+][ \t]+\S/g);
  if (bullets) score += bullets.length * 2;
  const headings = text.match(/(?:^|\n)[ \t]*#{1,6}[ \t]+\S/g);
  if (headings) score += headings.length * 2;
  const codes = text.match(/`[^`\n]+`/g);
  if (codes) score += codes.length * 2;
  const links = text.match(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g);
  if (links) score += links.length * 2;
  return score;
}

function normalizePlainMarkdownForCompare(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/[*`]/g, "")
    .replace(/(^|\n)[ \t]*#{1,6}[ \t]+/g, "$1")
    .replace(/(^|\n)[ \t]*[-+•][ \t]+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function preferRicherMarkdownText(incomingText, existingText) {
  const incoming = typeof incomingText === "string" ? incomingText : "";
  const existing = typeof existingText === "string" ? existingText : "";
  if (!incoming.trim()) return existing;
  if (!existing.trim()) return incoming;
  if (
    TG_RICH_MARKDOWN_RE.test(existing) &&
    telegramMarkdownRichnessScore(existing) > telegramMarkdownRichnessScore(incoming) &&
    normalizePlainMarkdownForCompare(existing) === normalizePlainMarkdownForCompare(incoming)
  ) {
    return existing;
  }
  return incoming;
}

// Fold text carried by a gateway envelope into both the durable transcript and
// the live run accumulator. `full` marks an authoritative answer (session /
// message.replace / complete) which replaces streamed deltas instead of being
// appended to them. Never let terminal-stripped plain text downgrade richer
// streamed Markdown covering the same text.
function foldGatewayText(sessionID, text, run, { full = false } = {}) {
  if (typeof text !== "string" || !text.length) return;
  let asst = [...transcript(sessionID)].reverse().find((m) => m.role === "assistant" && m.open);
  let nextText = text;
  if (full) {
    const existingTranscriptText = asst
      ? (asst.content || [])
          .filter((p) => p.type === "text" && typeof p.text === "string")
          .map((p) => p.text)
          .join("")
      : "";
    const existingRunText = run?.textByMsg
      ? (run.textOrder.length
          ? run.textOrder.map((id) => run.textByMsg.get(id))
          : Array.from(run.textByMsg.values()))
          .filter(Boolean)
          .join("\n\n")
      : "";
    nextText = preferRicherMarkdownText(
      text,
      preferRicherMarkdownText(existingTranscriptText, existingRunText),
    );
    if (asst) asst.content = (asst.content || []).filter((p) => p.type !== "text");
  }
  if (!asst) {
    asst = { role: "assistant", createdAt: Date.now(), open: true, content: [] };
    pushMessage(sessionID, asst);
  }
  let tp = asst.content.find((p) => p.type === "text");
  if (!tp) {
    tp = { type: "text", text: "" };
    asst.content.push(tp);
  }
  tp.text = full ? nextText : tp.text + nextText;
  if (run) {
    if (full) {
      run.textByMsg.clear();
      run.textOrder.length = 0;
    }
    const mid = "default";
    if (!run.textByMsg.has(mid)) {
      run.textOrder.push(mid);
      run.textByMsg.set(mid, "");
    }
    run.textByMsg.set(mid, full ? nextText : run.textByMsg.get(mid) + nextText);
    if (!full) run.scheduleUpdate();
  }
  saveRegistry();
}

function gatewayEnvelopeText(data) {
  if (!data || typeof data !== "object") return "";
  if (typeof data.final_source === "string" && data.final_source.trim()) {
    return data.final_source;
  }
  if (
    data.message &&
    typeof data.message.final_source === "string" &&
    data.message.final_source.trim()
  ) {
    return data.message.final_source;
  }
  if (typeof data.text === "string" && data.text.length) return data.text;
  if (data.message && typeof data.message.text === "string" && data.message.text.length) {
    return data.message.text;
  }
  if (typeof data.partial_text === "string" && data.partial_text.trim()) {
    return data.partial_text;
  }
  if (
    data.message &&
    typeof data.message.partial_text === "string" &&
    data.message.partial_text.trim()
  ) {
    return data.message.partial_text;
  }
  return "";
}

function handleGatewayEvent(sessionID, evt) {
  const type = evt.type;
  const data = evt.data || {};

  let directRun = activeRunsBySession.get(sessionID);
  if (directRun) {
    if (data.branch) directRun.branch = data.branch;
    if (data.branchTitle) directRun.branchTitle = data.branchTitle;
    if (data.turnId) directRun.turnId = data.turnId;
    if (data.repoId) directRun.repoId = data.repoId;
    if (data.trustTier) directRun.trustTier = data.trustTier;
  }

  if (type === "input" && Array.isArray(data.requests)) {
    for (const req of data.requests) {
      notifyGatewayInput(sessionID, req, {
        branch: data.branch || directRun?.branch,
        turnId: data.turnId || directRun?.turnId,
        repoId: data.repoId || directRun?.repoId,
        trustTier: data.trustTier || directRun?.trustTier,
        ownerOnlyApproval: Boolean(data.ownerOnlyApproval),
        proposalId: data.proposalId || req.proposalId || null,
      }).catch((e) =>
        console.error("Gateway input prompt error:", e.message)
      );
    }
    return;
  }

  if (type === "session") {
    // Live capture: {"type":"session","data":{"conversationId":"<native id>"}}
    // Remember the native session id so later prompts reuse it instead of our
    // synthetic local id (which the native rejects with SessionNotFound).
    rememberRealSessionId(sessionID, data.conversationId);
    // A new connection (or a replay after reconnect) begins a fresh snapshot:
    // reset accumulated live text so replayed deltas do not duplicate content.
    for (const msg of transcript(sessionID)) {
      if (msg.role === "assistant" && msg.open) {
        msg.content = msg.content.filter((p) => p.type !== "text");
      }
    }
    if (directRun) {
      directRun.textByMsg.clear();
      directRun.textOrder.length = 0;
      directRun.thinkingByMsg.clear();
      directRun.thinkingOrder.length = 0;
      directRun.cachedToolSteps = [];
    }
    // Some gateway versions put the whole answer on the session envelope.
    const sessionText = gatewayEnvelopeText(data);
    if (sessionText) foldGatewayText(sessionID, sessionText, directRun, { full: true });
    else saveRegistry();
    return;
  }
  if (!directRun && (type === "text" || type === "component" || type === "status" || type === "error")) {
    const scope = findScopeForSession(sessionID);
    if (scope) {
      startBackgroundTurnStream(sessionID, scope, { created: Date.now() });
      directRun = activeRunsBySession.get(sessionID);
    }
  }

  if (type === "text") {
    if (typeof data.text === "string" && data.text.length) {
      foldGatewayText(sessionID, data.text, directRun);
    }
    return;
  }

  if (type === "message.replace") {
    // An empty replacement signals assistant (re)start: drop prior deltas.
    // A non-empty one is the authoritative answer carried by the envelope.
    const replacement = gatewayEnvelopeText(data);
    if (replacement) {
      foldGatewayText(sessionID, replacement, directRun, { full: true });
    } else {
      for (const msg of transcript(sessionID)) {
        if (msg.role === "assistant" && msg.open) {
          msg.content = msg.content.filter((p) => p.type !== "text");
        }
      }
      if (directRun) {
        directRun.textByMsg.clear();
        directRun.textOrder.length = 0;
        directRun.scheduleUpdate();
      }
      saveRegistry();
    }
    return;
  }

  if (type === "component" || type === "component.update") {
    const comp = data;
    if (!comp || !comp.id) {
      if (directRun) { directRun.needsRefresh = true; directRun.scheduleUpdate(); }
      return;
    }
    let asst = [...transcript(sessionID)].reverse().find((m) => m.role === "assistant" && m.open);
    if (!asst) {
      asst = { role: "assistant", createdAt: Date.now(), open: true, content: [] };
      pushMessage(sessionID, asst);
    }
    let tp = asst.content.find((p) => p.type === "tool" && p.id === comp.id);
    if (!tp) {
      tp = {
        type: "tool",
        id: comp.id,
        name: comp.title || "tool",
        status: comp.status || "running",
        input: comp.data || {},
        createdAt: Date.now(),
      };
      asst.content.push(tp);
    } else {
      tp.status = comp.status || tp.status;
      tp.input = { ...tp.input, ...(comp.data || {}) };
    }
    saveRegistry();
    if (directRun) {
      directRun.lastToolEventAt = Date.now();
      directRun.cachedToolSteps = gatewayToolSteps(sessionID);
      directRun.needsRefresh = true;
      directRun.scheduleUpdate();
    }
    return;
  }

  if (
    type === "complete" ||
    type === "error" ||
    type === "cancelled" ||
    type === "interrupted"
  ) {
    // Live capture:
    //   {"type":"complete","data":{"conversationId":"<native id>",
    //     "message":{"id":...,"role":"assistant","text":"<full answer>",
    //                "components":[],"createdAt":...}}}
    // `data.message.text` is the authoritative answer even if no `text` delta
    // ever arrived; `data.conversationId` is the durable native session id.
    if (type === "complete" || type === "cancelled" || type === "interrupted") {
      if (data.conversationId) rememberRealSessionId(sessionID, data.conversationId);
      const fullText = gatewayEnvelopeText(data);
      if (fullText) foldGatewayText(sessionID, fullText, directRun, { full: true });
    } else if (type === "error") {
      if (data.conversationId) rememberRealSessionId(sessionID, data.conversationId);
      const errMsg =
        typeof data.message === "string" && data.message.trim()
          ? data.message.trim()
          : typeof data.error === "string" && data.error.trim()
            ? data.error.trim()
            : "Turn failed before completion.";
      if (directRun) directRun.turnError = errMsg;
    }
    for (const msg of transcript(sessionID)) {
      if (msg.role === "assistant" && msg.open) msg.open = false;
    }
    saveRegistry();
    const turn = activeTurnBySession.get(sessionID);
    if (turn) {
      const done = turnDoneResolvers.get(turn);
      if (done) {
        turnDoneResolvers.delete(turn);
        done();
      }
    }
    if (directRun) {
      directRun.cachedToolSteps = gatewayToolSteps(sessionID);
      directRun.markDone();
    }
    return;
  }

  if (type === "input.resolved") {
    if (directRun) { directRun.needsRefresh = true; directRun.scheduleUpdate(); }
  }
}

function startEventStream(options = {}) {
  const baseRetryMs = Number.isFinite(options.baseRetryMs) ? options.baseRetryMs : 2500;
  const maxRetryMs = Number.isFinite(options.maxRetryMs) ? options.maxRetryMs : 30000;
  const maxIdleErrors = Number.isFinite(options.maxIdleErrors) ? options.maxIdleErrors : 5;
  let stopped = false;
  ensureEventStream = (sessionID, turnId = null) => {
    if (!sessionID) return;
    const prev = sessionStreams.get(sessionID);
    if (prev) {
      // A fresh turn supersedes the previous connection. Reusing the old one
      // (keyed only by session) would keep streaming a finished turn and never
      // deliver the new answer.
      if (prev.turnId && turnId && prev.turnId === turnId && !prev.completed && !prev.aborted) {
        return;
      }
      prev.aborted = true;
      sessionStreams.delete(sessionID);
    }
    const ctl = { aborted: false, completed: false, turnId };
    sessionStreams.set(sessionID, ctl);
    (async () => {
      let consecutive404s = 0;
      let consecutiveErrors = 0;
      let lastErrorMsg = "";
      while (!ctl.aborted && !stopped && !ctl.completed) {
        let sawFrame = false;
        try {
          const { baseUrl, headers } = getGatewayConnection();
          const url = new URL("/api/host/events", baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
          // Bind to the exact turn so the first prompt streams even before the
          // native session id is known. Once known, also pass conversationId so
          // a reconnect can fall back to the durable native session.
          if (turnId) url.searchParams.set("turn", turnId);
          const realId = getRealSessionId(sessionID);
          if (realId) url.searchParams.set("conversationId", realId);
          else if (!turnId) url.searchParams.set("conversationId", sessionID);
          const res = await fetch(url, {
            headers: { ...headers, accept: "text/event-stream" },
          });
          if (!res.ok || !res.body) {
            if (res.status === 404) {
              consecutive404s++;
              if (!activeRunsBySession.has(sessionID) || consecutive404s >= 3) {
                ctl.aborted = true;
                break;
              }
            }
            throw new Error(`Gateway SSE connect failed: ${res.status}`);
          }
          consecutive404s = 0;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (!ctl.aborted && !stopped && !ctl.completed) {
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
              if (!dataLines.length) continue;
              let evt;
              try { evt = JSON.parse(dataLines.join("\n")); } catch { continue; }
              sawFrame = true;
              consecutiveErrors = 0;
              lastErrorMsg = "";
              try { handleGatewayEvent(sessionID, evt); }
              catch (e) { console.error("Gateway event handling error:", e.message); }
              // A terminal frame ends this turn. Stop reconnecting so a replay
              // of the finished turn cannot start a duplicate background reply.
              // `input`/`input.resolved` are not terminal, so those keep the
              // stream alive for the resumed turn after an answer.
              if (
                evt.type === "complete" ||
                evt.type === "error" ||
                evt.type === "cancelled" ||
                evt.type === "interrupted"
              ) {
                ctl.completed = true;
                break;
              }
            }
          }
          // If the stream closed cleanly without an active run or pending input,
          // do not keep reconnecting in the background.
          if (!ctl.completed && !activeRunsBySession.has(sessionID)) {
            ctl.completed = true;
            break;
          }
        } catch (e) {
          consecutiveErrors++;
          const msg = e?.message || String(e);
          if (!stopped) {
            const shouldLog =
              consecutiveErrors === 1 ||
              msg !== lastErrorMsg ||
              consecutiveErrors === 5 ||
              consecutiveErrors % 20 === 0;
            if (shouldLog) {
              console.error(
                `Gateway SSE error for ${sessionID} (attempt ${consecutiveErrors}): ${msg}`
              );
            }
            lastErrorMsg = msg;
          }
          if (!activeRunsBySession.has(sessionID) && consecutiveErrors >= maxIdleErrors) {
            ctl.aborted = true;
            break;
          }
        }
        if (!ctl.aborted && !stopped && !ctl.completed) {
          const retryDelay =
            consecutiveErrors > 0 && !sawFrame
              ? Math.min(maxRetryMs, baseRetryMs * 2 ** Math.min(consecutiveErrors - 1, 4))
              : baseRetryMs;
          await new Promise((r) => setTimeout(r, retryDelay));
        }
      }
      if (sessionStreams.get(sessionID) === ctl) {
        sessionStreams.delete(sessionID);
      }
    })().catch(() => {});
  };
  return () => {
    stopped = true;
    for (const ctl of sessionStreams.values()) ctl.aborted = true;
    sessionStreams.clear();
  };
}

function handleSseFrame(rawFrame) {
  const dataLines = [];
  for (const line of rawFrame.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return;

  let evt;
  try {
    evt = JSON.parse(dataLines.join("\n"));
  } catch {
    return;
  }

  const type = evt.type;
  const data = evt.data || {};
  const sessionID = data.sessionID || data.form?.sessionID;

  if (type === "permission.asked" && data.id && data.sessionID) {
    notifyPermissionAsked(data);
    return;
  }

  if (type === "form.created" && data.form) {
    const scope = findScopeForSession(data.form.sessionID);
    if (scope) sendFormPrompt(data.form, scope);
    return;
  }

  if (type === "session.created" && data.sessionID && data.parentID) {
    setChildParentMapping(data.sessionID, data.parentID);
    const parentRun = activeRunsBySession.get(data.parentID);
    if (parentRun) {
      if (parentRun.registerChildSession) {
        parentRun.registerChildSession(data.sessionID, {
          agent: data.agent || "worker",
          description: data.title || "",
          createdAt: evt.created || Date.now(),
          isBusy: true,
        });
      }
      parentRun.needsRefresh = true;
      parentRun.scheduleUpdate();
    }
    return;
  }

  if (!sessionID) return;
  if (data.parentID && data.parentID !== sessionID) {
    setChildParentMapping(sessionID, data.parentID);
  }

  let directRun = activeRunsBySession.get(sessionID);
  const isChildSession = childToParentSession.has(sessionID) || Boolean(data.parentID);

  if (
    !directRun &&
    !isChildSession &&
    (type === "session.execution.started" ||
      type === "session.text.delta" ||
      type === "session.tool.called")
  ) {
    const scope = findScopeForSession(sessionID);
    if (scope) {
      startBackgroundTurnStream(sessionID, scope, evt);
      directRun = activeRunsBySession.get(sessionID);
    }
  }

  const parentID = directRun ? null : childToParentSession.get(sessionID);
  const parentRun = directRun || (parentID ? activeRunsBySession.get(parentID) : null);
  if (!parentRun) return;

  if (directRun && type === "session.text.delta" && typeof data.delta === "string") {
    const msgId = data.assistantMessageID || "default";
    if (!directRun.textByMsg.has(msgId)) {
      directRun.textOrder.push(msgId);
      directRun.textByMsg.set(msgId, "");
    }
    directRun.textByMsg.set(msgId, directRun.textByMsg.get(msgId) + data.delta);
    directRun.scheduleUpdate();
  } else if (directRun && type === "session.reasoning.delta" && typeof data.delta === "string") {
    const msgId = data.assistantMessageID || "default";
    if (!directRun.thinkingByMsg.has(msgId)) {
      directRun.thinkingOrder.push(msgId);
      directRun.thinkingByMsg.set(msgId, "");
    }
    directRun.thinkingByMsg.set(msgId, directRun.thinkingByMsg.get(msgId) + data.delta);
    directRun.scheduleUpdate();
  } else if (
    type === "session.tool.called" ||
    type === "session.tool.progress" ||
    type === "session.tool.success" ||
    type === "session.tool.failed"
  ) {
    parentRun.lastToolEventAt = Date.now();
    parentRun.needsRefresh = true;
    parentRun.scheduleUpdate();
  } else if (
    type === "session.idle" ||
    type === "session.execution.succeeded" ||
    type === "session.execution.failed" ||
    type === "session.execution.interrupted"
  ) {
    if (directRun) {
      if (type === "session.execution.failed" && !directRun.turnError) {
        directRun.turnError =
          (typeof data?.error === "string" && data.error.trim()) ||
          (typeof data?.message === "string" && data.message.trim()) ||
          "Execution failed.";
      }
      directRun.markDone();
    } else {
      parentRun.needsRefresh = true;
      parentRun.scheduleUpdate();
    }
  }
}

// ---------- Menus & Commands ----------

async function sendSessionsMenu(chatId, threadId) {
  const sessions = await listSessions(8);
  const activeKey = scopeKey(chatId, threadId);
  const currentId = state.activeSessionByScope[activeKey];

  const inline_keyboard = sessions.map((s) => {
    const isCurrent = s.id === currentId;
    const isBusy = s.time?.busy && (!s.time?.idle || s.time.busy > s.time.idle);
    const prefix = isCurrent ? "✅ " : isBusy ? "⏳ " : "💬 ";
    const label = `${prefix}${s.title || s.id.slice(0, 12)} (${path.basename(s.location?.directory || "projects")})`;
    return [{ text: label.slice(0, 60), callback_data: `switch:${s.id}` }];
  });

  inline_keyboard.push([
    { text: "➕ New Session", callback_data: "new_session" },
    { text: "🌐 Open Web UI", callback_data: "open_ui" },
  ]);

  await tgSendHtmlSafe({
    chat_id: chatId,
    ...(threadId ? { message_thread_id: threadId } : {}),
    text:
      `📂 <b>Workspace Sessions</b>\n` +
      `Active: <code>${escapeHtml(currentId || "none")}</code>`,
    reply_markup: { inline_keyboard },
  });
}

async function sendModelsMenu(chatId, threadId, sessionID) {
  const [modelsRes, infoRes] = await Promise.all([
    ocFetch("/api/model"),
    ocFetch(`/api/session/${encodeURIComponent(sessionID)}`).catch(() => null),
  ]);
  const models = (modelsRes?.data || []).filter((m) => m.enabled !== false && m.type === "chat");
  const curModel = infoRes?.data?.model;
  const curStr = curModel ? `${curModel.providerID}/${curModel.id}` : "default";

  const inline_keyboard = models.slice(0, 16).map((m) => {
    const isCur = curModel && curModel.providerID === m.providerID && curModel.id === m.id;
    const cid = putCallbackPayload({
      kind: "set_model",
      sessionID,
      model: { providerID: m.providerID, id: m.id },
      label: `${m.providerID}/${m.id}`,
    });
    return [{ text: `${isCur ? "✅ " : ""}${m.name || m.id} (${m.providerID})`.slice(0, 60), callback_data: `cb:${cid}` }];
  });

  await tgSendHtmlSafe({
    chat_id: chatId,
    ...(threadId ? { message_thread_id: threadId } : {}),
    text: `🧠 <b>Models</b>\nCurrent: <code>${escapeHtml(curStr)}</code>`,
    reply_markup: { inline_keyboard },
  });
}

async function sendAgentsMenu(chatId, threadId, sessionID) {
  const [agentsRes, infoRes] = await Promise.all([
    ocFetch("/api/agent"),
    ocFetch(`/api/session/${encodeURIComponent(sessionID)}`).catch(() => null),
  ]);
  const agents = (agentsRes?.data || []).filter(
    (a) => !["compaction", "title", "summary"].includes(a.id) && a.mode !== "subagent"
  );
  const curAgent = infoRes?.data?.agent || "build";

  const rows = [];
  for (let i = 0; i < agents.length; i += 2) {
    const pair = agents.slice(i, i + 2).map((a) => {
      const cid = putCallbackPayload({ kind: "set_agent", sessionID, agent: a.id });
      return {
        text: `${a.id === curAgent ? "✅ " : ""}${a.name || a.id}`.slice(0, 30),
        callback_data: `cb:${cid}`,
      };
    });
    rows.push(pair);
  }

  await tgSendHtmlSafe({
    chat_id: chatId,
    ...(threadId ? { message_thread_id: threadId } : {}),
    text: `🛠 <b>Agents</b>\nCurrent: <code>${escapeHtml(curAgent)}</code>`,
    reply_markup: { inline_keyboard: rows },
  });
}

// ---------- Prompt Execution & Live Streaming ----------

async function collectMergedTurnActivity(sessionID, parentTurnMsgs, startedAt, runCtx) {
  const ext = extractAssistantReply(parentTurnMsgs, startedAt);
  const discovered = new Map();

  const registerChild = (childId, meta = {}) => {
    if (!childId || childId === sessionID) return;
    const prev = discovered.get(childId) || { id: childId };
    discovered.set(childId, {
      id: childId,
      agent: meta.agent || prev.agent || "worker",
      description: meta.description || prev.description || "",
      createdAt: meta.createdAt || prev.createdAt || 0,
      isBusy: typeof meta.isBusy === "boolean" ? meta.isBusy : Boolean(prev.isBusy),
    });
    if (runCtx?.registerChildSession) {
      runCtx.registerChildSession(childId, meta);
    } else {
      setChildParentMapping(childId, sessionID);
    }
  };

  if (runCtx?.childSessions) {
    for (const [cid, info] of runCtx.childSessions.entries()) {
      registerChild(cid, info);
    }
  }

  for (const m of parentTurnMsgs || []) {
    if (m.type === "assistant") {
      for (const part of m.content || []) {
        if (part.type === "tool" && part.name === "subagent") {
          const input = part.state?.input || part.input || {};
          const cid = part.state?.metadata?.sessionID || input.sessionID;
          if (cid) {
            registerChild(String(cid), {
              agent: input.agent || "worker",
              description: input.description || "",
              createdAt: part.time?.created || m.time?.created || 0,
            });
          }
        }
      }
    } else if (
      m.type === "synthetic" &&
      typeof m.text === "string" &&
      (!startedAt || (m.time?.created || 0) >= startedAt - 2000)
    ) {
      const match = m.text.match(
        /<subagent\b[^>]*\bsessionID="([^"]+)"(?:\s+[^>]*\bdescription="([^"]*)")?/i
      );
      if (match?.[1]) {
        registerChild(match[1], {
          description: match[2] || "",
          createdAt: m.time?.created || 0,
        });
      }
    }
  }

  const childrenRes = await ocFetch(
    `/api/session?parentID=${encodeURIComponent(sessionID)}&limit=20&order=desc`
  ).catch(() => null);
  for (const s of childrenRes?.data || []) {
    const isBusy = Boolean(s.time?.busy && (!s.time?.idle || s.time.busy > s.time.idle));
    const createdRecently = (s.time?.created || 0) >= startedAt - 2000;
    const updatedRecently = (s.time?.updated || 0) >= startedAt - 2000;
    if (discovered.has(s.id) || isBusy || createdRecently || updatedRecently) {
      registerChild(s.id, {
        agent: s.agent || undefined,
        description: s.title || "",
        createdAt: s.time?.created || 0,
        isBusy,
      });
    }
  }

  if (discovered.size === 0) {
    return ext;
  }

  const childList = Array.from(discovered.values()).slice(0, 10);
  const childStepArrays = await Promise.all(
    childList.map(async (child) => {
      const msgs = await fetchTurnMessages(child.id, startedAt, null).catch(() => []);
      let steps = extractChildToolSteps(msgs, startedAt, {
        sessionID: child.id,
        agent: child.agent,
      });
      if (steps.length === 0 && child.isBusy && child.createdAt < startedAt - 2000) {
        const recentRes = await ocFetch(
          `/api/session/${encodeURIComponent(child.id)}/message?limit=25&order=desc`
        ).catch(() => null);
        steps = extractChildToolSteps(recentRes?.data || [], 0, {
          sessionID: child.id,
          agent: child.agent,
        });
      }
      return steps;
    })
  );

  const childSteps = childStepArrays.flat();
  if (childSteps.length === 0) {
    return ext;
  }

  const toolSteps = mergeToolSteps(ext.toolSteps, childSteps);
  const toolsUsed = [...ext.toolsUsed];
  for (const st of childSteps) {
    if (st.name && !toolsUsed.includes(st.name)) {
      toolsUsed.push(st.name);
    }
  }

  return {
    ...ext,
    toolSteps,
    toolsUsed,
  };
}

async function deliverTurnResult({
  chatId,
  threadId,
  sessionID,
  userId,
  statusMsg = null,
  startedAt,
  anchorMessageId = null,
  runCtx = null,
  skipIfEmpty = false,
}) {
  const prefs = getChatPrefs(chatId);
  const finalMsgs = await fetchTurnMessages(sessionID, startedAt, anchorMessageId);
  if (finalMsgs[0]?.id) {
    lastDeliveredMsgIdBySession.set(sessionID, finalMsgs[0].id);
    if (lastDeliveredMsgIdBySession.size > 500) {
      const firstKey = lastDeliveredMsgIdBySession.keys().next().value;
      lastDeliveredMsgIdBySession.delete(firstKey);
    }
  }

  const activity = await collectMergedTurnActivity(sessionID, finalMsgs, startedAt, runCtx);
  const streamedText = runCtx?.textByMsg
    ? (runCtx.textOrder.length
        ? runCtx.textOrder.map((id) => runCtx.textByMsg.get(id))
        : Array.from(runCtx.textByMsg.values()))
        .filter(Boolean)
        .join("\n\n")
        .trim()
    : "";
  const text = preferRicherMarkdownText(activity.text, streamedText);
  const { thinking, toolsUsed, toolSteps, images } = activity;
  const turnError = typeof runCtx?.turnError === "string" ? runCtx.turnError.trim() : "";

  if (skipIfEmpty && !statusMsg && !text && !turnError && images.length === 0 && toolSteps.length === 0) {
    return;
  }

  const sessionInfo =
    prefs.mode === "verbose"
      ? await ocFetch(`/api/session/${encodeURIComponent(sessionID)}`).catch(() => null)
      : null;
  const title = sessionInfo?.data?.title || sessionID;

  // A normal conversational turn should never surface a raw internal status or
  // a misleading bare "Done." fallback when no assistant text was produced.
  // Surface an honest retry notice on empty/interrupted turns, while always
  // preserving explicit failure notices when an error payload is present.
  const sanitizedText = sanitizeUserFacingReplyText(text);
  const rawBody = sanitizedText
    ? turnError
      ? `${sanitizedText}\n\n⚠️ **Request failed (${turnError}).**`
      : sanitizedText
    : turnError
      ? `⚠️ **Request failed:** \`${turnError}\`\nNothing was completed for this turn; please send your message again.`
      : images.length > 0
        ? "🖼️ Image output:"
        : EMPTY_TURN_INTERRUPTED_NOTICE;

  // Build optional prefix (branch badge, transcript quote, thinking and/or collapsible CLI tool steps)
  let prefixHtml = "";
  let attachThinkingDoc = false;
  const branchBadge = runCtx?.trustTier
    ? formatTrustBadgeHtml(runCtx.trustTier, runCtx?.branch)
    : formatBranchBadgeHtml(runCtx?.branch);
  const headerLines = [branchBadge, runCtx?.transcriptQuoteHtml].filter(Boolean);
  if (headerLines.length > 0) {
    prefixHtml += `${headerLines.join("\n")}\n\n`;
  }

  if (prefs.thinking && thinking) {
    const fullBlock = `<blockquote expandable>💭 ${escapeHtml(thinking)}</blockquote>\n\n`;
    const bodyPreviewHtml = markdownToTelegramHtml(rawBody);
    if (fullBlock.length + bodyPreviewHtml.length <= TG_MAX_CHARS - 200) {
      prefixHtml += fullBlock;
    } else {
      attachThinkingDoc = true;
      const previewBudget = Math.min(800, Math.max(200, TG_MAX_CHARS - 1200));
      let rawTrunc = thinking.slice(0, previewBudget);
      while (rawTrunc.length > 50 && escapeHtml(rawTrunc).length > previewBudget) {
        rawTrunc = rawTrunc.slice(0, Math.floor(rawTrunc.length * 0.85));
      }
      prefixHtml += `<blockquote expandable>💭 ${escapeHtml(rawTrunc)}…\n\n[Full thinking attached as .md]</blockquote>\n\n`;
    }
  }

  const showToolTraces = isToolTracesEnabled(chatId);
  let suffixHtml = "";
  if (showToolTraces && prefs.mode === "cli" && toolSteps.length > 0) {
    suffixHtml = buildToolTraceBlockquote(toolSteps, 1200);
  } else if (prefs.mode === "verbose") {
    const toolFooter =
      showToolTraces && toolsUsed.length
        ? `\n\n🔧 <i>Tools: ${escapeHtml(toolsUsed.join(", "))}</i>`
        : "";
    const sessionFooter = `\n📌 <i>${escapeHtml(title)} (${escapeHtml(sessionID.slice(0, 12))})</i>`;
    suffixHtml = `${toolFooter}${sessionFooter}`;
  }

  const chunks = renderTelegramHtmlChunks(rawBody, {
    maxLen: TG_MAX_CHARS - 120,
    prefixHtml,
    suffixHtml,
  });

  const isGroupReply = isGroupChat(runCtx?.chatType);
  const usedBrowserTools =
    !isGroupReply &&
    (didTurnUseBrowserTools(toolSteps, toolsUsed) ||
      didTurnUseBrowserTools(runCtx?.cachedToolSteps, []));
  const browserReplyKb =
    usedBrowserTools || (!isGroupReply && state.allowedUserIds.includes(userId) && shouldAttachNeoButton(rawBody))
      ? buildOpenBrowserKeyboard(chatId, userId, isGroupReply)
      : null;
  const lastMarkup = browserReplyKb ? { reply_markup: browserReplyKb } : {};

  const turnMeta = {
    turnId: runCtx?.turnId || activeTurnBySession.get(sessionID) || null,
    branch: runCtx?.branch || "main",
    branchTitle: runCtx?.branchTitle || null,
    repoId: runCtx?.repoId || repoIdForScope(chatId, threadId, runCtx?.chatType),
    sessionID,
  };

  if (statusMsg) {
    rememberMessageTurn(chatId, statusMsg.message_id, turnMeta);
    await tgEditHtmlSafe({
      chat_id: chatId,
      message_id: statusMsg.message_id,
      text: chunks[0],
      ...(chunks.length === 1 ? lastMarkup : {}),
    }).catch(async () => {
      const sent = await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: chunks[0],
        ...(chunks.length === 1 ? lastMarkup : {}),
      });
      rememberMessageSession(chatId, sent.message_id, sessionID);
      rememberMessageTurn(chatId, sent.message_id, turnMeta);
    });
  } else {
    const sent = await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: chunks[0],
      ...(chunks.length === 1 ? lastMarkup : {}),
    });
    rememberMessageSession(chatId, sent.message_id, sessionID);
    rememberMessageTurn(chatId, sent.message_id, turnMeta);
  }

  for (let i = 1; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const sent = await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: chunks[i],
      ...(isLast ? lastMarkup : {}),
    });
    rememberMessageSession(chatId, sent.message_id, sessionID);
    rememberMessageTurn(chatId, sent.message_id, turnMeta);
  }

  if (attachThinkingDoc) {
    await tgSendDocument(
      chatId,
      threadId,
      `thinking-${sessionID.slice(0, 8)}.md`,
      `# Thinking (${sessionID})\n\n${thinking}\n`,
      `💭 Full reasoning for <code>${escapeHtml(sessionID.slice(0, 12))}</code>`
    ).catch((err) => console.error("Failed to send thinking document:", err.message));
  }

  for (const img of images) {
    const sentPhoto = await tgSendPhoto(chatId, threadId, img, {
      ...(img.caption ? { caption: escapeHtml(img.caption) } : {}),
    }).catch((err) => {
      console.error("Failed to send photo:", err.message);
      return null;
    });
    if (sentPhoto?.message_id) {
      rememberMessageSession(chatId, sentPhoto.message_id, sessionID);
      rememberMessageTurn(chatId, sentPhoto.message_id, turnMeta);
    }
  }

  return { text, turnError };
}

function startBackgroundTurnStream(sessionID, scope, evt = {}) {
  if (!sessionID || !scope) return null;
  const existing = activeRunsBySession.get(sessionID);
  if (existing) return existing;

  const startedAt = Number(evt.created) || Date.now();
  const chatId = scope.chatId;
  const threadId = scope.threadId;
  const userId =
    scope.userId || state.allowedUserIds[0] || (Number(chatId) > 0 ? Number(chatId) : 0);
  scopeBySession.set(sessionID, { chatId, threadId, userId });
  const prefs = getChatPrefs(chatId);

  let anchorMessageId = lastDeliveredMsgIdBySession.get(sessionID) || null;
  let anchorPromise = null;
  if (!anchorMessageId) {
    anchorPromise = ocFetch(
      `/api/session/${encodeURIComponent(sessionID)}/message?limit=10&order=desc`
    )
      .then((res) => {
        const items = res?.data || [];
        const prior = items.find((m) => (m.time?.created || 0) < startedAt - 1500);
        if (prior?.id) anchorMessageId = prior.id;
      })
      .catch(() => {});
  }

  let resolveDone;
  const sseDonePromise = new Promise((r) => {
    resolveDone = r;
  });

  let finished = false;
  let statusMsg = null;
  let statusPromise = null;
  let statusDelayTimer = null;
  let typingTimer = null;
  let fallbackTimer = null;
  let pendingTimer = null;
  let lastEditAt = 0;
  let lastPreview = "";
  let editInFlight = false;

  const clearAllTimers = () => {
    if (statusDelayTimer) {
      clearTimeout(statusDelayTimer);
      statusDelayTimer = null;
    }
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    if (typingTimer) {
      clearInterval(typingTimer);
      typingTimer = null;
    }
    if (fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const defaultWorkingHtml = () =>
    isToolTracesEnabled(chatId) ? "⏳ <b>Working…</b>" : "⏳ <i>Working…</i>";

  const ensureStatusMessage = (initialHtml = defaultWorkingHtml()) => {
    if (finished || statusMsg) return Promise.resolve(statusMsg);
    if (statusPromise) return statusPromise;
    if (statusDelayTimer) {
      clearTimeout(statusDelayTimer);
      statusDelayTimer = null;
    }
    statusPromise = (async () => {
      if (finished) return null;
      const sent = await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: initialHtml,
      }).catch(() => null);
      if (!sent) return null;
      statusMsg = sent;
      lastPreview = initialHtml;
      lastEditAt = Date.now();
      rememberMessageSession(chatId, sent.message_id, sessionID);
      if (!finished && !typingTimer) {
        tgCall("sendChatAction", {
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          action: "typing",
        }).catch(() => {});
        typingTimer = setInterval(() => {
          if (!finished) {
            tgCall("sendChatAction", {
              chat_id: chatId,
              ...(threadId ? { message_thread_id: threadId } : {}),
              action: "typing",
            }).catch(() => {});
          }
        }, 4500);
        typingTimer.unref?.();
      }
      return sent;
    })();
    return statusPromise;
  };

  const runCtx = {
    sessionID,
    isBackground: true,
    startedAt,
    lastToolEventAt: startedAt,
    childSessions: new Map(),
    registerChildSession: (childId, meta = {}) => {
      if (!childId || childId === sessionID) return;
      const prev = runCtx.childSessions.get(childId) || { id: childId };
      runCtx.childSessions.set(childId, {
        id: childId,
        agent: meta.agent || prev.agent || "worker",
        description: meta.description || prev.description || "",
        createdAt: meta.createdAt || prev.createdAt || Date.now(),
        isBusy: typeof meta.isBusy === "boolean" ? meta.isBusy : Boolean(prev.isBusy),
      });
      setChildParentMapping(childId, sessionID);
    },
    textByMsg: new Map(),
    textOrder: [],
    thinkingByMsg: new Map(),
    thinkingOrder: [],
    cachedToolSteps: [],
    turnError: "",
    needsRefresh: false,
    markDone: () => {
      if (!finished) {
        finished = true;
        clearAllTimers();
        if (activeRunsBySession.get(sessionID) === runCtx) {
          activeRunsBySession.delete(sessionID);
        }
        resolveDone();
      }
    },
    scheduleUpdate: () => {
      if (finished || pendingTimer) return;
      const elapsed = Date.now() - lastEditAt;
      const delay = lastEditAt === 0 ? 80 : elapsed >= 1100 ? 80 : 1100 - elapsed;
      pendingTimer = setTimeout(async () => {
        pendingTimer = null;
        if (finished || editInFlight) return;
        editInFlight = true;
        try {
          if (anchorPromise) await anchorPromise;
          if (runCtx.needsRefresh) {
            runCtx.needsRefresh = false;
            const turnMsgs = await fetchTurnMessages(sessionID, startedAt, anchorMessageId);
            const ext = await collectMergedTurnActivity(sessionID, turnMsgs, startedAt, runCtx);
            runCtx.cachedToolSteps = ext.toolSteps;
            if (ext.text && runCtx.textOrder.length === 0) {
              runCtx.textOrder.push("sync");
              runCtx.textByMsg.set("sync", ext.text);
            }
          }
          if (finished) {
            editInFlight = false;
            return;
          }
          const streamText = runCtx.textOrder
            .map((id) => runCtx.textByMsg.get(id))
            .filter(Boolean)
            .join("\n\n")
            .trim();
          const streamThinking = runCtx.thinkingOrder
            .map((id) => runCtx.thinkingByMsg.get(id))
            .filter(Boolean)
            .join("\n\n")
            .trim();
          const nextPreview = buildLivePreviewHtml(sessionID, {
            text: streamText,
            thinking: prefs.thinking ? streamThinking : "",
            toolsUsed: [],
            toolSteps: runCtx.cachedToolSteps,
            showToolTraces: isToolTracesEnabled(chatId),
            startedAt,
            lastToolEventAt: runCtx.lastToolEventAt,
          });
          if (!statusMsg) {
            await ensureStatusMessage(nextPreview);
          } else if (nextPreview !== lastPreview) {
            lastPreview = nextPreview;
            lastEditAt = Date.now();
            await tgEditHtmlSafe({
              chat_id: chatId,
              message_id: statusMsg.message_id,
              text: nextPreview,
            }).catch(() => {});
            if (!finished) {
              tgCall("sendChatAction", {
                chat_id: chatId,
                ...(threadId ? { message_thread_id: threadId } : {}),
                action: "typing",
              }).catch(() => {});
            }
          }
        } catch {}
        editInFlight = false;
      }, delay);
      pendingTimer.unref?.();
    },
  };

  activeRunsBySession.set(sessionID, runCtx);

  statusDelayTimer = setTimeout(() => {
    statusDelayTimer = null;
    if (!finished && !statusMsg) {
      ensureStatusMessage();
    }
  }, 400);
  statusDelayTimer.unref?.();

  (async () => {
    try {
      fallbackTimer = setInterval(async () => {
        if (finished) return;
        runCtx.needsRefresh = true;
        runCtx.scheduleUpdate();
        try {
          const info = await ocFetch(`/api/session/${encodeURIComponent(sessionID)}`);
          const isBusy = Boolean(
            info?.data?.time?.busy &&
              (!info?.data?.time?.idle || info.data.time.busy > info.data.time.idle)
          );
          if (!isBusy && Date.now() - startedAt > 2000) {
            runCtx.markDone();
          }
        } catch {}
      }, 5000);
      fallbackTimer.unref?.();

      await sseDonePromise;
    } finally {
      finished = true;
      clearAllTimers();
      if (activeRunsBySession.get(sessionID) === runCtx) {
        activeRunsBySession.delete(sessionID);
      }
    }

    if (anchorPromise) await anchorPromise;
    if (statusPromise) await statusPromise.catch(() => {});

    await deliverTurnResult({
      chatId,
      threadId,
      sessionID,
      userId,
      statusMsg,
      startedAt,
      anchorMessageId,
      runCtx,
      skipIfEmpty: true,
    });
  })().catch((err) => {
    if (BOT_TOKEN) {
      console.error("Background turn stream error:", err.message);
    }
  });

  return runCtx;
}

async function sendBranchesMenu(chatId, threadId, chatType = "private", isForum = false, options = {}) {
  const dedicatedTopic = isGroupChat(chatType) && threadId ? getBranchTopicByThread(chatId, threadId) : null;
  const repoThreadId = isForum && threadId === 1 ? undefined : threadId;
  const repoId =
    options?.repoIdOverride ||
    (dedicatedTopic ? dedicatedTopic.repoId : repoIdForScope(chatId, repoThreadId, chatType));
  const actorQuery = options?.actorId ? `&actorId=${encodeURIComponent(options.actorId)}` : "";
  let snap;
  try {
    snap = await gwFetch(`/api/host/branches?repo=${encodeURIComponent(repoId)}${actorQuery}`);
  } catch (err) {
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: `⚠️ Could not fetch branches: <code>${escapeHtml(err.message)}</code>`,
    });
    return;
  }

  const branches = Array.isArray(snap?.branches) ? snap.branches : [];
  const mainIcon = snap?.mainStatus === "running" ? "⏳" : "🟢";
  const groupMode = isGroupChat(chatType) ? getGroupTrustMode(chatId) : null;
  const groupModeBadge =
    groupMode === "guest"
      ? "🌐 guest"
      : groupMode === "shared"
        ? "👥 shared"
        : groupMode === "owner_only"
          ? "🔒 owner_only"
          : null;
  const lines = [
    `🌿 <b>Conversation Repository</b> (<code>${escapeHtml(repoId)}</code>)` +
      (groupModeBadge ? ` · ${groupModeBadge}` : ""),
    `${mainIcon} <code>main</code> - ${snap?.mainStatus === "running" ? "running" : "ready"}`,
  ];
  if (snap?.pendingProposals > 0) {
    lines.push(
      `📬 <b>Pending Proposals:</b> ${snap.pendingProposals} (run <code>/proposals</code> to review)`
    );
  }

  if (branches.length === 0) {
    lines.push("");
    lines.push(
      `<i>No stream branches yet. Send any work request to fork an isolated <code>stream/&lt;slug&gt;</code> branch automatically.</i>`
    );
  } else {
    lines.push("");
    lines.push(`<b>Stream Branches (${branches.length}):</b>`);
    for (const b of branches.slice(0, 12)) {
      const icon =
        b.status === "running"
          ? "⏳"
          : b.status === "waiting"
            ? "🟡"
            : b.status === "failed"
              ? "❌"
              : b.status === "paused"
                ? "⏸"
                : "✅";
      const tierIcon =
        b.trustTier === "untrusted"
          ? "🌐 "
          : b.trustTier === "shared"
            ? "👥 "
            : "";
      const turns = b.turnCount || 1;
      const ownerPart = b.owner?.name ? `, by ${escapeHtml(b.owner.name)}` : "";
      const detail =
        b.status === "failed" && b.error
          ? `\n   <i>Error:</i> <code>${escapeHtml(String(b.error).slice(0, 120))}</code>`
          : b.summary
            ? `\n   <i>${escapeHtml(String(b.summary).replace(/\s+/g, " ").slice(0, 140))}</i>`
            : "";
      lines.push(
        `${icon} ${tierIcon}<code>${escapeHtml(b.name)}</code> (${escapeHtml(b.status)}, ${turns} turn${turns === 1 ? "" : "s"}${ownerPart})${detail}`
      );
    }
  }

  lines.push("");
  lines.push(`<i>Swipe-reply to any branch message to commit straight to that branch.</i>`);

  await tgSendHtmlSafe({
    chat_id: chatId,
    ...(threadId ? { message_thread_id: threadId } : {}),
    text: lines.join("\n"),
  });
}

async function sendProposalsMenu(chatId, threadId, chatType = "private", isForum = false) {
  const dedicatedTopic = isGroupChat(chatType) && threadId ? getBranchTopicByThread(chatId, threadId) : null;
  const repoThreadId = isForum && threadId === 1 ? undefined : threadId;
  const repoId = dedicatedTopic ? dedicatedTopic.repoId : repoIdForScope(chatId, repoThreadId, chatType);
  let res;
  try {
    res = await gwFetch(`/api/host/proposals?repo=${encodeURIComponent(repoId)}&status=pending`);
  } catch (err) {
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: `⚠️ Could not fetch proposals: <code>${escapeHtml(err.message)}</code>`,
    });
    return;
  }

  const proposals = Array.isArray(res?.proposals) ? res.proposals : [];
  if (proposals.length === 0) {
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: `✅ No pending cross-tier proposals for <code>${escapeHtml(repoId)}</code>.`,
    });
    return;
  }

  for (const p of proposals.slice(0, 5)) {
    const requester =
      typeof p.requestedBy === "string"
        ? p.requestedBy
        : p.requestedBy?.name || p.requestedBy?.username || "unknown";
    const approveId = putCallbackPayload({
      kind: "pr_decide",
      ownerOnlyApproval: true,
      repoId,
      proposalId: p.id,
      decision: "approved",
      summary: p.summary,
    });
    const rejectId = putCallbackPayload({
      kind: "pr_decide",
      ownerOnlyApproval: true,
      repoId,
      proposalId: p.id,
      decision: "rejected",
      summary: p.summary,
    });
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text:
        `📬 <b>Cross-Tier Proposal</b> <code>${escapeHtml(p.id)}</code>\n` +
        `• <b>From:</b> <code>${escapeHtml(p.fromBranch)}</code> (<code>${escapeHtml(p.fromTier)}</code> → <code>${escapeHtml(p.targetTier)}</code>)\n` +
        `• <b>Requested by:</b> ${escapeHtml(requester)}\n` +
        `• <b>Summary:</b> ${escapeHtml(p.summary || p.action || "Action request")}\n` +
        `🔒 <i>Only the workspace owner can approve or reject.</i>`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Approve", callback_data: `cb:${approveId}` },
            { text: "❌ Reject", callback_data: `cb:${rejectId}` },
          ],
        ],
      },
    });
  }
}

// ---------- Proactive Check-Ins ("Get Back to Me") & Poller ----------

function resolveTelegramCheckinActorId(userId, fleetActor = null) {
  if (fleetActor?.actorId) {
    return String(fleetActor.actorId).trim();
  }
  if (state.allowedUserIds.includes(userId)) {
    return (process.env.OMOS_DEFAULT_ACTOR_ID || "local-owner").trim() || "local-owner";
  }
  return userId !== undefined && userId !== null ? `tg:${userId}` : "local-owner";
}

function parseClockTimeToken(token) {
  const clean = String(token || "").trim().toLowerCase();
  const m24 = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(clean);
  if (m24) {
    return {
      hour: Number(m24[1]),
      minute: Number(m24[2]),
      hhmm: `${String(Number(m24[1])).padStart(2, "0")}:${m24[2]}`,
    };
  }
  const m12 = /^(\d{1,2})(?::([0-5]\d))?(am|pm)$/.exec(clean);
  if (m12) {
    let hour = Number(m12[1]);
    const minute = m12[2] ? Number(m12[2]) : 0;
    if (hour < 1 || hour > 12) return null;
    if (m12[3] === "am") {
      if (hour === 12) hour = 0;
    } else if (hour !== 12) {
      hour += 12;
    }
    return {
      hour,
      minute,
      hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    };
  }
  return null;
}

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

function isCronFieldToken(token) {
  return /^[\d*,/\-a-zA-Z]+$/.test(String(token || ""));
}

function parseCheckinCommandArgs(rawArgs, nowMs = Date.now()) {
  const input = String(rawArgs || "").trim();
  if (!input) {
    return {
      ok: false,
      error: "Usage: /checkin <when> <what>",
    };
  }
  const tokens = input.split(/\s+/);
  let idx = 0;
  if (tokens[0].toLowerCase() === "in" && tokens.length >= 3) {
    idx = 1;
  }

  // 1. Relative offset: 20m, 2h, 1.5h, 3d
  const relMatch = /^(\d+(?:\.\d+)?)(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i.exec(
    tokens[idx] || ""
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
      return {
        ok: false,
        error: "Usage: /checkin weekly mon 09:00 Weekly review",
      };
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
      0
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
      0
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

  // 5. 5-field cron expression: e.g. `0 9 * * 1-5 Morning brief`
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
      "Could not parse check-in time. Try: /checkin 2h Check recruiter replies, /checkin 16:00 Status on demo, or /checkin weekdays 09:00 Morning brief",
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

async function sendFollowupsList(chatId, threadId, userId, fleetActor = null) {
  const actorId = resolveTelegramCheckinActorId(userId, fleetActor);
  let res;
  try {
    res = await gwFetch(`/api/checkins?scope=all&actorId=${encodeURIComponent(actorId)}`);
  } catch (err) {
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: `⚠️ Could not fetch check-ins: <code>${escapeHtml(scrubErrorText(err?.message || err))}</code>`,
    });
    return;
  }

  const all = Array.isArray(res?.checkins) ? res.checkins : [];
  const upcoming = all.filter(
    (c) => c && c.status !== "cancelled" && c.status !== "completed"
  );
  const prefs = res?.preferences;
  const quietLine = prefs?.personalQuietHours?.enabled
    ? `🌙 Quiet hours: <code>${escapeHtml(prefs.personalQuietHours.start)}-${escapeHtml(prefs.personalQuietHours.end)}</code>`
    : `🌙 Quiet hours: <code>off</code>`;

  if (upcoming.length === 0) {
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text:
        `🔔 <b>Upcoming Follow-Ups</b>\n\n` +
        `No scheduled or auto check-ins right now.\n` +
        `${quietLine}\n\n` +
        `<i>Try </i><code>/checkin 2h Check recruiter replies</code><i> or </i><code>/checkin weekdays 09:00 Morning brief</code>.`,
    });
    return;
  }

  const lines = [`🔔 <b>Upcoming Follow-Ups</b> (${upcoming.length})`, quietLine, ""];
  for (const c of upcoming.slice(0, 15)) {
    const kindTag = c.source === "auto" ? "✨ Auto" : "🔔 Scheduled";
    const scopeTag = c.scope === "company" ? ` · 🏢 ${escapeHtml(c.teamRole || "Company")}` : "";
    const statusTag = c.status === "paused" ? " ⏸" : c.heldReason ? " 🌙" : "";
    const when = c.nextRunAt ? formatCheckinWhen(c.nextRunAt) : "unscheduled";
    const cadencePart =
      c.cadence && c.cadence !== "once"
        ? ` (${escapeHtml(c.cron || c.cadence)})`
        : "";
    lines.push(
      `• <b>${escapeHtml(c.title)}</b>${statusTag}\n` +
        `  ${kindTag}${scopeTag} · <code>${escapeHtml(when)}</code>${cadencePart}`
    );
  }
  if (upcoming.length > 15) {
    lines.push("", `<i>Showing 15 of ${upcoming.length}. Open Calendar in Web UI to view all.</i>`);
  }

  await tgSendHtmlSafe({
    chat_id: chatId,
    ...(threadId ? { message_thread_id: threadId } : {}),
    text: lines.join("\n"),
  });
}

function formatCheckinSummaryHtml(summary) {
  const cleaned = sanitizeUserFacingReplyText(String(summary || ""));
  if (!cleaned) return "";
  // Wrap bare SKILL.md references in backticks so Telegram never auto-links `.md` as a domain.
  const safeMd = cleaned.replace(/(^|[\s(])(SKILL\.md)(?=$|[\s),.;:])/g, "$1`$2`");
  return markdownToTelegramHtml(safeMd);
}

function buildCheckinDeliveryMessage(delivery) {
  const items = Array.isArray(delivery?.items) ? delivery.items : [];
  const isUrgent = Boolean(delivery?.urgent);
  const isCompany = delivery?.scope === "company";
  const headerIcon = isUrgent ? "🚨" : items.some((i) => i.source === "auto") ? "✨" : "🔔";
  const headerTitle = isUrgent
    ? "<b>Urgent Check-In</b>"
    : items.length > 1
      ? `<b>${items.length} Check-In Updates</b>`
      : "<b>Check-In</b>";
  const scopeBadge = isCompany ? " · 🏢 Company Fleet" : "";

  const lines = [`${headerIcon} ${headerTitle}${scopeBadge}`, ""];
  if (items.length <= 1) {
    const item = items[0] || {};
    const title = item.title || delivery?.title || "Follow-up";
    const summary = item.summary && item.summary !== title ? item.summary : "";
    lines.push(`<b>${escapeHtml(title)}</b>`);
    if (summary) lines.push(formatCheckinSummaryHtml(summary));
  } else {
    for (const item of items.slice(0, 8)) {
      const prefix = item.urgent ? "🚨 " : item.source === "auto" ? "✨ " : "• ";
      const detail =
        item.summary && item.summary !== item.title
          ? `: ${formatCheckinSummaryHtml(item.summary)}`
          : "";
      lines.push(`${prefix}<b>${escapeHtml(item.title)}</b>${detail}`);
    }
  }

  const checkinIds = Array.isArray(delivery?.checkinIds) && delivery.checkinIds.length
    ? delivery.checkinIds
    : items.map((i) => i.checkinId).filter(Boolean);
  const topics = items.map((i) => i.topic).filter(Boolean);

  const snooze2hCb = putCallbackPayload({
    kind: "checkin_action",
    action: "snooze_2h",
    checkinIds,
    topics,
    deliveryId: delivery?.id || null,
    actorId: delivery?.actorId || "local-owner",
  });
  const tomorrowCb = putCallbackPayload({
    kind: "checkin_action",
    action: "tomorrow_9am",
    checkinIds,
    topics,
    deliveryId: delivery?.id || null,
    actorId: delivery?.actorId || "local-owner",
  });
  const muteCb = putCallbackPayload({
    kind: "checkin_action",
    action: "mute_topic",
    checkinIds,
    topics,
    deliveryId: delivery?.id || null,
    actorId: delivery?.actorId || "local-owner",
  });

  return {
    text: lines.join("\n"),
    reply_markup: {
      inline_keyboard: [
        [
          { text: "⏰ Snooze 2h", callback_data: `cb:${snooze2hCb}` },
          { text: "🌅 Tomorrow 9am", callback_data: `cb:${tomorrowCb}` },
          { text: "🔇 Mute", callback_data: `cb:${muteCb}` },
        ],
      ],
    },
  };
}

let checkinPollInFlight = false;
let actorTelegramDirectoryCache = { at: 0, byActorId: new Map() };
async function resolveTelegramChatIdForActor(
  actorId,
  { forceRefresh = false } = {},
) {
  if (!actorId || actorId === "local-owner" || actorId === "owner") {
    return Array.isArray(state.allowedUserIds) && state.allowedUserIds.length > 0
      ? state.allowedUserIds[0]
      : null;
  }
  if (/^tg:(-?\d+)$/.test(actorId)) {
    return Number(actorId.slice(3));
  }
  const now = Date.now();
  if (forceRefresh || now - actorTelegramDirectoryCache.at > 30_000) {
    try {
      const list = await gwFetch("/api/host/actors");
      const next = new Map();
      for (const a of list?.actors || []) {
        if (a?.status !== "active") continue;
        const tgId = a.channels?.telegramId;
        if (tgId && /^-?\d+$/.test(String(tgId))) {
          next.set(a.actorId, Number(tgId));
        } else if (
          a.fleetRole === "owner" &&
          Array.isArray(state.allowedUserIds) &&
          state.allowedUserIds.length > 0
        ) {
          next.set(a.actorId, state.allowedUserIds[0]);
        }
      }
      actorTelegramDirectoryCache = { at: now, byActorId: next };
    } catch {
      // Keep previous cache on transient fetch error.
    }
  }
  return actorTelegramDirectoryCache.byActorId.get(actorId) ?? null;
}

async function pollCheckinDeliveriesOnce() {
  if (checkinPollInFlight) return { delivered: 0 };
  checkinPollInFlight = true;
  try {
    const res = await gwFetch("/api/checkins/deliveries?channel=telegram");
    const deliveries = Array.isArray(res?.deliveries) ? res.deliveries : [];
    let delivered = 0;
    for (const dlv of deliveries) {
      let targetChatId = null;
      if (dlv.channelTarget && /^-?\d+$/.test(String(dlv.channelTarget))) {
        targetChatId = Number(dlv.channelTarget);
      } else {
        targetChatId = await resolveTelegramChatIdForActor(dlv.actorId);
      }
      if (!targetChatId) continue;
      const rendered = buildCheckinDeliveryMessage(dlv);
      await tgSendHtmlSafe({
        chat_id: targetChatId,
        text: rendered.text,
        reply_markup: rendered.reply_markup,
        disable_web_page_preview: true,
        link_preview_options: { is_disabled: true },
      });
      await gwFetch(`/api/checkins/deliveries/${encodeURIComponent(dlv.id)}/ack`, {
        method: "POST",
        body: JSON.stringify({}),
      }).catch(() => {});
      delivered++;
    }
    return { delivered };
  } catch {
    return { delivered: 0 };
  } finally {
    checkinPollInFlight = false;
  }
}

function buildBotCommandsList(branding = null) {
  const company = String(branding?.companyName || "").trim();
  const wsDesc = company ? `Open ${company} workspace` : "Open your web workspace";
  return [
    { command: "start", description: "Welcome and quick actions" },
    { command: "web", description: wsDesc },
    { command: "browser", description: "Open your private browser" },
    { command: "checkin", description: "Schedule a personal check-in" },
    { command: "followups", description: "View upcoming check-ins" },
    { command: "quiet", description: "Configure quiet hours" },
    { command: "help", description: "Show available commands" },
  ];
}

function formatBrandTitle(branding = null) {
  const companyName = String(branding?.companyName || "Workspace").trim() || "Workspace";
  const assistantName = String(branding?.assistantName || "").trim();
  if (assistantName && assistantName.toLowerCase() !== companyName.toLowerCase()) {
    return `${companyName} · ${assistantName}`;
  }
  return companyName;
}

function buildStartMessagePayload(branding = null, { isGroup = false } = {}) {
  const brandTitle = formatBrandTitle(branding);
  const tagline = String(branding?.tagline || "").trim();
  const channelGreeting = String(branding?.channelGreeting || "").trim();
  const bodyText =
    channelGreeting ||
    "Ask a question, share a file, or send a voice note to get started.";
  const lines = [`<b>${escapeHtml(brandTitle)}</b>`];
  if (tagline) {
    lines.push(`<i>${escapeHtml(tagline)}</i>`);
  }
  lines.push("");
  lines.push(escapeHtml(bodyText));
  if (!/(?:^|\s)\/help\b/i.test(bodyText)) {
    lines.push("Choose an option below or type /help anytime.");
  }
  const workspaceUrl = getPublicWorkspaceUrl();
  const openWorkspaceBtn = workspaceUrl
    ? buildInlineWebButton("🌐 Open Workspace", workspaceUrl, { isGroup })
    : { text: "🌐 Open Workspace", callback_data: "open_web" };
  return {
    text: lines.join("\n"),
    reply_markup: {
      inline_keyboard: [
        [
          openWorkspaceBtn,
          { text: "📖 Commands & Help", callback_data: "show_help" },
        ],
      ],
    },
  };
}

function buildHelpMessagePayload({
  branding = null,
  isOwner = false,
  isAdmin = false,
  isGroup = false,
} = {}) {
  const brandTitle = formatBrandTitle(branding);
  const greetingBlock = branding?.channelGreeting
    ? `\n${escapeHtml(branding.channelGreeting)}\n`
    : "\n";
  const personalSection =
    `\n<b>Commands:</b>\n` +
    `/web - Open your web workspace\n` +
    `/browser - Open your private browser\n` +
    `/checkin &lt;when&gt; &lt;what&gt; - Schedule a personal check-in\n` +
    `/followups - View upcoming check-ins\n` +
    `/quiet [HH:MM-HH:MM|off] - Configure quiet hours\n` +
    `/stop - Stop the current response\n` +
    `/help - Show this guide`;
  const adminSection =
    !isGroup && isAdmin
      ? `\n\n<b>Admin Commands:</b>\n` +
        `/admin - Open Fleet Admin Console\n` +
        `/fleet status · /fleet people - Health and team directory\n` +
        `/fleet mint · /fleet invite - Onboard a new member\n` +
        `/fleet cap · /fleet spend - Spend caps and live spend\n` +
        `/fleet approvals · /fleet offboard - Approvals and revocation\n` +
        `/fleet wake · /fleet sleep - Wake or sleep a worker\n` +
        `/brand · /brand set · /brand logo - Live company branding`
      : "";
  const ownerSection =
    !isGroup && isOwner
      ? `\n\n<b>Owner Controls</b>\n` +
        `/vault [add site] - Manage secure logins and cards\n` +
        `/phone - Open companion device viewer\n` +
        `/trustmode [owner_only|shared|guest] · /allowgroup · /disallowgroup\n` +
        `/allowuser &lt;userId&gt; [guest|shared] · /revokeuser · /users\n` +
        `/proposals · /traces [on|off] · /lock`
      : "";

  const workspaceUrl = getPublicWorkspaceUrl();
  const openWorkspaceBtn = workspaceUrl
    ? buildInlineWebButton("🌐 Open Workspace", workspaceUrl, { isGroup })
    : { text: "🌐 Open Workspace", callback_data: "open_web" };
  return {
    text: `<b>${escapeHtml(brandTitle)}</b>${greetingBlock}${personalSection}${adminSection}${ownerSection}`,
    reply_markup: {
      inline_keyboard: [[openWorkspaceBtn]],
    },
  };
}

function buildGroupSpeakerPayload({
  fleetActor = null,
  isOwner = false,
  sender = null,
  userId = null,
  trustTier = "shared",
} = {}) {
  const isExternal =
    trustTier === "untrusted" ||
    (!fleetActor && !isOwner);
  if (isExternal) {
    return {
      actorId: null,
      name: sender?.name || String(userId || "Guest"),
      role: "guest",
      fleetRole: "guest",
      allowedCapabilities: [],
      isExternal: true,
    };
  }
  if (fleetActor && fleetActor.status === "active") {
    const roleLower = String(fleetActor.fleetRole || fleetActor.role || "").toLowerCase();
    const caps =
      Array.isArray(fleetActor.allowedCapabilities) && fleetActor.allowedCapabilities.length > 0
        ? fleetActor.allowedCapabilities
        : roleLower === "owner" || roleLower === "admin"
          ? ["*"]
          : [];
    return {
      actorId: fleetActor.actorId,
      name: fleetActor.name || sender?.name || fleetActor.actorId,
      role: fleetActor.role || "member",
      fleetRole: fleetActor.fleetRole || "member",
      allowedCapabilities: caps,
      isExternal: false,
    };
  }
  return {
    actorId: "local-owner",
    name: sender?.name || "Workspace Owner",
    role: "owner",
    fleetRole: "owner",
    allowedCapabilities: ["*"],
    isExternal: false,
  };
}

async function sendWebSignInCard({
  chatId,
  threadId = undefined,
  userId,
  replyToMessageId = undefined,
  isGroup = false,
} = {}) {
  const isOwner = state.allowedUserIds.includes(userId);
  const pairedOwnerActor =
    isOwner && !isGroup && process.env.OMOS_FLEET_MULTI_ACTOR === "1"
      ? await resolveFleetActorForTelegramUser(userId, { forceRefresh: true })
      : null;
  if (isOwner && !(pairedOwnerActor && pairedOwnerActor.status === "active")) {
    const signedUrl = getWebSignedUrl(userId);
    if (!signedUrl) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `⚠️ <code>PUBLIC_HOST</code> is not configured.`,
      });
      return;
    }
    const branding = await getLiveBranding();
    const companyTitle = branding.companyName || "Workspace";
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text:
        `🌐 <b>${escapeHtml(companyTitle)} Workspace</b>\n` +
        `Owner-only single-use 5-minute sign-in link (use /lock anytime to revoke active sessions):`,
      reply_markup: {
        inline_keyboard: [
          [buildInlineWebButton(`🌐 Open ${companyTitle} Workspace`, signedUrl, { isGroup })],
        ],
      },
    });
    return;
  }

  if (isGroup) {
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      text: `⛔ Only the workspace owner can access <code>/web</code> in group chats. Send <code>/web</code> in a direct message for your personal sign-in link.`,
    });
    return;
  }

  const activeActor =
    pairedOwnerActor && pairedOwnerActor.status === "active"
      ? pairedOwnerActor
      : await resolveFleetActorForTelegramUser(userId, {
          forceRefresh: true,
        });
  if (!activeActor || activeActor.status !== "active") {
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      text:
        `⛔ Your Telegram account is not paired to an active workspace account.\n\n` +
        `Ask your workspace admin for an invite link, or pair your account in <b>Settings -&gt; Channels</b>.`,
    });
    return;
  }

  const publicHost = (process.env.PUBLIC_HOST || "").trim();
  const publicOrigin = publicHost
    ? /^https?:\/\//i.test(publicHost)
      ? publicHost.replace(/\/+$/, "")
      : `https://${publicHost}`
    : "";
  if (!publicOrigin) {
    await tgSendHtmlSafe({
      chat_id: chatId,
      text: `⚠️ <code>PUBLIC_HOST</code> is not configured.`,
    });
    return;
  }

  try {
    const { baseUrl, headers } = getGatewayConnection();
    const targetUrl = new URL(
      `/api/host/actors/${encodeURIComponent(activeActor.actorId)}/invite`,
      baseUrl.endsWith("/") ? baseUrl : baseUrl + "/",
    );
    const res = await fetch(targetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ttlSeconds: 900,
        ttlMinutes: 15,
        publicOrigin,
      }),
    });
    const rawBody = await res.text();
    let json = null;
    try {
      json = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      json = null;
    }
    if (!res.ok || !json?.token) {
      const errMsg =
        (typeof json?.error === "string" && json.error.trim()) ||
        `HTTP ${res.status}`;
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
        text: `⚠️ Could not generate your workspace sign-in link right now: <code>${escapeHtml(scrubErrorText(errMsg))}</code>`,
      });
      return;
    }
    const signInUrl =
      typeof json.inviteUrl === "string" && /^https?:\/\//i.test(json.inviteUrl)
        ? json.inviteUrl
        : `${publicOrigin}/auth/invite?token=${encodeURIComponent(json.token)}`;
    const branding = await getLiveBranding();
    const companyTitle = branding.companyName || "Workspace";
    const displayActorName = String(
      activeActor.name || activeActor.actorId,
    ).trim();
    await tgSendHtmlSafe({
      chat_id: chatId,
      text:
        `🌐 <b>${escapeHtml(companyTitle)} Workspace</b>\n` +
        `Personal 1-tap sign-in link for <b>${escapeHtml(displayActorName)}</b> (single-use, expires in 15 minutes):`,
      reply_markup: {
        inline_keyboard: [
          [buildInlineWebButton(`🌐 Open ${companyTitle} Workspace`, signInUrl, { isGroup })],
        ],
      },
    });
  } catch (err) {
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      text: `⚠️ Could not generate your workspace sign-in link right now: <code>${escapeHtml(scrubErrorText(err?.message || err))}</code>`,
    });
  }
}

function startCheckinPoller(options = {}) {
  const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : 20000;
  const timer = setInterval(() => {
    pollCheckinDeliveriesOnce().catch(() => {});
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function runPromptAndStream(
  chatId,
  threadId,
  userMessageId,
  sessionID,
  promptText,
  userId,
  files = [],
  routeOptions = {}
) {
  const startedAt = Date.now();
  const chatType = routeOptions.chatType || "private";
  const isGroup = isGroupChat(chatType);
  const initialTrustTier =
    routeOptions.trustTier || (isGroup ? "shared" : "private");
  const repoId = routeOptions.repoId || repoIdForScope(chatId, threadId, chatType);
  const actorId = routeOptions.actorId || null;
  let deliveryThreadId = threadId;
  let squashMergeTarget = null;
  scopeBySession.set(sessionID, { chatId, threadId: deliveryThreadId, userId, ...(actorId ? { actorId } : {}) });
  const prefs = getChatPrefs(chatId);

  // Immediately signal typing so users never experience a silent pause before the first edit.
  tgCall("sendChatAction", {
    chat_id: chatId,
    ...(deliveryThreadId ? { message_thread_id: deliveryThreadId } : {}),
    action: "typing",
  }).catch(() => {});

  let anchorMessageId = null;
  if (!routeOptions.ephemeralRun) {
    try {
      const preRes = await ocFetch(
        `/api/session/${encodeURIComponent(sessionID)}/message?limit=1&order=desc`
      );
      anchorMessageId = preRes?.data?.[0]?.id || null;
    } catch {}
  }

  const transcriptQuoteHtml = routeOptions.transcriptQuoteHtml || "";
  const initialBadge = formatTrustBadgeHtml(initialTrustTier, routeOptions.branch);
  const initialWorkingHtml = isToolTracesEnabled(chatId)
    ? "⏳ <b>Working...</b>"
    : "<i>Thinking...</i>";
  const initialStatusHtml = [initialBadge, transcriptQuoteHtml, initialWorkingHtml]
    .filter(Boolean)
    .join("\n");

  const shouldQuoteReply = Boolean(isGroup || routeOptions.replyToTurnId);
  let statusMsg = routeOptions.existingStatusMsg || null;
  if (statusMsg) {
    await tgEditHtmlSafe({
      chat_id: chatId,
      message_id: statusMsg.message_id,
      text: initialStatusHtml,
    }).catch(() => {});
  } else {
    statusMsg = await tgSendHtmlSafe({
      chat_id: chatId,
      ...(deliveryThreadId ? { message_thread_id: deliveryThreadId } : {}),
      ...(shouldQuoteReply && userMessageId ? { reply_to_message_id: userMessageId } : {}),
      text: initialStatusHtml,
    });
  }
  rememberMessageSession(chatId, statusMsg.message_id, sessionID);

  let resolveDone;
  const sseDonePromise = new Promise((r) => {
    resolveDone = r;
  });

  let finished = false;
  let lastEditAt = routeOptions.existingStatusMsg ? Date.now() : 0;
  let lastPreview = initialStatusHtml;
  let editInFlight = false;
  let pendingTimer = null;
  let fallbackTimer = null;
  const typingIntervalMs =
    Number.isFinite(routeOptions.typingIntervalMs) && routeOptions.typingIntervalMs > 0
      ? routeOptions.typingIntervalMs
      : 4500;
  const progressPollIntervalMs =
    Number.isFinite(routeOptions.progressPollIntervalMs) && routeOptions.progressPollIntervalMs > 0
      ? routeOptions.progressPollIntervalMs
      : 5000;
  const minEditGapMs =
    Number.isFinite(routeOptions.minEditGapMs) && routeOptions.minEditGapMs >= 0
      ? routeOptions.minEditGapMs
      : 1100;
  const rotateAfterMs =
    Number.isFinite(routeOptions.rotateAfterMs) && routeOptions.rotateAfterMs > 0
      ? routeOptions.rotateAfterMs
      : LONG_STEP_ROTATE_AFTER_MS;
  const rotateIntervalMs =
    Number.isFinite(routeOptions.rotateIntervalMs) && routeOptions.rotateIntervalMs > 0
      ? routeOptions.rotateIntervalMs
      : LONG_STEP_ROTATE_INTERVAL_MS;

  const runCtx = {
    sessionID,
    repoId,
    actorId,
    chatType,
    trustTier: initialTrustTier,
    turnId: null,
    branch: routeOptions.branch || "main",
    branchTitle: null,
    transcriptQuoteHtml,
    startedAt,
    lastToolEventAt: startedAt,
    childSessions: new Map(),
    registerChildSession: (childId, meta = {}) => {
      if (!childId || childId === sessionID) return;
      const prev = runCtx.childSessions.get(childId) || { id: childId };
      runCtx.childSessions.set(childId, {
        id: childId,
        agent: meta.agent || prev.agent || "worker",
        description: meta.description || prev.description || "",
        createdAt: meta.createdAt || prev.createdAt || Date.now(),
        isBusy: typeof meta.isBusy === "boolean" ? meta.isBusy : Boolean(prev.isBusy),
      });
      setChildParentMapping(childId, sessionID);
    },
    textByMsg: new Map(),
    textOrder: [],
    thinkingByMsg: new Map(),
    thinkingOrder: [],
    cachedToolSteps: [],
    turnError: "",
    needsRefresh: false,
    markDone: () => {
      if (!finished) {
        finished = true;
        resolveDone();
      }
    },
    scheduleUpdate: () => {
      if (finished || pendingTimer) return;
      const elapsed = Date.now() - lastEditAt;
      const delay =
        elapsed >= minEditGapMs ? (minEditGapMs === 0 ? 5 : 80) : minEditGapMs - elapsed;
      pendingTimer = setTimeout(async () => {
        pendingTimer = null;
        if (finished || editInFlight) return;
        editInFlight = true;
        try {
          if (runCtx.needsRefresh) {
            runCtx.needsRefresh = false;
            const turnMsgs = await fetchTurnMessages(sessionID, startedAt, anchorMessageId);
            const ext = await collectMergedTurnActivity(sessionID, turnMsgs, startedAt, runCtx);
            runCtx.cachedToolSteps = ext.toolSteps;
            if (ext.text && runCtx.textOrder.length === 0) {
              runCtx.textOrder.push("sync");
              runCtx.textByMsg.set("sync", ext.text);
            }
          }
          const streamText = runCtx.textOrder
            .map((id) => runCtx.textByMsg.get(id))
            .filter(Boolean)
            .join("\n\n")
            .trim();
          const streamThinking = runCtx.thinkingOrder
            .map((id) => runCtx.thinkingByMsg.get(id))
            .filter(Boolean)
            .join("\n\n")
            .trim();
          const nextPreview = buildLivePreviewHtml(sessionID, {
            text: streamText,
            thinking: prefs.thinking ? streamThinking : "",
            toolsUsed: [],
            toolSteps: runCtx.cachedToolSteps,
            branch: runCtx.branch,
            trustTier: runCtx.trustTier,
            transcriptQuoteHtml: runCtx.transcriptQuoteHtml,
            showToolTraces: isToolTracesEnabled(chatId),
            startedAt,
            lastToolEventAt: runCtx.lastToolEventAt,
            rotateAfterMs,
            rotateIntervalMs,
          });
          if (nextPreview !== lastPreview) {
            lastPreview = nextPreview;
            lastEditAt = Date.now();
            await tgEditHtmlSafe({
              chat_id: chatId,
              message_id: statusMsg.message_id,
              text: nextPreview,
            }).catch(() => {});
            if (!finished) {
              tgCall("sendChatAction", {
                chat_id: chatId,
                ...(deliveryThreadId ? { message_thread_id: deliveryThreadId } : {}),
                action: "typing",
              }).catch(() => {});
            }
          }
        } catch {}
        editInFlight = false;
      }, delay);
      pendingTimer.unref?.();
    },
  };

  // Register before POST /prompt so session.execution.started never triggers a duplicate background stream
  const prevRun = activeRunsBySession.get(sessionID);
  if (prevRun?.isBackground) prevRun.markDone();
  activeRunsBySession.set(sessionID, runCtx);

  const typingTimer = setInterval(() => {
    if (!finished) {
      tgCall("sendChatAction", {
        chat_id: chatId,
        ...(deliveryThreadId ? { message_thread_id: deliveryThreadId } : {}),
        action: "typing",
      }).catch(() => {});
    }
  }, typingIntervalMs);
  typingTimer.unref?.();

  tgCall("sendChatAction", {
    chat_id: chatId,
    ...(deliveryThreadId ? { message_thread_id: deliveryThreadId } : {}),
    action: "typing",
  }).catch(() => {});

  // Periodically refresh progress so long steps (>20s without tool events) smoothly rotate status text.
  fallbackTimer = setInterval(() => {
    if (!finished) {
      runCtx.needsRefresh = true;
      runCtx.scheduleUpdate();
    }
  }, progressPollIntervalMs);
  fallbackTimer.unref?.();

  try {
    const reply = await ocFetch(`/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      method: "POST",
      body: JSON.stringify(buildPromptRequestBody(promptText, files, routeOptions)),
    });

    if (reply?.turn) {
      runCtx.turnId = reply.turn;
      if (reply.branch) runCtx.branch = reply.branch;
      if (reply.branchTitle) runCtx.branchTitle = reply.branchTitle;
      if (reply.repoId) runCtx.repoId = reply.repoId;
      if (reply.trustTier) runCtx.trustTier = reply.trustTier;
      const liveMeta = {
        turnId: runCtx.turnId,
        branch: runCtx.branch,
        branchTitle: runCtx.branchTitle,
        repoId: runCtx.repoId,
        sessionID,
      };
      rememberMessageTurn(chatId, userMessageId, liveMeta);
      rememberMessageTurn(chatId, statusMsg.message_id, liveMeta);

      // Forum Supergroup 1-to-1 branch topic threading (gracefully falls back on any permission/API error)
      const isForumGeneral =
        Boolean(routeOptions.isForum) &&
        !routeOptions.isDedicatedBranchTopic &&
        (!threadId || threadId === 1);
      if (isForumGeneral && runCtx.branch && runCtx.branch !== "main") {
        let targetTopicThreadId = getBranchTopicThreadId(runCtx.repoId, runCtx.branch);
        let createdNewTopic = false;
        if (!targetTopicThreadId) {
          try {
            const topic = await tgCall("createForumTopic", {
              chat_id: chatId,
              name: String(runCtx.branchTitle || runCtx.branch).slice(0, 120),
            });
            if (topic?.message_thread_id) {
              targetTopicThreadId = topic.message_thread_id;
              createdNewTopic = true;
              rememberBranchTopic(chatId, targetTopicThreadId, {
                repoId: runCtx.repoId,
                branch: runCtx.branch,
                branchTitle: runCtx.branchTitle || runCtx.branch,
              });
              gwFetch("/api/host/branches", {
                method: "PATCH",
                body: JSON.stringify({
                  repoId: runCtx.repoId,
                  branch: runCtx.branch,
                  topicThreadId: targetTopicThreadId,
                }),
              }).catch(() => {});
            }
          } catch {
            targetTopicThreadId = null;
          }
        }
        if (targetTopicThreadId) {
          const topicStatusHtml = [
            formatTrustBadgeHtml(runCtx.trustTier, runCtx.branch),
            transcriptQuoteHtml,
            isToolTracesEnabled(chatId) ? "⏳ <b>Working…</b>" : "⏳ <i>Working…</i>",
          ]
            .filter(Boolean)
            .join("\n");
          const topicStatusMsg = await tgSendHtmlSafe({
            chat_id: chatId,
            message_thread_id: targetTopicThreadId,
            text: topicStatusHtml,
          }).catch(() => null);
          if (topicStatusMsg) {
            const generalPointerMsg = statusMsg;
            const pointerHtml = `🌿 ${createdNewTopic ? "Opened" : "Routed to"} topic for <code>${escapeHtml(runCtx.branch)}</code>`;
            await tgEditHtmlSafe({
              chat_id: chatId,
              message_id: generalPointerMsg.message_id,
              text: pointerHtml,
            }).catch(() => {});
            rememberMessageTurn(chatId, generalPointerMsg.message_id, liveMeta);
            deliveryThreadId = targetTopicThreadId;
            statusMsg = topicStatusMsg;
            lastPreview = topicStatusHtml;
            lastEditAt = Date.now();
            rememberMessageSession(chatId, statusMsg.message_id, sessionID);
            rememberMessageTurn(chatId, statusMsg.message_id, liveMeta);
            scopeBySession.set(sessionID, { chatId, threadId: deliveryThreadId, userId });
            squashMergeTarget = {
              chatId,
              threadId: threadId || undefined,
              branch: runCtx.branch,
            };
          }
        }
      }

      if (runCtx.branch && runCtx.branch !== "main") {
        runCtx.scheduleUpdate();
      }
    }

    const waitPromise = ocFetch(
      `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`,
      { method: "POST" }
    )
      .then(() => runCtx.markDone())
      .catch(() => runCtx.markDone());

    await Promise.race([waitPromise, sseDonePromise]);
  } catch (promptErr) {
    if (!runCtx.turnError) {
      runCtx.turnError = promptErr?.message || String(promptErr);
    }
  } finally {
    finished = true;
    clearInterval(typingTimer);
    if (fallbackTimer) clearInterval(fallbackTimer);
    if (pendingTimer) clearTimeout(pendingTimer);
    if (activeRunsBySession.get(sessionID) === runCtx) {
      activeRunsBySession.delete(sessionID);
    }
  }

  try {
    const delivered = await deliverTurnResult({
      chatId,
      threadId: deliveryThreadId,
      sessionID,
      userId,
      statusMsg,
      startedAt,
      anchorMessageId,
      runCtx,
      skipIfEmpty: false,
    });
    if (squashMergeTarget && !runCtx.turnError) {
      const mergeSummary = formatSquashMergeSummary(delivered?.text || "", promptText);
      const mergedMsg = await tgSendHtmlSafe({
        chat_id: squashMergeTarget.chatId,
        ...(squashMergeTarget.threadId ? { message_thread_id: squashMergeTarget.threadId } : {}),
        text: `✅ Merged <code>${escapeHtml(runCtx.branch)}</code> into main\n\n${escapeHtml(mergeSummary)}`,
      }).catch(() => null);
      if (mergedMsg?.message_id) {
        rememberMessageTurn(chatId, mergedMsg.message_id, {
          turnId: runCtx.turnId,
          branch: runCtx.branch,
          branchTitle: runCtx.branchTitle,
          repoId: runCtx.repoId,
          sessionID,
        });
      }
    }
  } finally {
    if (routeOptions.ephemeralRun) {
      delete registry.transcripts[sessionID];
      delete registry.sessions[sessionID];
      activeTurnBySession.delete(sessionID);
      scopeBySession.delete(sessionID);
      lastDeliveredMsgIdBySession.delete(sessionID);
      saveRegistry();
    }
  }
}

// ---------- Telegram Update Handler ----------

async function handleUpdate(update) {
  if (update.callback_query) {
    const cq = update.callback_query;
    const userId = cq.from?.id;
    const chatId = cq.message?.chat?.id;
    const chatType = cq.message?.chat?.type || "private";
    const threadId = cq.message?.message_thread_id;
    const cqIsGroup = isGroupChat(cq.message?.chat);
    const cqIsOwner = state.allowedUserIds.includes(userId);
    const cqAllowedUser =
      state.allowedUserIds.length === 0 || cqIsOwner;
    const cqFleetActor =
      !cqIsGroup && (!cqIsOwner || process.env.OMOS_FLEET_MULTI_ACTOR === "1")
        ? await resolveFleetActorForTelegramUser(userId)
        : null;
    const cqAllowedDmUser =
      !cqIsGroup && (Boolean(getDmUserAccess(userId)) || Boolean(cqFleetActor));
    const cqAllowedGroup =
      cqIsGroup &&
      Array.isArray(state.allowedGroupIds) &&
      state.allowedGroupIds.includes(String(chatId)) &&
      getGroupTrustMode(chatId) !== "owner_only" &&
      process.env.TELEGRAM_GROUP_REQUIRE_ALLOWED_USER !== "1";

    const data = cq.data || "";

    // CRITICAL SECURITY CHECK: owner-only enforcement on approval/permission/proposal/vault/phone/weblogin/dmaccess callbacks.
    // Physically verify `state.allowedUserIds.includes(cq.from.id)` before allowing any action.
    const isDirectApprovalCallback =
      data.startsWith("perm:") ||
      data.startsWith("pr:") ||
      data.startsWith("vault:") ||
      data.startsWith("weblogin:") ||
      data.startsWith("dmaccess:") ||
      data === "phone:open" ||
      data.startsWith("phone:") ||
      (cqIsGroup && data.startsWith("ans:"));
    const isScopedActorVaultDecision =
      !cqIsGroup &&
      Boolean(cqFleetActor?.actorId) &&
      (data.startsWith("vault:approve:") || data.startsWith("vault:reject:"));
    if (
      isDirectApprovalCallback &&
      !state.allowedUserIds.includes(userId) &&
      !isScopedActorVaultDecision
    ) {
      await tgCall("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "⛔ Only the workspace owner can approve this action.",
        show_alert: true,
      });
      return;
    }

    if (!cqAllowedUser && !cqAllowedGroup && !cqAllowedDmUser) {
      await tgCall("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "Unauthorized user.",
        show_alert: true,
      });
      return;
    }

    if (data.startsWith("cb:")) {
      const payload = getCallbackPayload(data.slice(3));
      if (!payload) {
        await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: "Action expired." });
        return;
      }

      const requiresOwnerApproval =
        Boolean(payload.ownerOnlyApproval) ||
        payload.kind === "perm" ||
        payload.kind === "pr_decide" ||
        (payload.kind === "gw_input" &&
          (payload.inputKind === "approval" || cqIsGroup));
      if (requiresOwnerApproval && !state.allowedUserIds.includes(userId)) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⛔ Only the workspace owner can approve this action.",
          show_alert: true,
        });
        return;
      }

      if (payload.kind === "pr_decide") {
        try {
          const decidedBy =
            extractTelegramSender({ from: cq.from }) || String(userId);
          const result = await gwFetch("/api/host/proposals/decide", {
            method: "POST",
            body: JSON.stringify({
              repoId: payload.repoId,
              proposalId: payload.proposalId,
              decision: payload.decision,
              decidedBy,
            }),
          });
          const statusLabel =
            result?.proposal?.status || payload.decision;
          await tgCall("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: `Proposal ${statusLabel}: ${payload.proposalId}`,
          });
          await tgEditHtmlSafe({
            chat_id: chatId,
            message_id: cq.message.message_id,
            text:
              `${cq.message.text || "Cross-Tier Proposal"}\n\n` +
              `<b>Decision:</b> <code>${escapeHtml(String(statusLabel))}</code>`,
          }).catch(() => {});
        } catch (err) {
          await tgCall("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: `Could not decide proposal: ${err.message}`.slice(0, 200),
            show_alert: true,
          });
        }
        return;
      }

      if (payload.kind === "gw_input") {
        try {
          const realSessionId = getRealSessionId(payload.sessionID) || payload.sessionID;
          const turn = payload.turnId || activeTurnBySession.get(payload.sessionID) || undefined;
          const decidedBy =
            extractTelegramSender({ from: cq.from }) || String(userId);
          const reply = await gwFetch("/api/host/input", {
            method: "POST",
            body: JSON.stringify({
              session: realSessionId,
              turn,
              requestId: payload.requestId,
              optionId: payload.optionId,
              decidedBy,
            }),
          });
          pendingFormsByMsg.delete(`${chatId}:${cq.message.message_id}`);
          await tgCall("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: `Answered: ${payload.label || payload.optionId}`,
          });
          const pending = reply?.pending || [];
          await tgEditHtmlSafe({
            chat_id: chatId,
            message_id: cq.message.message_id,
            text:
              `${cq.message.text || "Question"}\n\n` +
              `<b>Answered:</b> <code>${escapeHtml(String(payload.label || payload.optionId))}</code>` +
              (pending.length ? `\n<i>${pending.length} question(s) still pending.</i>` : ""),
          }).catch(() => {});
        } catch (err) {
          await tgCall("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: `Could not submit: ${err.message}`.slice(0, 200),
            show_alert: true,
          });
        }
        return;
      }

      if (payload.kind === "perm") {
        await ocFetch(
          `/api/session/${encodeURIComponent(payload.sessionID)}/permission/${encodeURIComponent(payload.requestID)}/reply`,
          { method: "POST", body: JSON.stringify({ decision: payload.decision }) }
        );
        await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: `Permission: ${payload.decision}` });
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: cq.message.message_id,
          text: `${cq.message.text || "Permission"}\n\n<b>Decision:</b> <code>${escapeHtml(payload.decision)}</code>`,
        }).catch(() => {});
        return;
      }

      if (payload.kind === "form_single") {
        await ocFetch(
          `/api/session/${encodeURIComponent(payload.sessionID)}/form/${encodeURIComponent(payload.formID)}/reply`,
          { method: "POST", body: JSON.stringify({ answer: { [payload.key]: payload.value } }) }
        );
        await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: "Submitted!" });
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: cq.message.message_id,
          text: `${cq.message.text || "Question"}\n\n<b>Answered:</b> <code>${escapeHtml(String(payload.value))}</code>`,
        }).catch(() => {});
        return;
      }

      if (payload.kind === "form_toggle") {
        if (payload.selected.has(payload.value)) payload.selected.delete(payload.value);
        else payload.selected.add(payload.value);
        const kb = cq.message.reply_markup?.inline_keyboard || [];
        const updatedKb = kb.map((row) =>
          row.map((btn) => {
            if (btn.callback_data === data) {
              const stripped = btn.text.replace(/^[☑☐]\s*/, "");
              return { ...btn, text: `${payload.selected.has(payload.value) ? "☑" : "☐"} ${stripped}` };
            }
            return btn;
          })
        );
        await tgCall("answerCallbackQuery", { callback_query_id: cq.id });
        await tgCall("editMessageReplyMarkup", {
          chat_id: chatId,
          message_id: cq.message.message_id,
          reply_markup: { inline_keyboard: updatedKb },
        }).catch(() => {});
        return;
      }

      if (payload.kind === "form_submit_multi") {
        const vals = Array.from(payload.selected);
        await ocFetch(
          `/api/session/${encodeURIComponent(payload.sessionID)}/form/${encodeURIComponent(payload.formID)}/reply`,
          { method: "POST", body: JSON.stringify({ answer: { [payload.key]: vals } }) }
        );
        await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: "Submitted!" });
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: cq.message.message_id,
          text: `${cq.message.text || "Question"}\n\n<b>Answered:</b> <code>${escapeHtml(vals.join(", "))}</code>`,
        }).catch(() => {});
        return;
      }

      if (payload.kind === "set_model") {
        await ocFetch(`/api/session/${encodeURIComponent(payload.sessionID)}/model`, {
          method: "POST",
          body: JSON.stringify({ model: payload.model }),
        });
        await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: `Model: ${payload.label}` });
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: cq.message.message_id,
          text: `🧠 Model set to <code>${escapeHtml(payload.label)}</code>`,
        }).catch(() => {});
        return;
      }

      if (payload.kind === "set_agent") {
        await ocFetch(`/api/session/${encodeURIComponent(payload.sessionID)}/agent`, {
          method: "POST",
          body: JSON.stringify({ agent: payload.agent }),
        });
        await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: `Agent: ${payload.agent}` });
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: cq.message.message_id,
          text: `🛠 Agent set to <code>${escapeHtml(payload.agent)}</code>`,
        }).catch(() => {});
        return;
      }

      if (payload.kind === "checkin_action") {
        const ids = Array.isArray(payload.checkinIds) ? payload.checkinIds : [];
        const topics = Array.isArray(payload.topics) ? payload.topics : [];
        const action = payload.action;
        const targetActorId =
          payload.actorId || resolveTelegramCheckinActorId(userId, cqFleetActor);
        try {
          let label = "Updated";
          if (action === "snooze_2h" || action === "tomorrow_9am") {
            const preset = action === "snooze_2h" ? "2h" : "tomorrow_9am";
            for (const cid of ids) {
              await gwFetch(`/api/checkins/${encodeURIComponent(cid)}/snooze`, {
                method: "POST",
                body: JSON.stringify({ preset, actorId: targetActorId }),
              });
            }
            label = action === "snooze_2h" ? "⏰ Snoozed 2 hours" : "🌅 Snoozed until tomorrow 9am";
          } else if (action === "mute_topic") {
            for (const cid of ids) {
              await gwFetch(`/api/checkins/${encodeURIComponent(cid)}`, {
                method: "PATCH",
                body: JSON.stringify({ status: "muted", actorId: targetActorId }),
              });
            }
            for (const topic of topics) {
              await gwFetch("/api/checkins", {
                method: "POST",
                body: JSON.stringify({
                  action: "mute",
                  topic,
                  actorId: targetActorId,
                }),
              }).catch(() => {});
            }
            label = "🔇 Muted";
          }
          await tgCall("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: label,
          });
          if (cq.message?.message_id) {
            await tgEditHtmlSafe({
              chat_id: chatId,
              message_id: cq.message.message_id,
              text: `${escapeHtml(cq.message.text || "Check-In")}\n\n<b>${escapeHtml(label)}</b>`,
            }).catch(() => {});
          }
        } catch (err) {
          await tgCall("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: `Check-in update failed: ${err.message}`.slice(0, 200),
            show_alert: true,
          });
        }
        return;
      }
      return;
    }

    if (data.startsWith("dmaccess:")) {
      if (!state.allowedUserIds.includes(userId)) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⛔ Only the workspace owner can approve this action.",
          show_alert: true,
        });
        return;
      }
      const parts = data.split(":");
      const action = parts[1] || "";
      const targetIdStr = String(parts[2] || "").trim();
      if (!targetIdStr || (action !== "guest" && action !== "shared" && action !== "deny")) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Invalid DM access action.",
          show_alert: true,
        });
        return;
      }
      const targetId = /^\d+$/.test(targetIdStr) ? Number(targetIdStr) : targetIdStr;
      const pending = dmAccessRequests.get(targetIdStr) || null;
      const existing = getDmUserAccess(targetIdStr);
      const displayName = pending?.name || existing?.name || targetIdStr;
      const displayUsername = pending?.username || existing?.username || null;
      const userDisplay = displayUsername
        ? `<b>${escapeHtml(displayName)}</b> (@${escapeHtml(displayUsername)})`
        : `<b>${escapeHtml(displayName)}</b>`;

      if (action === "guest" || action === "shared") {
        setDmUserAccess(targetIdStr, action, {
          name: displayName,
          username: displayUsername,
          approvedBy: userId,
        });
        dmAccessRequests.delete(targetIdStr);
        const tierLabel = action === "guest" ? "🌐 guest" : "👥 shared";
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: `✅ Approved as ${action}!`,
        });
        if (cq.message?.message_id) {
          await tgEditHtmlSafe({
            chat_id: chatId,
            message_id: cq.message.message_id,
            text:
              `✅ Approved ${userDisplay} (<code>${escapeHtml(targetIdStr)}</code>) as ${tierLabel}\n` +
              `<i>(revoke anytime with <code>/revokeuser ${escapeHtml(targetIdStr)}</code>)</i>`,
          }).catch(() => {});
        }
        const botHandle = botIdentity.username || "omos_one_bot";
        const targetChatId = pending?.chatId || targetId;
        await tgSendHtmlSafe({
          chat_id: targetChatId,
          text: `✅ You've been approved for @${escapeHtml(botHandle)} (${tierLabel}). Go ahead and send your message!`,
        }).catch(() => {});
        return;
      }

      dmAccessRequests.delete(targetIdStr);
      await tgCall("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "❌ DM access denied.",
      });
      if (cq.message?.message_id) {
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: cq.message.message_id,
          text: `❌ Denied DM access for ${userDisplay} (<code>${escapeHtml(targetIdStr)}</code>).`,
        }).catch(() => {});
      }
      const targetChatId = pending?.chatId || targetId;
      await tgSendHtmlSafe({
        chat_id: targetChatId,
        text: `⛔ Your access request was declined by the workspace owner.`,
      }).catch(() => {});
      return;
    }

    if (data.startsWith("weblogin:approve:") || data.startsWith("weblogin:deny:")) {
      if (!state.allowedUserIds.includes(userId)) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⛔ Only the workspace owner can approve web sign-in.",
          show_alert: true,
        });
        return;
      }
      const isApprove = data.startsWith("weblogin:approve:");
      const reqId = data
        .slice(isApprove ? "weblogin:approve:".length : "weblogin:deny:".length)
        .trim();
      pruneWebLoginRequests();
      const entry = webLoginRequests.get(reqId);
      if (
        !entry ||
        entry.status === "expired" ||
        entry.epoch !== (state.neoAuthEpoch || 1) ||
        Date.now() >= entry.expiresAt
      ) {
        if (entry) entry.status = "expired";
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Sign-in request expired.",
          show_alert: true,
        });
        if (cq.message?.message_id) {
          await tgEditHtmlSafe({
            chat_id: chatId,
            message_id: cq.message.message_id,
            text: entry?.isAdmin
              ? `⏱️ <b>Fleet Admin sign-in request expired.</b>`
              : `⏱️ <b>Web sign-in request expired.</b>`,
          }).catch(() => {});
        }
        return;
      }
      if (entry.status !== "pending") {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: `Already ${entry.status}.`,
        });
        return;
      }
      if (isApprove) {
        entry.status = "approved";
        entry.approvedBy = userId;
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: entry.isAdmin ? "✅ Fleet Admin sign-in approved!" : "✅ Web sign-in approved!",
        });
        if (cq.message?.message_id) {
          await tgEditHtmlSafe({
            chat_id: chatId,
            message_id: cq.message.message_id,
            text: entry.isAdmin
              ? `✅ Fleet Admin sign-in approved (8-hour isolated session; use /revoke anytime to sign out)\n` +
                `Code: <code>${escapeHtml(entry.pairCode)}</code> · <code>${escapeHtml(summarizeUserAgent(entry.userAgent))}</code>`
              : `✅ Web sign-in approved (valid for 30 days; use /revoke anytime to sign out)\n` +
                `Code: <code>${escapeHtml(entry.pairCode)}</code> · <code>${escapeHtml(summarizeUserAgent(entry.userAgent))}</code>`,
          }).catch(() => {});
        }
      } else {
        entry.status = "denied";
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: entry.isAdmin ? "❌ Fleet Admin sign-in denied." : "❌ Web sign-in denied.",
        });
        if (cq.message?.message_id) {
          await tgEditHtmlSafe({
            chat_id: chatId,
            message_id: cq.message.message_id,
            text:
              (entry.isAdmin ? `❌ Fleet Admin sign-in denied\n` : `❌ Web sign-in denied\n`) +
              `Code: <code>${escapeHtml(entry.pairCode)}</code> · <code>${escapeHtml(entry.clientIp)}</code>`,
          }).catch(() => {});
        }
      }
      return;
    }

    if (data.startsWith("vault:card:")) {
      if (!state.allowedUserIds.includes(userId)) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⛔ Only the workspace owner can mint a Vault Card.",
          show_alert: true,
        });
        return;
      }
      const site = data.slice("vault:card:".length).trim();
      try {
        await mintAndSendVaultCard(chatId, threadId, site);
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Secure Vault Card minted (15 min).",
        });
      } catch (err) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: `Vault Card error: ${err.message}`.slice(0, 200),
          show_alert: true,
        });
      }
      return;
    }

    if (data.startsWith("vault:approve:") || data.startsWith("vault:reject:")) {
      const isOwnerVaultDecision = state.allowedUserIds.includes(userId);
      const scopedActorId =
        !isOwnerVaultDecision && !cqIsGroup && cqFleetActor?.actorId
          ? cqFleetActor.actorId
          : null;
      if (!isOwnerVaultDecision && !scopedActorId) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⛔ Only the workspace owner can approve this action.",
          show_alert: true,
        });
        return;
      }
      const isApprove = data.startsWith("vault:approve:");
      const reqId = data.slice(isApprove ? "vault:approve:".length : "vault:reject:".length).trim();
      if (!/^req_[a-f0-9]{24}$/.test(reqId)) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Invalid login request ID.",
          show_alert: true,
        });
        return;
      }
      try {
        const action = isApprove ? "approve" : "reject";
        const result = await vaultFetch(`/v1/login-requests/${encodeURIComponent(reqId)}/${action}`, {
          method: "POST",
          ...(scopedActorId ? { headers: { "x-omos-actor-id": scopedActorId } } : {}),
          body: JSON.stringify({}),
        });
        const statusLabel = result?.status || (isApprove ? "filled" : "rejected");
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: isApprove ? `Login approved (${statusLabel})` : "Login request rejected",
        });
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: cq.message.message_id,
          text:
            `${cq.message.text || "Vault Login Request"}\n\n` +
            `<b>Decision:</b> <code>${escapeHtml(String(statusLabel))}</code>`,
        }).catch(() => {});
      } catch (err) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: `Vault error: ${err.message}`.slice(0, 200),
          show_alert: true,
        });
      }
      return;
    }

    if (data === "phone:open") {
      if (!state.allowedUserIds.includes(userId)) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⛔ Only the workspace owner can open the Android screen.",
          show_alert: true,
        });
        return;
      }
      try {
        await sendPhoneViewer(chatId, threadId, { editMessageId: cq.message?.message_id });
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Android phone menu refreshed.",
        });
      } catch (err) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: `Android Bridge error: ${err.message}`.slice(0, 200),
          show_alert: true,
        });
      }
      return;
    }

    if (data === "phone:apps") {
      if (!state.allowedUserIds.includes(userId)) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⛔ Only the workspace owner can list Android apps.",
          show_alert: true,
        });
        return;
      }
      try {
        const { packages } = await sendPhoneAppsList(chatId, threadId, {
          editMessageId: cq.message?.message_id,
        });
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: `${packages.length} installed app(s).`,
        });
      } catch (err) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: `Android Bridge error: ${err.message}`.slice(0, 200),
          show_alert: true,
        });
      }
      return;
    }

    if (data.startsWith("phone:install_approve:") || data.startsWith("phone:install_reject:")) {
      if (!state.allowedUserIds.includes(userId)) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⛔ Only the workspace owner can approve Android app installs.",
          show_alert: true,
        });
        return;
      }
      const isApprove = data.startsWith("phone:install_approve:");
      const reqId = data
        .slice(isApprove ? "phone:install_approve:".length : "phone:install_reject:".length)
        .trim();
      if (!/^inst_[a-f0-9]{24}$/.test(reqId)) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Invalid install request ID.",
          show_alert: true,
        });
        return;
      }
      const baseText = escapeHtml(cq.message?.text || "Android App Install Request");
      if (!isApprove) {
        try {
          const result = await phoneFetch(
            `/v1/phone/install-requests/${encodeURIComponent(reqId)}/reject`,
            { method: "POST", body: JSON.stringify({}) },
          );
          const statusLabel = result?.status || "rejected";
          await tgCall("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "Install request rejected.",
          });
          await tgEditHtmlSafe({
            chat_id: chatId,
            message_id: cq.message.message_id,
            text: `${baseText}\n\n❌ <b>Decision:</b> <code>${escapeHtml(String(statusLabel))}</code>`,
          }).catch(() => {});
        } catch (err) {
          await tgCall("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: `Install reject error: ${err.message}`.slice(0, 200),
            show_alert: true,
          });
        }
        return;
      }

      // Approve flow: answer callback immediately (downloads can take >10s), then execute and edit card.
      await tgCall("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "⏳ Downloading, verifying & installing APK...",
      }).catch(() => {});
      await tgEditHtmlSafe({
        chat_id: chatId,
        message_id: cq.message.message_id,
        text: `${baseText}\n\n⏳ <b>Status:</b> Downloading, verifying SHA-256 &amp; installing APK...`,
      }).catch(() => {});
      try {
        const result = await phoneFetch(
          `/v1/phone/install-requests/${encodeURIComponent(reqId)}/approve`,
          { method: "POST", body: JSON.stringify({}) },
        );
        const shaShort = result?.sha256 ? escapeHtml(String(result.sha256)) : "verified";
        const sizeLabel =
          typeof result?.bytes === "number" ? escapeHtml(formatByteSize(result.bytes)) : "";
        const sizeSuffix = sizeLabel ? ` (${sizeLabel})` : "";
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: cq.message.message_id,
          text:
            `${baseText}\n\n` +
            `✅ <b>Installed</b>${sizeSuffix}\n` +
            `<b>SHA-256:</b> <code>${shaShort}</code>`,
        }).catch(() => {});
      } catch (err) {
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: cq.message.message_id,
          text:
            `${baseText}\n\n` +
            `❌ <b>Install failed:</b> <code>${escapeHtml(scrubErrorText(err?.message || err))}</code>`,
        }).catch(() => {});
      }
      return;
    }

    if (data.startsWith("checkin:")) {
      const parts = data.split(":");
      const action = parts[1] || "";
      const cid = parts.slice(2).join(":").trim();
      if (!cid) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Invalid check-in action.",
          show_alert: true,
        });
        return;
      }
      try {
        const targetActorId = resolveTelegramCheckinActorId(userId, cqFleetActor);
        let label = "Updated";
        if (action === "snooze_2h" || action === "tomorrow_9am") {
          const preset = action === "snooze_2h" ? "2h" : "tomorrow_9am";
          await gwFetch(`/api/checkins/${encodeURIComponent(cid)}/snooze`, {
            method: "POST",
            body: JSON.stringify({ preset, actorId: targetActorId }),
          });
          label = action === "snooze_2h" ? "⏰ Snoozed 2 hours" : "🌅 Snoozed until tomorrow 9am";
        } else if (action === "mute" || action === "mute_topic") {
          await gwFetch(`/api/checkins/${encodeURIComponent(cid)}`, {
            method: "PATCH",
            body: JSON.stringify({ status: "muted", actorId: targetActorId }),
          });
          label = "🔇 Muted";
        }
        await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: label });
        if (cq.message?.message_id) {
          await tgEditHtmlSafe({
            chat_id: chatId,
            message_id: cq.message.message_id,
            text: `${escapeHtml(cq.message.text || "Check-In")}\n\n<b>${escapeHtml(label)}</b>`,
          }).catch(() => {});
        }
      } catch (err) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: `Check-in update failed: ${err.message}`.slice(0, 200),
          show_alert: true,
        });
      }
      return;
    }

    if (data === "show_branches") {
      await tgCall("answerCallbackQuery", { callback_query_id: cq.id });
      await sendBranchesMenu(chatId, threadId, chatType, Boolean(cq.message?.chat?.is_forum), {
        ...(cqFleetActor
          ? { repoIdOverride: `actor:${cqFleetActor.actorId}`, actorId: cqFleetActor.actorId }
          : {}),
      });
      return;
    }

    if (data === "show_sessions") {
      await tgCall("answerCallbackQuery", { callback_query_id: cq.id });
      await sendSessionsMenu(chatId, threadId);
      return;
    }

    if (data.startsWith("switch:")) {
      const targetId = data.slice("switch:".length);
      state.activeSessionByScope[scopeKey(chatId, threadId)] = targetId;
      saveState(state);
      scopeBySession.set(targetId, { chatId, threadId });
      const info = await ocFetch(`/api/session/${encodeURIComponent(targetId)}`).catch(() => null);
      await tgCall("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: `Switched to ${info?.data?.title || targetId}`,
      });
      const sent = await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `✅ Active session: <b>${escapeHtml(info?.data?.title || targetId)}</b> (<code>${escapeHtml(targetId.slice(0, 14))}</code>)`,
      });
      rememberMessageSession(chatId, sent.message_id, targetId);
      return;
    }

    if (data === "new_session") {
      const dir = state.directoryByChat[String(chatId)] || DEFAULT_DIR;
      const created = await createSession(dir);
      state.activeSessionByScope[scopeKey(chatId, threadId)] = created.id;
      saveState(state);
      scopeBySession.set(created.id, { chatId, threadId });
      await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: "Created new session!" });
      const sent = await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `➕ Started new session <code>${escapeHtml(created.id)}</code>`,
      });
      rememberMessageSession(chatId, sent.message_id, created.id);
      return;
    }

    if (data === "open_web") {
      await tgCall("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "Generating workspace link...",
      }).catch(() => {});
      await sendWebSignInCard({
        chatId,
        threadId,
        userId,
        isGroup: isGroupChat(cq.message?.chat),
      });
      return;
    }

    if (data === "show_help") {
      await tgCall("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "Opening commands...",
      }).catch(() => {});
      const branding = await getLiveBranding();
      const cqIsGroup = isGroupChat(cq.message?.chat);
      const isOwner = state.allowedUserIds.includes(userId);
      const isAdmin = isTelegramFleetAdmin(userId, cqFleetActor);
      const helpPayload = buildHelpMessagePayload({
        branding,
        isOwner,
        isAdmin,
        isGroup: cqIsGroup,
      });
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: helpPayload.text,
        reply_markup: helpPayload.reply_markup,
      });
      return;
    }

    if (data === "open_ui") {
      if (!state.allowedUserIds.includes(userId)) {
        await tgCall("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⛔ Only the workspace owner can open workspace links.",
          show_alert: true,
        });
        return;
      }
      await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: "Opening links..." });
      const branding = await getLiveBranding();
      const neoUrl = getNeoPublicUrl();
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `🌐 <b>${escapeHtml(branding.companyName)} Workspace</b>` + (neoUrl ? ` &amp; Browser` : ``),
        reply_markup: buildUiKeyboard(chatId, userId, branding),
      });
      return;
    }
    return;
  }

  const msg = update.message;
  if (!msg) return;

  const imageAttachmentMeta = extractTelegramImageMeta(msg);
  const audioAttachmentMeta = !imageAttachmentMeta ? extractTelegramAudioMeta(msg) : null;
  const rawCaptionText = (msg.caption || "").trim();
  const rawText = (msg.text || rawCaptionText).trim();
  if (!rawText && !imageAttachmentMeta && !audioAttachmentMeta) return;

  const userId = msg.from?.id;
  const chatId = msg.chat.id;
  const chatType = msg.chat?.type || "private";
  const isGroup = isGroupChat(msg.chat);
  const isForum = Boolean(msg.chat?.is_forum);
  const threadId = msg.message_thread_id;
  const sender = extractTelegramSender(msg);

  const dedicatedTopic =
    isGroup && threadId ? getBranchTopicByThread(chatId, threadId) : null;
  const replyTurnMeta =
    msg.reply_to_message && getMessageTurn(chatId, msg.reply_to_message.message_id);
  const pendingForm =
    msg.reply_to_message && pendingFormsByMsg.get(`${chatId}:${msg.reply_to_message.message_id}`);

  // Group Mention & Reply Gating (never interrupt human banter, never transcribe unmentioned
  // voice notes, and never spam "Unauthorized" in group chats).
  if (
    isGroup &&
    !shouldHandleGroupMessage(msg, {
      botId: botIdentity.id,
      botUsername: botIdentity.username,
      isKnownBotTurn: Boolean(replyTurnMeta),
      isPendingForm: Boolean(pendingForm),
      isDedicatedBranchTopic: Boolean(dedicatedTopic),
    })
  ) {
    return;
  }

  const captionText = isGroup ? stripBotMention(rawCaptionText, botIdentity.username) : rawCaptionText;
  let text = botIdentity.username ? stripBotMention(rawText, botIdentity.username) : rawText;

  // Handle self-serve channel pairing in private DMs BEFORE the unknown-user gate
  // (and before any fresh-instance owner auto-claim).
  if (!isGroup && !imageAttachmentMeta && !audioAttachmentMeta) {
    const pairCode = parsePairCommand(text);
    if (pairCode) {
      const displayName =
        sender?.name ||
        [msg.from?.first_name, msg.from?.last_name]
          .map((v) => (typeof v === "string" ? v.trim() : ""))
          .filter(Boolean)
          .join(" ") ||
        (msg.from?.username
          ? `@${msg.from.username.replace(/^@+/, "")}`
          : String(userId));
      try {
        const { baseUrl, headers } = getGatewayConnection();
        const targetUrl = new URL(
          "/api/host/channels/pair/redeem",
          baseUrl.endsWith("/") ? baseUrl : baseUrl + "/"
        );
        const res = await fetch(targetUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            code: pairCode,
            channel: "telegram",
            externalId: String(userId),
            displayName,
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
          fleetActorCache.delete(String(userId));
          const branding = await getLiveBranding();
          const actorName = String(
            json.actor.name || json.actor.actorId || "your account"
          ).trim();
          const assistantLine =
            branding.assistantName &&
            branding.assistantName.toLowerCase() !== branding.companyName.toLowerCase()
              ? `\nYour assistant <b>${escapeHtml(branding.assistantName)}</b> is ready.`
              : "";
          const greetingLine = branding.channelGreeting
            ? `\n\n${escapeHtml(branding.channelGreeting)}`
            : "";
          await tgSendHtmlSafe({
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text:
              `Connected! Your Telegram is now paired to <b>${escapeHtml(actorName)}</b>'s private ${escapeHtml(branding.companyName)} workspace.${assistantLine}${greetingLine}\n\n` +
              `Every message you send here routes privately to your own workspace, files, calendar, and browser.`,
          });
        } else {
          const errMsg =
            (typeof json?.error === "string" && json.error.trim()) ||
            (res.status === 410
              ? "This pairing code has expired or was already used."
              : res.status === 409
                ? "This Telegram account is already paired to another workspace account."
                : "Invalid or expired pairing code.");
          await tgSendHtmlSafe({
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text:
              `⚠️ ${escapeHtml(errMsg)}\n\n` +
              `Open <b>Settings -&gt; Channels</b> in your workspace for a fresh link.`,
          });
        }
      } catch (err) {
        await tgSendHtmlSafe({
          chat_id: chatId,
          reply_to_message_id: msg.message_id,
          text:
            `⚠️ Could not complete pairing right now: <code>${escapeHtml(scrubErrorText(err?.message || err))}</code>\n\n` +
            `Open <b>Settings -&gt; Channels</b> in your workspace for a fresh link.`,
        });
      }
      return;
    }

    if (/^\/pair(?:@[A-Za-z0-9_]+)?$/i.test(text)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        text:
          `Usage: <code>/pair &lt;CODE&gt;</code>\n\n` +
          `Open your company workspace -&gt; <b>Settings -&gt; Channels -&gt; Connect Telegram</b> to generate a 1-tap link or code.`,
      });
      return;
    }
  }

  let isAllowedUser = state.allowedUserIds.includes(userId);
  let fleetActor = null;
  let turnTrust = { allowed: true, trustTier: "private" };
  let groupSpeaker = null;
  let groupScope = null;
  if (!isGroup) {
    if (
      state.allowedUserIds.length === 0 &&
      userId &&
      process.env.OMOS_FLEET_MULTI_ACTOR !== "1"
    ) {
      state.allowedUserIds.push(userId);
      saveState(state);
      isAllowedUser = true;
    }
    if (state.allowedUserIds.includes(userId)) {
      turnTrust = { allowed: true, trustTier: "private" };
      if (process.env.OMOS_FLEET_MULTI_ACTOR === "1") {
        fleetActor = await resolveFleetActorForTelegramUser(userId);
      }
    } else {
      fleetActor = await resolveFleetActorForTelegramUser(userId);
      if (fleetActor) {
        turnTrust = { allowed: true, trustTier: fleetActor.trustTier || "private" };
      } else {
        const dmAccess = getDmUserAccess(userId);
        if (dmAccess) {
          turnTrust =
            dmAccess.tier === "guest"
              ? { allowed: true, trustTier: "untrusted", untrustedMode: "chat" }
              : { allowed: true, trustTier: "shared", untrustedMode: false };
        } else if (process.env.OMOS_FLEET_MULTI_ACTOR === "1") {
          await tgSendHtmlSafe({
            chat_id: chatId,
            text:
              `I don't recognize your Telegram account yet. Open your company workspace -&gt; <b>Settings -&gt; Channels -&gt; Connect Telegram</b> to pair in one tap.`,
          });
          return;
        } else {
          const key = String(userId);
          const now = Date.now();
          const existingReq = dmAccessRequests.get(key);
          const withinCooldown =
            Boolean(existingReq?.notifiedAt) &&
            now - existingReq.notifiedAt < DM_ACCESS_COOLDOWN_MS;
          const senderName =
            sender?.name ||
            [msg.from?.first_name, msg.from?.last_name]
              .map((v) => (typeof v === "string" ? v.trim() : ""))
              .filter(Boolean)
              .join(" ") ||
            (msg.from?.username
              ? `@${msg.from.username.replace(/^@+/, "")}`
              : String(userId));
          const senderUsername = sender?.username || null;
          const rawPreview =
            text ||
            (audioAttachmentMeta
              ? "(voice note)"
              : imageAttachmentMeta
                ? "(image)"
                : "(message)");
          const previewText =
            rawPreview.length > 160 ? `${rawPreview.slice(0, 157)}...` : rawPreview;

          if (withinCooldown) {
            existingReq.sampleText = previewText;
            existingReq.chatId = chatId;
            await tgSendHtmlSafe({
              chat_id: chatId,
              text: `⏳ Your access request is already pending owner approval.`,
            });
            return;
          }

          const primaryOwnerId = state.allowedUserIds[0];
          dmAccessRequests.set(key, {
            userId,
            chatId,
            name: senderName,
            username: senderUsername,
            sampleText: previewText,
            requestedAt: existingReq?.requestedAt || now,
            notifiedAt: now,
          });

          await tgSendHtmlSafe({
            chat_id: chatId,
            text:
              `👋 Hi ${escapeHtml(senderName)}! I've sent an access request to the workspace owner. ` +
              `You'll be notified here as soon as it's approved.\n` +
              `<i>(Your Telegram ID: <code>${escapeHtml(userId)}</code>)</i>`,
          });

          if (primaryOwnerId) {
            const userDisplay = senderUsername
              ? `<b>${escapeHtml(senderName)}</b> (@${escapeHtml(senderUsername)})`
              : `<b>${escapeHtml(senderName)}</b>`;
            await tgSendHtmlSafe({
              chat_id: primaryOwnerId,
              text:
                `👋 <b>New DM Access Request</b>\n` +
                `User: ${userDisplay}\n` +
                `Telegram ID: <code>${escapeHtml(userId)}</code>\n` +
                `Message: <i>${escapeHtml(previewText)}</i>`,
              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text: "🌐 Approve as Guest",
                      callback_data: `dmaccess:guest:${userId}`,
                    },
                    {
                      text: "👥 Approve as Shared",
                      callback_data: `dmaccess:shared:${userId}`,
                    },
                  ],
                  [{ text: "❌ Deny", callback_data: `dmaccess:deny:${userId}` }],
                ],
              },
            }).catch(() => {});
          }
          return;
        }
      }
    }
  } else {
    const isAllowedGroup =
      Array.isArray(state.allowedGroupIds) &&
      state.allowedGroupIds.includes(String(chatId));
    const requireAllowedUserInGroup =
      process.env.TELEGRAM_GROUP_REQUIRE_ALLOWED_USER === "1";
    const currentGroupMode = getGroupTrustMode(chatId);
    const effectiveGroupMode = requireAllowedUserInGroup
      ? "owner_only"
      : currentGroupMode;
    const isMultiActor = process.env.OMOS_FLEET_MULTI_ACTOR === "1";
    if (userId) {
      fleetActor = await resolveFleetActorForTelegramUser(userId);
    }
    const isFleetMember = Boolean(fleetActor && fleetActor.status === "active");
    const isEffectiveOwner =
      isAllowedUser || (isFleetMember && String(fleetActor.fleetRole || "").toLowerCase() === "owner");
    turnTrust = resolveGroupTurnTrust({
      isGroup: true,
      isOwner: isEffectiveOwner,
      isFleetMember,
      multiActorMode: isMultiActor,
      groupAuthorized: isAllowedGroup && !requireAllowedUserInGroup,
      groupTrustMode: effectiveGroupMode,
    });
    const isGroupAdminCmd =
      !imageAttachmentMeta &&
      !audioAttachmentMeta &&
      /^\/(?:allowgroup|disallowgroup|trustmode)(?:\s|$)/i.test(text);
    const isFleetOrBrandCmd =
      (!imageAttachmentMeta && !audioAttachmentMeta && /^\/(?:fleet|brand)(?:\s|$)/i.test(text)) ||
      (Boolean(imageAttachmentMeta) && /^\/(?:brand\s+logo|fleet\s+brand\s+logo)(?:\s|$)/i.test(text));
    const isAdminConsoleCmd =
      !imageAttachmentMeta && !audioAttachmentMeta && /^\/admin(?:\s|$)/i.test(text);
    if (isFleetOrBrandCmd) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `Admin fleet and branding commands only work in a direct message with the bot.`,
      });
      return;
    }
    if (isAdminConsoleCmd) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Only the workspace owner can access <code>/admin</code>, and only in a direct message.`,
      });
      return;
    }
    if (!turnTrust.allowed && !isGroupAdminCmd) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: isAllowedGroup
          ? `⛔ This group is in <code>owner_only</code> mode. Only the workspace owner can run prompts here (admin can change with <code>/trustmode shared</code> or <code>/trustmode guest</code>).`
          : `⛔ This group isn't authorized yet. An admin can run /allowgroup here.`,
      });
      return;
    }
    groupSpeaker = buildGroupSpeakerPayload({
      fleetActor,
      isOwner: isEffectiveOwner,
      sender,
      userId,
      trustTier: turnTrust.trustTier,
    });
    const chatTitle = typeof msg.chat?.title === "string" ? msg.chat.title.trim() : "";
    groupScope = chatTitle ? `${chatTitle} (${chatId})` : `group:${chatId}`;
  }

  if (!text && !imageAttachmentMeta && !audioAttachmentMeta) return;

  // Full Admin Omnichannel Controls in DM: /fleet ..., /brand ..., and photo /brand logo
  if (
    !isGroup &&
    ((!imageAttachmentMeta && !audioAttachmentMeta && /^\/(?:fleet|brand)(?:\s|$)/i.test(text)) ||
      (Boolean(imageAttachmentMeta) && /^\/(?:brand\s+logo|fleet\s+brand\s+logo)(?:\s|$)/i.test(text)))
  ) {
    const isOwner = state.allowedUserIds.includes(userId);
    const verifiedActor =
      !isOwner || process.env.OMOS_FLEET_MULTI_ACTOR === "1"
        ? await resolveFleetActorForTelegramUser(userId, { forceRefresh: true })
        : fleetActor;
    if (!isTelegramFleetAdmin(userId, verifiedActor)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        text: `Admin access required. Only workspace owners and fleet admins can run fleet or branding commands.`,
      });
      return;
    }
    const resolvedActorId = resolveTelegramCheckinActorId(userId, verifiedActor);

    // Photo / image document logo upload (/brand logo or /fleet brand logo)
    if (imageAttachmentMeta) {
      try {
        const downloaded = await tgDownloadFile(imageAttachmentMeta.fileId);
        const mimeType = inferImageMime(
          downloaded.filePath,
          imageAttachmentMeta.mime,
          downloaded.contentType
        );
        if (!BRANDING_ALLOWED_LOGO_MIMES.has(mimeType)) {
          await tgSendHtmlSafe({
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: `⚠️ Please send a PNG, JPEG, or WebP image with caption <code>/brand logo</code>.`,
          });
          return;
        }
        if (!downloaded.buffer || downloaded.buffer.length === 0) {
          await tgSendHtmlSafe({
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: `⚠️ Downloaded logo image was empty. Please try again.`,
          });
          return;
        }
        if (downloaded.buffer.length > BRANDING_LOGO_MAX_BYTES) {
          await tgSendHtmlSafe({
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: `⚠️ Logo image is too large (${formatByteSize(downloaded.buffer.length)}). Maximum size is 256 KB.`,
          });
          return;
        }
        const uploadRes = await uploadGatewayBrandingLogo({
          dataBase64: downloaded.buffer.toString("base64"),
          mimeType,
          actorId: resolvedActorId,
          channel: "telegram",
        });
        if (!uploadRes.ok) {
          await tgSendHtmlSafe({
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: `⚠️ Could not update company logo: ${escapeHtml(uploadRes.error || "Upload failed")}`,
          });
          return;
        }
        invalidateBrandingCache();
        const companyName =
          String(uploadRes.branding?.companyName || "").trim() ||
          (await getLiveBranding({ forceRefresh: true })).companyName;
        await tgSendHtmlSafe({
          chat_id: chatId,
          reply_to_message_id: msg.message_id,
          text:
            `✅ Company logo updated for <b>${escapeHtml(companyName)}</b>.\n` +
            `Your new logo is now live across Web, Telegram, and WhatsApp.`,
        });
      } catch (err) {
        await tgSendHtmlSafe({
          chat_id: chatId,
          reply_to_message_id: msg.message_id,
          text: `⚠️ Could not update company logo: <code>${escapeHtml(scrubErrorText(err?.message || err))}</code>`,
        });
      }
      return;
    }

    // Text /fleet ... or /brand ... command
    try {
      const result = await callGatewayAdminCommand({
        commandText: text,
        actorId: resolvedActorId,
        channel: "telegram",
        externalId: String(userId),
      });
      if (result.brandingChanged) {
        invalidateBrandingCache();
      }
      const chunks = renderTelegramHtmlChunks(result.text || "Command completed.", {
        maxLen: TG_MAX_CHARS - 120,
      });
      for (let i = 0; i < chunks.length; i++) {
        await tgSendHtmlSafe({
          chat_id: chatId,
          ...(i === 0 ? { reply_to_message_id: msg.message_id } : {}),
          text: chunks[i],
        });
      }
    } catch (err) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        text: `⚠️ Admin command failed: <code>${escapeHtml(scrubErrorText(err?.message || err))}</code>`,
      });
    }
    return;
  }

  // CRITICAL SECURITY CHECK: Block all sensitive owner-only slash commands for non-owner DM users
  // (even approved guest or shared DM users). Verified fleet admins may still use /admin,
  // and paired active fleet employees may use /web to obtain a personal 1-tap sign-in link.
  if (
    !isGroup &&
    !state.allowedUserIds.includes(userId) &&
    !imageAttachmentMeta &&
    !audioAttachmentMeta &&
    /^\/(?:web|admin|neo|browser|ui|vault|phone|revoke|lock|cd|dir|proposals|traces|allowuser|revokeuser|users|allowgroup|disallowgroup|trustmode)(?:\s|$)/i.test(
      text
    ) &&
    !(/^\/admin(?:\s|$)/i.test(text) && isTelegramFleetAdmin(userId, fleetActor)) &&
    !(/^\/(?:web|browser)(?:\s|$)/i.test(text) && Boolean(fleetActor && fleetActor.status === "active"))
  ) {
    await tgSendHtmlSafe({
      chat_id: chatId,
      reply_to_message_id: msg.message_id,
      text: `⛔ Owner-only command.`,
    });
    return;
  }

  // Owner DM user management commands (/allowuser, /revokeuser, /users)
  if (!imageAttachmentMeta && !audioAttachmentMeta && /^\/allowuser(?:\s|$)/i.test(text)) {
    if (!state.allowedUserIds.includes(userId)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Owner-only command.`,
      });
      return;
    }
    const parts = text.replace(/^\/allowuser\s*/i, "").trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0 || !/^\d+$/.test(parts[0])) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⚠️ Usage: <code>/allowuser &lt;userId&gt; [guest|shared]</code>`,
      });
      return;
    }
    const targetIdStr = parts[0];
    const rawTier = (parts[1] || "guest").toLowerCase();
    if (rawTier !== "guest" && rawTier !== "shared") {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⚠️ Invalid tier <code>${escapeHtml(rawTier)}</code>. Valid tiers: <code>guest</code>, <code>shared</code>.`,
      });
      return;
    }
    if (state.allowedUserIds.some((id) => String(id) === targetIdStr)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `ℹ️ User <code>${escapeHtml(targetIdStr)}</code> is already a workspace owner.`,
      });
      return;
    }
    const pending = dmAccessRequests.get(targetIdStr) || null;
    setDmUserAccess(targetIdStr, rawTier, {
      ...(pending ? { name: pending.name, username: pending.username } : {}),
      approvedBy: userId,
    });
    dmAccessRequests.delete(targetIdStr);
    const tierLabel = rawTier === "guest" ? "🌐 guest" : "👥 shared";
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      reply_to_message_id: msg.message_id,
      text:
        `✅ Approved DM user <code>${escapeHtml(targetIdStr)}</code> as ${tierLabel}.\n` +
        `<i>Revoke anytime with <code>/revokeuser ${escapeHtml(targetIdStr)}</code>.</i>`,
    });
    const botHandle = botIdentity.username || "omos_one_bot";
    const targetChatId = pending?.chatId || Number(targetIdStr);
    await tgSendHtmlSafe({
      chat_id: targetChatId,
      text: `✅ You've been approved for @${escapeHtml(botHandle)} (${tierLabel}). Go ahead and send your message!`,
    }).catch(() => {});
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && /^\/revokeuser(?:\s|$)/i.test(text)) {
    if (!state.allowedUserIds.includes(userId)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Owner-only command.`,
      });
      return;
    }
    const targetIdStr = text.replace(/^\/revokeuser\s*/i, "").trim().split(/\s+/)[0] || "";
    if (!targetIdStr) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⚠️ Usage: <code>/revokeuser &lt;userId&gt;</code>`,
      });
      return;
    }
    if (state.allowedUserIds.some((id) => String(id) === targetIdStr)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Cannot revoke a workspace owner (<code>${escapeHtml(targetIdStr)}</code>).`,
      });
      return;
    }
    const removed = revokeDmUserAccess(targetIdStr);
    dmAccessRequests.delete(targetIdStr);
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      reply_to_message_id: msg.message_id,
      text: removed
        ? `🚫 Revoked DM access for <code>${escapeHtml(targetIdStr)}</code>.`
        : `ℹ️ User <code>${escapeHtml(targetIdStr)}</code> is not in the approved DM users list.`,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && /^\/users(?:\s|$)/i.test(text)) {
    if (!state.allowedUserIds.includes(userId)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Owner-only command.`,
      });
      return;
    }
    const ownerLines = state.allowedUserIds.map(
      (id) => `• <code>${escapeHtml(id)}</code> - 🔒 owner (private)`
    );
    const dmEntries = Object.entries(state.dmUsers || {}).filter(
      ([, info]) => info && (info.tier === "guest" || info.tier === "shared")
    );
    const dmLines =
      dmEntries.length > 0
        ? dmEntries.map(([uid, info]) => {
            const tierBadge = info.tier === "shared" ? "👥 shared" : "🌐 guest";
            const nameParts = [];
            if (info.name) nameParts.push(escapeHtml(info.name));
            if (info.username) nameParts.push(`@${escapeHtml(info.username)}`);
            const who = nameParts.length > 0 ? ` (${nameParts.join(" · ")})` : "";
            return `• <code>${escapeHtml(uid)}</code>${who} - ${tierBadge}`;
          })
        : [`<i>None yet. Approve via 1-tap request or <code>/allowuser &lt;userId&gt; [guest|shared]</code>.</i>`];
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      reply_to_message_id: msg.message_id,
      text:
        `👑 <b>Workspace Owners</b>\n` +
        `${ownerLines.join("\n")}\n\n` +
        `👥 <b>Approved DM Users</b>\n` +
        `${dmLines.join("\n")}\n\n` +
        `<i>Revoke any DM user with <code>/revokeuser &lt;userId&gt;</code>.</i>`,
    });
    return;
  }

  // Admin group authorization & trust mode commands (/allowgroup, /disallowgroup, /trustmode)
  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/allowgroup" || text.startsWith("/allowgroup "))) {
    if (!isGroup) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `ℹ️ <code>/allowgroup</code> can only be used inside a group chat.`,
      });
      return;
    }
    if (!isAllowedUser) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Only authorized admins can run /allowgroup.`,
      });
      return;
    }
    const rawArg = text.replace(/^\/allowgroup\s*/i, "").trim().toLowerCase();
    const targetMode = rawArg === "" || rawArg === "shared"
      ? "shared"
      : rawArg === "guest"
        ? "guest"
        : null;
    if (!targetMode) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⚠️ Usage: <code>/allowgroup [shared|guest]</code>`,
      });
      return;
    }
    const groupKey = String(chatId);
    setGroupTrustMode(chatId, targetMode);
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      reply_to_message_id: msg.message_id,
      text:
        targetMode === "guest"
          ? `✅ Authorized this group (<code>${escapeHtml(groupKey)}</code>) in 🌐 <b>guest</b> mode (non-owners run in isolated untrusted mode).`
          : `✅ Authorized this group (<code>${escapeHtml(groupKey)}</code>) in 👥 <b>shared</b> mode for multi-user collaboration.`,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/disallowgroup" || text.startsWith("/disallowgroup "))) {
    if (!isGroup) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `ℹ️ <code>/disallowgroup</code> can only be used inside a group chat.`,
      });
      return;
    }
    if (!isAllowedUser) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Only authorized admins can run /disallowgroup.`,
      });
      return;
    }
    const groupKey = String(chatId);
    if (Array.isArray(state.allowedGroupIds)) {
      state.allowedGroupIds = state.allowedGroupIds.filter((g) => String(g) !== groupKey);
    }
    if (!state.groupTrustMode || typeof state.groupTrustMode !== "object") {
      state.groupTrustMode = {};
    }
    state.groupTrustMode[groupKey] = "owner_only";
    saveState(state);
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      reply_to_message_id: msg.message_id,
      text: `🚫 Removed group authorization (<code>${escapeHtml(groupKey)}</code>) and reset trust mode to <code>owner_only</code>.`,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/trustmode" || text.startsWith("/trustmode "))) {
    if (!isGroup) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `ℹ️ <code>/trustmode</code> can only be used inside a group chat.`,
      });
      return;
    }
    if (!isAllowedUser) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Only authorized admins can run /trustmode.`,
      });
      return;
    }
    const arg = text.replace(/^\/trustmode\s*/i, "").trim().toLowerCase();
    if (!arg) {
      const curMode = getGroupTrustMode(chatId);
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text:
          `🛡️ <b>Group Trust Mode:</b> <code>${escapeHtml(curMode)}</code>\n\n` +
          `• <code>owner_only</code> - 🔒 Only workspace owners can invoke the assistant in this group.\n` +
          `• <code>shared</code> - 👥 All group members collaborate in the shared tier; privileged escalations require owner approval.\n` +
          `• <code>guest</code> - 🌐 Non-owners run in isolated untrusted guest mode with zero access to private/shared context.\n\n` +
          `<i>Switch anytime with </i><code>/trustmode owner_only|shared|guest</code>.`,
      });
      return;
    }
    if (!GROUP_TRUST_MODES.includes(arg)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⚠️ Unknown trust mode <code>${escapeHtml(arg)}</code>. Valid modes: <code>owner_only</code>, <code>shared</code>, <code>guest</code>.`,
      });
      return;
    }
    const updatedMode = setGroupTrustMode(chatId, arg);
    const modeLabel =
      updatedMode === "guest"
        ? "🌐 <b>guest</b> (non-owners isolated in untrusted tier)"
        : updatedMode === "shared"
          ? "👥 <b>shared</b> (multi-user collaboration, owner-gated approvals)"
          : "🔒 <b>owner_only</b> (only workspace owners may invoke)";
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      reply_to_message_id: msg.message_id,
      text: `🛡️ Group trust mode updated to ${modeLabel}.`,
    });
    return;
  }

  let voiceStatusMsg = null;
  let transcriptQuoteHtml = "";
  if (audioAttachmentMeta) {
    tgCall("sendChatAction", {
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      action: "typing",
    }).catch(() => {});

    const replyMetaForBadge =
      msg.reply_to_message && getMessageTurn(chatId, msg.reply_to_message.message_id);
    const transcribingBadge = formatBranchBadgeHtml(replyMetaForBadge?.branch);
    const transcribingHtml = transcribingBadge
      ? `${transcribingBadge}\n🎙️ <i>Transcribing voice note...</i>`
      : `🎙️ <i>Transcribing voice note...</i>`;

    voiceStatusMsg = await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      reply_to_message_id: msg.message_id,
      text: transcribingHtml,
    }).catch(() => null);

    let transcript = "";
    try {
      const downloaded = await tgDownloadFile(audioAttachmentMeta.fileId);
      transcript = await transcribeAudioBuffer({
        buffer: downloaded.buffer,
        mime: audioAttachmentMeta.mime,
        filename: audioAttachmentMeta.name,
        filePath: downloaded.filePath,
        contentType: downloaded.contentType,
      });
    } catch (err) {
      const errHtml =
        `⚠️ Could not transcribe voice note: <code>${escapeHtml(scrubErrorText(err?.message || err))}</code>\n` +
        `<i>Please try again or send your message as text.</i>`;
      if (voiceStatusMsg) {
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: voiceStatusMsg.message_id,
          text: errHtml,
        }).catch(() => {});
      } else {
        await tgSendHtmlSafe({
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          reply_to_message_id: msg.message_id,
          text: errHtml,
        }).catch(() => {});
      }
      return;
    }

    if (!transcript) {
      const emptyHtml =
        `🎙️ <i>Couldn't make out any speech in that voice note. Please try speaking closer to the mic or send a text message.</i>`;
      if (voiceStatusMsg) {
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: voiceStatusMsg.message_id,
          text: emptyHtml,
        }).catch(() => {});
      } else {
        await tgSendHtmlSafe({
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          reply_to_message_id: msg.message_id,
          text: emptyHtml,
        }).catch(() => {});
      }
      return;
    }

    transcriptQuoteHtml = formatTranscriptQuoteHtml(transcript);
    text = combineCaptionAndTranscript(captionText, transcript);
  }

  // Check if replying to a pending interactive form/question
  if (!imageAttachmentMeta && msg.reply_to_message) {
    const formCtx = pendingFormsByMsg.get(`${chatId}:${msg.reply_to_message.message_id}`);
    if (formCtx) {
      if (formCtx.ownerOnlyApproval && !state.allowedUserIds.includes(userId)) {
        await tgSendHtmlSafe({
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          reply_to_message_id: msg.message_id,
          text: `⛔ Only the workspace owner can approve this action.`,
        });
        return;
      }
      let answerVal = text;
      const cleanToken = text.trim().replace(/[.!?]+$/, "").trim();
      if (formCtx.field.type === "number" || formCtx.field.type === "integer") {
        const n = Number(cleanToken);
        if (!Number.isNaN(n)) answerVal = n;
      } else if (formCtx.field.type === "boolean") {
        answerVal = /^(y|yes|yeah|yep|true|1)$/i.test(cleanToken);
      } else if (formCtx.field.type === "multiselect") {
        answerVal = text.split(",").map((s) => s.trim()).filter(Boolean);
      }
      await ocFetch(
        `/api/session/${encodeURIComponent(formCtx.sessionID)}/form/${encodeURIComponent(formCtx.formID)}/reply`,
        { method: "POST", body: JSON.stringify({ answer: { [formCtx.field.key]: answerVal } }) }
      );
      pendingFormsByMsg.delete(`${chatId}:${msg.reply_to_message.message_id}`);
      const submittedHtml = transcriptQuoteHtml
        ? `${transcriptQuoteHtml}\n✅ Submitted answer.`
        : `✅ Submitted answer.`;
      if (voiceStatusMsg) {
        await tgEditHtmlSafe({
          chat_id: chatId,
          message_id: voiceStatusMsg.message_id,
          text: submittedHtml,
        }).catch(() => {});
      } else {
        await tgSendHtmlSafe({
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          reply_to_message_id: msg.message_id,
          text: submittedHtml,
        });
      }
      return;
    }
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && text === "/start") {
    const branding = await getLiveBranding();
    const startPayload = buildStartMessagePayload(branding, { isGroup });
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: startPayload.text,
      reply_markup: startPayload.reply_markup,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && text === "/help") {
    const branding = await getLiveBranding();
    const isOwner = state.allowedUserIds.includes(userId);
    const isAdmin = isTelegramFleetAdmin(userId, fleetActor);
    const helpPayload = buildHelpMessagePayload({
      branding,
      isOwner,
      isAdmin,
      isGroup,
    });
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: helpPayload.text,
      reply_markup: helpPayload.reply_markup,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/vault" || text.startsWith("/vault "))) {
    if (!state.allowedUserIds.includes(userId)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Only the workspace owner can access <code>/vault</code>.`,
      });
      return;
    }
    const rest = text.replace(/^\/vault\s*/i, "").trim();
    try {
      if (/^add(?:\s|$)/i.test(rest)) {
        const site = rest.replace(/^add\s*/i, "").trim();
        await mintAndSendVaultCard(chatId, threadId, site);
      } else {
        await sendVaultMenu(chatId, threadId);
      }
    } catch (err) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⚠️ Vault Broker unavailable: <code>${escapeHtml(scrubErrorText(err?.message || err))}</code>`,
      });
    }
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/phone" || text.startsWith("/phone "))) {
    if (!state.allowedUserIds.includes(userId)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Only the workspace owner can access <code>/phone</code>.`,
      });
      return;
    }
    const rest = text.replace(/^\/phone\s*/i, "").trim();
    try {
      if (/^install(?:\s|$)/i.test(rest)) {
        const argsStr = rest.replace(/^install\s*/i, "").trim();
        if (!argsStr) {
          await tgSendHtmlSafe({
            chat_id: chatId,
            ...(threadId ? { message_thread_id: threadId } : {}),
            reply_to_message_id: msg.message_id,
            text: `Usage: <code>/phone install &lt;https-url&gt; [name]</code>`,
          });
          return;
        }
        const parts = argsStr.split(/\s+/);
        const url = parts[0];
        const label = parts.slice(1).join(" ").trim();
        const requestedBy = extractTelegramSender(msg) || `owner:${userId}`;
        await createAndSendPhoneInstallConfirmation(chatId, threadId, {
          url,
          label,
          requestedBy,
        });
      } else if (/^apps(?:\s|$)/i.test(rest)) {
        await sendPhoneAppsList(chatId, threadId);
      } else {
        await sendPhoneViewer(chatId, threadId);
      }
    } catch (err) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⚠️ Android Phone Bridge error: <code>${escapeHtml(scrubErrorText(err?.message || err))}</code>`,
      });
    }
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/web" || text.startsWith("/web "))) {
    await sendWebSignInCard({
      chatId,
      threadId,
      userId,
      replyToMessageId: msg.message_id,
      isGroup,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && /^\/admin(?:\s|$)/i.test(text)) {
    const isOwner = state.allowedUserIds.includes(userId);
    const verifiedAdminActor =
      !isOwner && !isGroup
        ? await resolveFleetActorForTelegramUser(userId, { forceRefresh: true })
        : fleetActor;
    const canAccessAdmin = isOwner || (!isGroup && isTelegramFleetAdmin(userId, verifiedAdminActor));
    if (!canAccessAdmin) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Only the workspace owner can access <code>/admin</code>.`,
      });
      return;
    }
    const signedUrl = getAdminSignedUrl(userId);
    if (!signedUrl) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `⚠️ <code>ADMIN_HOST</code> / <code>PUBLIC_HOST</code> is not configured.`,
      });
      return;
    }
    const branding = await getLiveBranding();
    const companyTitle =
      branding.companyName && branding.companyName !== "OmniSeed"
        ? `${escapeHtml(branding.companyName)} Fleet Admin Console`
        : "Fleet Admin Console";
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text:
        `🛡️ <b>${companyTitle}</b> - 8-hour isolated admin session\n` +
        `Single-use 5-minute login link (use /revoke anytime to sign out).\n` +
        `You can also manage the fleet right here with /fleet help or /brand.`,
      reply_markup: {
        inline_keyboard: [
          [{ text: `🛡️ Open ${branding.companyName !== "OmniSeed" ? branding.companyName + " " : ""}Fleet Admin Console`, url: signedUrl }],
        ],
      },
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/branches" || text.startsWith("/branches "))) {
    await sendBranchesMenu(chatId, threadId, chatType, isForum, {
      ...(fleetActor
        ? { repoIdOverride: `actor:${fleetActor.actorId}`, actorId: fleetActor.actorId }
        : {}),
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/proposals" || text.startsWith("/proposals "))) {
    await sendProposalsMenu(chatId, threadId, chatType, isForum);
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && /^\/checkin(?:\s|$)/i.test(text)) {
    const rawArgs = text.replace(/^\/checkin\s*/i, "").trim();
    const parsed = parseCheckinCommandArgs(rawArgs);
    if (!parsed.ok) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text:
          `🔔 <b>Schedule a Check-In</b>\n\n` +
          `${escapeHtml(parsed.error)}\n\n` +
          `<b>Examples:</b>\n` +
          `• <code>/checkin 2h Check recruiter replies</code>\n` +
          `• <code>/checkin 16:00 Status on Acme demo</code>\n` +
          `• <code>/checkin weekdays 09:00 Morning brief</code>\n` +
          `• <code>/checkin 0 9 * * 1-5 Weekly ops pulse</code>`,
      });
      return;
    }
    const actorId = resolveTelegramCheckinActorId(userId, fleetActor);
    try {
      const res = await gwFetch("/api/checkins", {
        method: "POST",
        body: JSON.stringify({
          ...parsed.payload,
          actorId,
          channel: "telegram",
          channelTarget: String(chatId),
        }),
      });
      const created = res?.checkin;
      const whenStr = created?.nextRunAt
        ? formatCheckinWhen(created.nextRunAt)
        : parsed.summaryLabel;
      const cadenceNote =
        created?.cadence && created.cadence !== "once"
          ? ` (${escapeHtml(created.cron || created.cadence)})`
          : "";
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text:
          `✅ <b>Check-In Scheduled</b>\n` +
          `• <b>What:</b> ${escapeHtml(created?.title || parsed.payload.title)}\n` +
          `• <b>When:</b> <code>${escapeHtml(whenStr)}</code>${cadenceNote}\n` +
          `• <b>Scope:</b> Local (private) · visible on your Calendar`,
      });
    } catch (err) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⚠️ Could not schedule check-in: <code>${escapeHtml(scrubErrorText(err?.message || err))}</code>`,
      });
    }
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && /^\/followups(?:\s|$)/i.test(text)) {
    await sendFollowupsList(chatId, threadId, userId, fleetActor);
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && /^\/quiet(?:\s|$)/i.test(text)) {
    const arg = text.replace(/^\/quiet\s*/i, "").trim().toLowerCase();
    const actorId = resolveTelegramCheckinActorId(userId, fleetActor);
    try {
      if (!arg) {
        const res = await gwFetch(
          `/api/checkins/preferences?actorId=${encodeURIComponent(actorId)}`
        );
        const pq = res?.preferences?.personalQuietHours;
        const statusText = pq?.enabled
          ? `<code>${escapeHtml(pq.start)}-${escapeHtml(pq.end)}</code> (ON)`
          : `<code>off</code>`;
        await tgSendHtmlSafe({
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          reply_to_message_id: msg.message_id,
          text:
            `🌙 <b>Personal Quiet Hours:</b> ${statusText}\n\n` +
            `<i>Routine check-ins wait until quiet hours end; urgent blockers (2FA, CAPTCHA, approvals) still break through.</i>\n\n` +
            `<b>Usage:</b> <code>/quiet 22:00-07:30</code> or <code>/quiet off</code>`,
        });
        return;
      }
      let patch;
      if (arg === "off" || arg === "disable" || arg === "none") {
        patch = { actorId, personalQuietHours: { enabled: false } };
      } else if (arg === "on" || arg === "default") {
        patch = { actorId, personalQuietHours: { enabled: true } };
      } else {
        const m = /^([01]\d|2[0-3]):([0-5]\d)\s*[-–]\s*([01]\d|2[0-3]):([0-5]\d)$/.exec(arg);
        if (!m) {
          await tgSendHtmlSafe({
            chat_id: chatId,
            ...(threadId ? { message_thread_id: threadId } : {}),
            reply_to_message_id: msg.message_id,
            text: `⚠️ Usage: <code>/quiet HH:MM-HH:MM</code> (e.g. <code>/quiet 22:00-07:30</code>) or <code>/quiet off</code>`,
          });
          return;
        }
        patch = {
          actorId,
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
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: pq?.enabled
          ? `🌙 Quiet hours updated to <code>${escapeHtml(pq.start)}-${escapeHtml(pq.end)}</code>.\n<i>Routine check-ins will hold until morning; urgent blockers still break through.</i>`
          : `🌙 Personal quiet hours turned <b>off</b>.`,
      });
    } catch (err) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⚠️ Could not update quiet hours: <code>${escapeHtml(scrubErrorText(err?.message || err))}</code>`,
      });
    }
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && text.startsWith("/sessions")) {
    await sendSessionsMenu(chatId, threadId);
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/model" || text.startsWith("/model "))) {
    const active = await ensureActiveSession(chatId, threadId);
    await sendModelsMenu(chatId, threadId, active.id);
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/agent" || text.startsWith("/agent "))) {
    const active = await ensureActiveSession(chatId, threadId);
    await sendAgentsMenu(chatId, threadId, active.id);
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/thinking" || text.startsWith("/thinking "))) {
    const arg = text.replace(/^\/thinking\s*/i, "").trim().toLowerCase();
    const cur = getChatPrefs(chatId);
    const next = arg === "on" ? true : arg === "off" ? false : !cur.thinking;
    setChatPrefs(chatId, { thinking: next });
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: `💭 Thinking display: <b>${next ? "on" : "off"}</b>`,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && /^\/traces(?:\s|$)/i.test(text)) {
    if (!state.allowedUserIds.includes(userId)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Only the workspace owner can configure <code>/traces</code>.`,
      });
      return;
    }
    const arg = text.replace(/^\/traces\s*/i, "").trim().toLowerCase();
    if (!arg) {
      const enabled = isToolTracesEnabled(chatId);
      const statusLabel = enabled
        ? "ON (detailed tool traces)"
        : "OFF (clean mode)";
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        ...(isGroup ? { reply_to_message_id: msg.message_id } : {}),
        text:
          `🔍 <b>Tool Traces:</b> <code>${escapeHtml(statusLabel)}</code>\n\n` +
          `<i>Usage:</i> <code>/traces on</code> or <code>/traces off</code>`,
      });
      return;
    }
    if (arg !== "on" && arg !== "off") {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        ...(isGroup ? { reply_to_message_id: msg.message_id } : {}),
        text: `⚠️ Usage: <code>/traces [on|off]</code>`,
      });
      return;
    }
    const enabled = setToolTracesEnabled(chatId, arg === "on");
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(isGroup ? { reply_to_message_id: msg.message_id } : {}),
      text: enabled
        ? `🔍 Tool traces: <b>ON (detailed tool traces)</b>\n<i>Live tool steps and expandable trace details will be shown in this chat.</i>`
        : `✨ Tool traces: <b>OFF (clean mode)</b>\n<i>Live progress stays visible while raw tool details stay hidden in this chat.</i>`,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && (text === "/mode" || text.startsWith("/mode "))) {
    const arg = text.replace(/^\/mode\s*/i, "").trim().toLowerCase();
    const cur = getChatPrefs(chatId);
    const order = ["cli", "clean", "verbose"];
    const next = order.includes(arg)
      ? arg
      : order[(order.indexOf(cur.mode) + 1) % order.length];
    setChatPrefs(chatId, { mode: next });
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text:
        `🎨 Output mode: <b>${escapeHtml(next)}</b>\n` +
        `<i>cli = formatted reply + collapsed tool trace\nclean = formatted reply only\nverbose = reply + tools + session footer</i>`,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && text === "/compact") {
    const active = await ensureActiveSession(chatId, threadId);
    await ocFetch(`/api/session/${encodeURIComponent(active.id)}/compact`, { method: "POST" });
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: `🗜 Compacted session <code>${escapeHtml(active.id.slice(0, 14))}</code>.`,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && text === "/diff") {
    const active = await ensureActiveSession(chatId, threadId);
    const res = await ocFetch(`/api/session/${encodeURIComponent(active.id)}/diff`);
    const diffs = res?.data || [];
    if (diffs.length === 0) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `📝 No diffs recorded in this session.`,
      });
      return;
    }
    const md = diffs
      .map((d) => {
        const file = d.file || d.path || "file";
        const patch = d.diff || d.patch || "";
        return patch ? `**${file}**\n\`\`\`diff\n${patch}\n\`\`\`` : `- \`${file}\``;
      })
      .join("\n\n");
    for (const ch of renderTelegramHtmlChunks(md, { maxLen: TG_MAX_CHARS - 120 })) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: ch,
      });
    }
    return;
  }

  let files = [];
  if (imageAttachmentMeta) {
    const downloaded = await tgDownloadFile(imageAttachmentMeta.fileId);
    const mime = inferImageMime(
      downloaded.filePath,
      imageAttachmentMeta.mime,
      downloaded.contentType
    );
    files = [
      buildPromptFileAttachment({
        buffer: downloaded.buffer,
        mime,
        name: imageAttachmentMeta.name,
      }),
    ];
  }

  if (text === "/New" || text === "/new" || text.startsWith("/new ")) {
    const dir = state.directoryByChat[String(chatId)] || DEFAULT_DIR;
    const initialPrompt = text.replace(/^\/new\s*/i, "").trim();
    const created = await createSession(dir);
    state.activeSessionByScope[scopeKey(chatId, threadId)] = created.id;
    saveState(state);
    scopeBySession.set(created.id, { chatId, threadId });

    if (initialPrompt || files.length > 0) {
      rememberMessageSession(chatId, msg.message_id, created.id);
      await runPromptAndStream(
        chatId,
        threadId,
        msg.message_id,
        created.id,
        initialPrompt || "Please look at this image.",
        userId,
        files,
        {
          ...(fleetActor
            ? { repoId: `actor:${fleetActor.actorId}`, actorId: fleetActor.actorId }
            : {}),
          sender,
          chatType,
          trustTier: turnTrust.trustTier,
          ...(turnTrust.untrustedMode ? { untrustedMode: turnTrust.untrustedMode } : {}),
          isForum,
          isDedicatedBranchTopic: Boolean(dedicatedTopic),
          existingStatusMsg: voiceStatusMsg,
          transcriptQuoteHtml,
        }
      );
    } else if (voiceStatusMsg) {
      await tgEditHtmlSafe({
        chat_id: chatId,
        message_id: voiceStatusMsg.message_id,
        text: `${transcriptQuoteHtml ? `${transcriptQuoteHtml}\n` : ""}➕ Created new session <code>${escapeHtml(created.id)}</code>`,
      }).catch(() => {});
      rememberMessageSession(chatId, voiceStatusMsg.message_id, created.id);
    } else {
      const sent = await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `➕ Created new session <code>${escapeHtml(created.id)}</code>`,
      });
      rememberMessageSession(chatId, sent.message_id, created.id);
    }
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && text.startsWith("/stop")) {
    const arg = text.replace(/^\/stop\s*/i, "").trim();
    const replyMeta =
      msg.reply_to_message && getMessageTurn(chatId, msg.reply_to_message.message_id);
    if (replyMeta?.turnId) {
      await gwFetch("/api/host/cancel", {
        method: "POST",
        body: JSON.stringify({ turn: replyMeta.turnId }),
      }).catch(() => {});
      const label =
        replyMeta.branch && replyMeta.branch !== "main"
          ? replyMeta.branch
          : replyMeta.turnId.slice(0, 12);
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `🛑 Interrupted <code>${escapeHtml(label)}</code>.`,
      });
      return;
    }
    if (arg) {
      const repoThreadId = isForum && threadId === 1 ? undefined : threadId;
      const repoId = fleetActor
        ? `actor:${fleetActor.actorId}`
        : dedicatedTopic
          ? dedicatedTopic.repoId
          : repoIdForScope(chatId, repoThreadId, chatType);
      const snap = await gwFetch(
        `/api/host/branches?repo=${encodeURIComponent(repoId)}`
      ).catch(() => null);
      const targetName = arg.startsWith("stream/") || arg === "main" ? arg : `stream/${arg}`;
      const matchBranch = (snap?.branches || []).find((b) => b.name === targetName);
      if (matchBranch?.lastTurnId) {
        await gwFetch("/api/host/cancel", {
          method: "POST",
          body: JSON.stringify({
            session: matchBranch.sessionId || undefined,
            turn: matchBranch.lastTurnId,
          }),
        }).catch(() => {});
        await tgSendHtmlSafe({
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          text: `🛑 Interrupted <code>${escapeHtml(matchBranch.name)}</code>.`,
        });
        return;
      }
    }
    // Cancel active run(s) in this chat/topic scope if any, otherwise fall back to active session
    let stoppedCount = 0;
    for (const [sid, run] of activeRunsBySession.entries()) {
      const sc = scopeBySession.get(sid);
      if (sc && sc.chatId === chatId && (sc.threadId || 0) === (threadId || 0)) {
        const turn = run.turnId || activeTurnBySession.get(sid);
        if (turn) {
          await gwFetch("/api/host/cancel", {
            method: "POST",
            body: JSON.stringify({ turn }),
          }).catch(() => {});
          stoppedCount++;
        }
      }
    }
    if (stoppedCount > 0) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `🛑 Interrupted ${stoppedCount} running turn${stoppedCount === 1 ? "" : "s"}.`,
      });
      return;
    }
    const active = await ensureActiveSession(chatId, threadId);
    await ocFetch(`/api/session/${encodeURIComponent(active.id)}/interrupt`, {
      method: "POST",
    });
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: `🛑 Interrupted session <code>${escapeHtml(active.id.slice(0, 14))}</code>.`,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && text.startsWith("/status")) {
    const active = await ensureActiveSession(chatId, threadId);
    const prefs = getChatPrefs(chatId);
    const isBusy =
      active.time?.busy && (!active.time?.idle || active.time.busy > active.time.idle);
    const tok = active.tokens || {};
    const costStr = typeof active.cost === "number" ? `$${active.cost.toFixed(4)}` : "n/a";
    const groupTrustLine = isGroup
      ? (() => {
          const gm = getGroupTrustMode(chatId);
          const badge =
            gm === "guest" ? "🌐 guest" : gm === "shared" ? "👥 shared" : "🔒 owner_only";
          return `• <b>Trust Mode:</b> ${badge}\n`;
        })()
      : (() => {
          if (fleetActor) {
            return `• <b>Workspace:</b> ${escapeHtml(fleetActor.name)} (<code>${escapeHtml(fleetActor.actorId)}</code>)\n`;
          }
          const dmAccess = !state.allowedUserIds.includes(userId)
            ? getDmUserAccess(userId)
            : null;
          if (!dmAccess) return "";
          const badge = dmAccess.tier === "guest" ? "🌐 guest" : "👥 shared";
          return `• <b>Trust Mode:</b> ${badge}\n`;
        })();
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text:
        `📊 <b>Session Status</b>\n` +
        `• <b>Title:</b> ${escapeHtml(active.title || "Untitled")}\n` +
        `• <b>ID:</b> <code>${escapeHtml(active.id)}</code>\n` +
        `• <b>State:</b> ${isBusy ? "⏳ Running" : "🟢 Idle"}\n` +
        groupTrustLine +
        `• <b>Directory:</b> <code>${escapeHtml(active.location?.directory || DEFAULT_DIR)}</code>\n` +
        `• <b>Model:</b> <code>${escapeHtml(active.model?.providerID || "default")}/${escapeHtml(active.model?.id || "")}</code>\n` +
        `• <b>Tokens:</b> in ${tok.input || 0} · out ${tok.output || 0} · cache ${tok.cache?.read || 0}\n` +
        `• <b>Cost:</b> <code>${escapeHtml(costStr)}</code>\n` +
        `• <b>Prefs:</b> mode=<code>${escapeHtml(prefs.mode)}</code>, thinking=<code>${prefs.thinking ? "on" : "off"}</code>, traces=<code>${isToolTracesEnabled(chatId) ? "on" : "off"}</code>`,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && /^\/ui(?:\s|$)/i.test(text)) {
    if (!state.allowedUserIds.includes(userId)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Owner-only command.`,
      });
      return;
    }
    const branding = await getLiveBranding();
    const neoUrl = getNeoPublicUrl();
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: `🌐 <b>${escapeHtml(branding.companyName)} Workspace</b>` + (neoUrl ? ` &amp; Browser` : ``),
      reply_markup: buildUiKeyboard(chatId, userId, branding),
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && /^\/(?:lock|revoke)(?:\s|$)/i.test(text)) {
    if (!state.allowedUserIds.includes(userId)) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Owner-only command.`,
      });
      return;
    }
    revokeAllNeoSessions();
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: `🔒 Locked your private browser and revoked all active workspace &amp; admin sessions. Send /web, /admin, or /browser when you need a new link.`,
    });
    return;
  }

  if (!imageAttachmentMeta && !audioAttachmentMeta && /^\/(?:neo|browser)(?:\s|$)/i.test(text)) {
    const isOwner = state.allowedUserIds.includes(userId);
    const activeEmployee =
      !isGroup && fleetActor && fleetActor.status === "active" ? fleetActor : null;
    if (!isOwner && !activeEmployee) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_to_message_id: msg.message_id,
        text: `⛔ Send <code>/browser</code> in a direct message with your paired workspace account.`,
      });
      return;
    }
    const branding = await getLiveBranding();
    const companyTitle = branding.companyName || "Workspace";
    if (!isGroup && (activeEmployee || getPublicBrowserUrl())) {
      const browserUrl = getPublicBrowserUrl();
      if (browserUrl && (activeEmployee || !getNeoPublicUrl())) {
        await tgSendHtmlSafe({
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          text:
            `🌐 <b>${escapeHtml(companyTitle)} Private Browser</b>\n` +
            `Open your dedicated private browser:`,
          reply_markup: {
            inline_keyboard: [[buildInlineWebButton("🌐 Open Browser", browserUrl, { isGroup: false })]],
          },
        });
        return;
      }
    }
    const neoKb = buildNeoKeyboard(chatId, userId);
    if (!neoKb) {
      await tgSendHtmlSafe({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: `⚠️ Private browser link is not configured yet.`,
      });
      return;
    }
    await tgSendHtmlSafe({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text:
        `🌐 <b>${escapeHtml(companyTitle)} Private Browser</b>\n` +
        `Single-use 5-minute link (use /lock anytime to revoke active sessions):`,
      reply_markup: neoKb,
    });
    return;
  }

  const repoThreadId = isForum && threadId === 1 ? undefined : threadId;
  const repoId = isGroup
    ? dedicatedTopic
      ? dedicatedTopic.repoId
      : repoIdForScope(chatId, repoThreadId, chatType)
    : fleetActor
      ? `actor:${fleetActor.actorId}`
      : dedicatedTopic
        ? dedicatedTopic.repoId
        : repoIdForScope(chatId, repoThreadId, chatType);
  const explicitBranch = dedicatedTopic
    ? dedicatedTopic.branch
    : replyTurnMeta?.branch || null;
  const turnRunId = `turn-${newSessionId()}`;
  const promptText = text || "Please look at this image.";
  await runPromptAndStream(
    chatId,
    threadId,
    msg.message_id,
    turnRunId,
    promptText,
    userId,
    files,
    {
      repoId,
      ...(!isGroup && fleetActor ? { actorId: fleetActor.actorId } : {}),
      replyToTurnId: replyTurnMeta?.turnId || null,
      branch: explicitBranch,
      sender,
      chatType,
      trustTier: turnTrust.trustTier,
      ...(turnTrust.untrustedMode ? { untrustedMode: turnTrust.untrustedMode } : {}),
      ...(isGroup && groupSpeaker ? { groupSpeaker } : {}),
      ...(isGroup && groupScope ? { groupScope } : {}),
      isForum,
      isDedicatedBranchTopic: Boolean(dedicatedTopic),
      ephemeralRun: true,
      existingStatusMsg: voiceStatusMsg,
      transcriptQuoteHtml,
    }
  );
}

const POLLING_BACKOFF_SCHEDULE_MS = [1000, 2000, 5000];
const POLLING_STARTUP_GRACE_MS = 30_000;
const TRANSIENT_POLLING_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

function computePollingBackoffMs(consecutiveFailures) {
  const idx = Math.max(
    0,
    Math.min(
      Number(consecutiveFailures || 1) - 1,
      POLLING_BACKOFF_SCHEDULE_MS.length - 1,
    ),
  );
  return POLLING_BACKOFF_SCHEDULE_MS[idx];
}

function isTransientPollingError(err) {
  if (!err) return false;
  const code = String(err.code || err.cause?.code || "").toUpperCase();
  if (code && TRANSIENT_POLLING_CODES.has(code)) return true;
  const msg = String(err.message || err).toLowerCase();
  const causeMsg = String(err.cause?.message || "").toLowerCase();
  const combined = `${msg} ${causeMsg}`;
  return (
    combined.includes("fetch failed") ||
    combined.includes("econnreset") ||
    combined.includes("etimedout") ||
    combined.includes("econnrefused") ||
    combined.includes("eai_again") ||
    combined.includes("enotfound") ||
    combined.includes("socket hang up") ||
    combined.includes("other side closed") ||
    combined.includes("network") ||
    combined.includes("timed out") ||
    combined.includes("timeout") ||
    combined.includes("aborted")
  );
}

async function startPolling() {
  startNeoAuthServer();

  if (!BOT_TOKEN) {
    console.log(
      "TELEGRAM_BOT_TOKEN not set; running in Web/Admin auth-server-only mode on :8090 until a Telegram bot token is configured.",
    );
    return;
  }

  startEventStream();
  startCheckinPoller();

  const startedAt = Date.now();
  let me = null;
  let startupFailures = 0;
  while (!me) {
    try {
      me = await tgCall("getMe");
    } catch (err) {
      startupFailures += 1;
      const delayMs = computePollingBackoffMs(startupFailures);
      if (isTransientPollingError(err) && startupFailures <= 3) {
        console.log(
          `[telegram-bot] waiting for Telegram API during startup (attempt ${startupFailures}, retry in ${delayMs}ms): ${err.message}`,
        );
      } else {
        console.error(
          `[telegram-bot] startup getMe error (attempt ${startupFailures}, retry in ${delayMs}ms):`,
          err.message,
        );
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  setBotIdentity(me);
  const startupBranding = await getLiveBranding().catch(() => null);
  await tgCall("setMyCommands", {
    commands: buildBotCommandsList(startupBranding),
  }).catch(() => {});
  const menuButtonPayload = buildChatMenuButtonPayload({
    env: process.env,
    branding: startupBranding,
  });
  if (menuButtonPayload) {
    await tgCall("setChatMenuButton", menuButtonPayload).catch((err) => {
      console.warn(
        `[telegram-bot] setChatMenuButton skipped: ${err?.message || err}`,
      );
    });
  }

  console.log(`Telegram bot @${me.username} started (gateway mode)...`);
  let offset = 0;
  let consecutivePollFailures = 0;
  while (true) {
    try {
      const updates = await tgCall("getUpdates", {
        offset,
        timeout: 25,
        allowed_updates: ["message", "callback_query"],
      });
      consecutivePollFailures = 0;
      for (const u of updates) {
        offset = u.update_id + 1;
        handleUpdate(u).catch((err) => {
          console.error("Update error:", err.message);
        });
      }
    } catch (err) {
      consecutivePollFailures += 1;
      const delayMs = computePollingBackoffMs(consecutivePollFailures);
      const transient = isTransientPollingError(err);
      const withinStartupGrace =
        Date.now() - startedAt < POLLING_STARTUP_GRACE_MS;
      if (transient && (withinStartupGrace || consecutivePollFailures <= 2)) {
        if (consecutivePollFailures === 2 || !withinStartupGrace) {
          console.log(
            `[telegram-bot] transient polling reconnect (#${consecutivePollFailures}, retry in ${delayMs}ms): ${err.message}`,
          );
        }
      } else {
        console.error(
          `Polling error (#${consecutivePollFailures}, retry in ${delayMs}ms):`,
          err.message,
        );
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

if (require.main === module) {
  startPolling();
} else {
  module.exports = {
    escapeHtml,
    formatInlineMarkdown,
    markdownToTelegramHtml,
    renderTelegramHtmlChunks,
    extractAssistantReply,
    extractChildToolSteps,
    mergeToolSteps,
    summarizeToolPart,
    formatToolStepPlain,
    formatToolStepHtml,
    buildToolTraceBlockquote,
    handleSseFrame,
    handleGatewayEvent,
    foldGatewayText,
    gatewayEnvelopeText,
    deliverTurnResult,
    fetchTurnMessages,
    transcript,
    ocFetch,
    startEventStream,
    getRealSessionId,
    rememberRealSessionId,
    activeRunsBySession,
    childToParentSession,
    scopeBySession,
    findScopeForSession,
    startBackgroundTurnStream,
    state,
    extractImageFromPart,
    extractTelegramImageMeta,
    extractTelegramAudioMeta,
    normalizeAudioInput,
    combineCaptionAndTranscript,
    formatTranscriptQuoteHtml,
    transcribeAudioBuffer,
    inferImageMime,
    buildPromptFileAttachment,
    buildPromptRequestBody,
    buildLivePreviewHtml,
    htmlToPlainText,
    mintNeoToken,
    mintNeoCookie,
    mintAdminToken,
    mintAdminCookie,
    mintActorCookie,
    verifyActorCookie,
    clearActorVerifyCacheForTests,
    evictActorCaches,
    getActorVerifyCacheTtlMs,
    ACTOR_VERIFY_CACHE_TTL_MS,
    actorVerifyCache,
    fleetActorCache,
    handleInternalActorRevoked,
    renderWebLoginPageHtml,
    renderInvitePageHtml,
    renderInviteErrorPageHtml,
    renderActorRevokedPageHtml,
    getDefaultBranding,
    getLiveBranding,
    invalidateBrandingCache,
    sanitizeBrandingLogoUrl,
    isTelegramFleetAdmin,
    callGatewayAdminCommand,
    uploadGatewayBrandingLogo,
    BRANDING_CACHE_TTL_MS,
    resolveTelegramChatIdForActor,
    getAdminSignedUrl,
    getAdminHost,
    isAdminHostRequest,
    NEO_COOKIE_TTL_SEC,
    NEO_COOKIE_TTL_MS,
    NEO_COOKIE_ROLL_THRESHOLD_MS,
    ADMIN_COOKIE_TTL_SEC,
    ADMIN_COOKIE_TTL_MS,
    ADMIN_COOKIE_ROLL_THRESHOLD_MS,
    ACTOR_COOKIE_TTL_SEC,
    ACTOR_COOKIE_TTL_MS,
    ACTOR_COOKIE_ROLL_THRESHOLD_MS,
    sanitizeNextPath,
    resetWebLoginStateForTests,
    webLoginRequests,
    verifyHmacToken,
    verifyBasicAuthHeader,
    handleNeoAuthRequest,
    handleInternalVaultEvent,
    getWebSignedUrl,
    revokeAllNeoSessions,
    buildNeoKeyboard,
    buildUiKeyboard,
    buildInlineWebButton,
    buildOpenBrowserKeyboard,
    preferRicherMarkdownText,
    didTurnUseBrowserTools,
    stripInternalXmlEnvelopes,
    sanitizeUserFacingReplyText,
    EMPTY_TURN_INTERRUPTED_NOTICE,
    LONG_STEP_PROGRESS_PHASES,
    LONG_STEP_ROTATE_AFTER_MS,
    LONG_STEP_ROTATE_INTERVAL_MS,
    describeHumanProgressStatus,
    buildBotCommandsList,
    buildStartMessagePayload,
    buildHelpMessagePayload,
    buildGroupSpeakerPayload,
    isBranchHeadersEnabled,
    shouldAttachNeoButton,
    isGroupChat,
    shouldHandleGroupMessage,
    stripBotMention,
    extractTelegramSender,
    repoIdForScope,
    setBotIdentity,
    getBotIdentity,
    rememberBranchTopic,
    getBranchTopicByThread,
    getBranchTopicThreadId,
    formatSquashMergeSummary,
    formatBranchBadgeHtml,
    formatTrustBadgeHtml,
    normalizeGroupTrustMode,
    getGroupTrustMode,
    setGroupTrustMode,
    resolveGroupTurnTrust,
    getDmUserAccess,
    setDmUserAccess,
    revokeDmUserAccess,
    dmAccessRequests,
    DM_ACCESS_COOLDOWN_MS,
    parsePairCommand,
    resolveFleetActorForTelegramUser,
    clearFleetActorCacheForTests,
    isToolTracesEnabled,
    setToolTracesEnabled,
    putCallbackPayload,
    rememberMessageTurn,
    getMessageTurn,
    sendBranchesMenu,
    sendProposalsMenu,
    resolveTelegramCheckinActorId,
    parseCheckinCommandArgs,
    sendFollowupsList,
    buildCheckinDeliveryMessage,
    pollCheckinDeliveriesOnce,
    startCheckinPoller,
    vaultFetch,
    phoneFetch,
    getPublicOrigin,
    buildVaultHandlesHtml,
    sendVaultMenu,
    mintAndSendVaultCard,
    sendPhoneViewer,
    pendingFormsByMsg,
    notifyGatewayInput,
    runPromptAndStream,
    handleUpdate,
    POLLING_BACKOFF_SCHEDULE_MS,
    computePollingBackoffMs,
    isTransientPollingError,
    resolveMenuButtonPublicUrl,
    buildChatMenuButtonPayload,
  };
}
