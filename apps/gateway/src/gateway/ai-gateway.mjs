import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { send } from "./http.mjs";

export const AI_GATEWAY_PROVIDERS = Object.freeze([
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "openai_compatible",
]);

const VALID_PROVIDER_SET = new Set(AI_GATEWAY_PROVIDERS);
const TOKEN_PREFIX = "omos_llm";
const TOKEN_SCOPE = "ai_gateway";
const BYOK_STORE_VERSION = "omos.ai-byok/v1";
const USAGE_LEDGER_VERSION = "omos.ai-usage/v1";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

export const DEFAULT_PRICING_MAP = Object.freeze({
  // Anthropic (USD per 1M tokens)
  "claude-opus-4": Object.freeze({ inputPerMillion: 15, outputPerMillion: 75 }),
  "claude-sonnet-4": Object.freeze({ inputPerMillion: 3, outputPerMillion: 15 }),
  "claude-3-7-sonnet": Object.freeze({ inputPerMillion: 3, outputPerMillion: 15 }),
  "claude-3-5-sonnet": Object.freeze({ inputPerMillion: 3, outputPerMillion: 15 }),
  "claude-3-5-haiku": Object.freeze({ inputPerMillion: 0.8, outputPerMillion: 4 }),
  "claude-3-opus": Object.freeze({ inputPerMillion: 15, outputPerMillion: 75 }),
  "claude-3-haiku": Object.freeze({ inputPerMillion: 0.25, outputPerMillion: 1.25 }),
  // OpenAI (USD per 1M tokens)
  "gpt-5": Object.freeze({ inputPerMillion: 1.25, outputPerMillion: 10 }),
  "gpt-5-mini": Object.freeze({ inputPerMillion: 0.25, outputPerMillion: 2 }),
  "gpt-4.1": Object.freeze({ inputPerMillion: 2, outputPerMillion: 8 }),
  "gpt-4.1-mini": Object.freeze({ inputPerMillion: 0.4, outputPerMillion: 1.6 }),
  "gpt-4.1-nano": Object.freeze({ inputPerMillion: 0.1, outputPerMillion: 0.4 }),
  "gpt-4o": Object.freeze({ inputPerMillion: 2.5, outputPerMillion: 10 }),
  "gpt-4o-mini": Object.freeze({ inputPerMillion: 0.15, outputPerMillion: 0.6 }),
  o3: Object.freeze({ inputPerMillion: 2, outputPerMillion: 8 }),
  "o3-mini": Object.freeze({ inputPerMillion: 1.1, outputPerMillion: 4.4 }),
  "o4-mini": Object.freeze({ inputPerMillion: 1.1, outputPerMillion: 4.4 }),
  // Google Gemini (USD per 1M tokens)
  "gemini-2.5-pro": Object.freeze({ inputPerMillion: 1.25, outputPerMillion: 10 }),
  "gemini-2.5-flash": Object.freeze({ inputPerMillion: 0.15, outputPerMillion: 0.6 }),
  "gemini-2.0-flash": Object.freeze({ inputPerMillion: 0.1, outputPerMillion: 0.4 }),
  "gemini-1.5-pro": Object.freeze({ inputPerMillion: 1.25, outputPerMillion: 5 }),
  "gemini-1.5-flash": Object.freeze({ inputPerMillion: 0.075, outputPerMillion: 0.3 }),
  // Fallback for unrecognized models
  default: Object.freeze({ inputPerMillion: 3, outputPerMillion: 15 }),
});

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "expect",
]);

const STRIPPED_REQUEST_AUTH_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "x-omos-actor-token",
  "x-omos-contract-id",
  "cookie",
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "www-authenticate",
  "set-cookie",
]);

const PROXY_PATH_RE = /^\/api\/ai-gateway\/([a-z0-9_-]+)(?:\/(.*))?$/i;

function httpError(status, message, code = null, extra = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (extra && typeof extra === "object") {
    Object.assign(err, extra);
  }
  return err;
}

function roundUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 1e6) / 1e6;
}

function toMonthKey(timestampMs) {
  return new Date(timestampMs).toISOString().slice(0, 7);
}

function ensureSecureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
}

function writeFileAtomic(filePath, content) {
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
  writeFileAtomic(filePath, JSON.stringify(data, null, 2) + "\n");
}

function deriveRootKeyBuffer(rawKey) {
  if (Buffer.isBuffer(rawKey)) {
    if (rawKey.length === 32) return Buffer.from(rawKey);
    return createHash("sha256").update(rawKey).digest();
  }
  if (rawKey instanceof Uint8Array) {
    const buf = Buffer.from(rawKey);
    if (buf.length === 32) return buf;
    return createHash("sha256").update(buf).digest();
  }
  if (typeof rawKey === "string" && rawKey.trim()) {
    const trimmed = rawKey.trim();
    if (/^[a-f0-9]{64}$/i.test(trimmed)) {
      return Buffer.from(trimmed, "hex");
    }
    return createHash("sha256").update(trimmed, "utf8").digest();
  }
  return null;
}

function loadOrCreateMasterKey(stateDir, explicitMasterKey, env) {
  const provided =
    deriveRootKeyBuffer(explicitMasterKey) ||
    deriveRootKeyBuffer(env?.OMOS_AI_GATEWAY_MASTER_KEY);
  if (provided) return provided;

  const keyPath = path.join(stateDir, "ai-gateway-master.key");
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, "utf8").trim();
    const loaded = deriveRootKeyBuffer(raw);
    if (loaded) return loaded;
  }

  const generated = randomBytes(32);
  writeFileAtomic(keyPath, generated.toString("hex") + "\n");
  return generated;
}

function deriveSubkey(rootKey, label) {
  return createHmac("sha256", rootKey).update(label).digest();
}

function normalizeProviderName(provider) {
  if (typeof provider !== "string") return "";
  const clean = provider.trim().toLowerCase().replace(/-/g, "_");
  return VALID_PROVIDER_SET.has(clean) ? clean : "";
}

function normalizeActorId(actorId) {
  if (typeof actorId !== "string" || !actorId.trim()) {
    throw httpError(400, "actorId must be a non-empty string", "InvalidActorId");
  }
  return actorId.trim();
}

function normalizePricingEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const input = Number(
    entry.inputPerMillion ?? entry.promptPerMillion ?? entry.input ?? 0,
  );
  const output = Number(
    entry.outputPerMillion ?? entry.completionPerMillion ?? entry.output ?? 0,
  );
  if (!Number.isFinite(input) || input < 0) return null;
  if (!Number.isFinite(output) || output < 0) return null;
  return { inputPerMillion: input, outputPerMillion: output };
}

function buildPricingMap(customPricingMap) {
  const merged = {};
  for (const [k, v] of Object.entries(DEFAULT_PRICING_MAP)) {
    merged[k.toLowerCase()] = { ...v };
  }
  if (customPricingMap && typeof customPricingMap === "object") {
    for (const [k, v] of Object.entries(customPricingMap)) {
      const normalized = normalizePricingEntry(v);
      if (normalized) merged[k.toLowerCase()] = normalized;
    }
  }
  return merged;
}

export function estimateUsageCost(
  model,
  promptTokens,
  completionTokens,
  pricingMap = DEFAULT_PRICING_MAP,
) {
  const inTokens = Math.max(0, Number(promptTokens) || 0);
  const outTokens = Math.max(0, Number(completionTokens) || 0);
  if (inTokens === 0 && outTokens === 0) return 0;

  const map =
    pricingMap === DEFAULT_PRICING_MAP
      ? DEFAULT_PRICING_MAP
      : buildPricingMap(pricingMap);

  let rate = null;
  if (typeof model === "string" && model.trim()) {
    const raw = model.trim().toLowerCase();
    const candidates = [raw];
    // Strip OpenRouter or Gemini prefixes ("openai/gpt-4o", "models/gemini-2.5-pro")
    const slashIdx = raw.lastIndexOf("/");
    if (slashIdx >= 0 && slashIdx < raw.length - 1) {
      candidates.push(raw.slice(slashIdx + 1));
    }
    for (const candidate of candidates) {
      if (map[candidate]) {
        rate = map[candidate];
        break;
      }
    }
    if (!rate) {
      // Longest prefix match (e.g. "claude-3-5-sonnet-20241022" -> "claude-3-5-sonnet")
      let bestKey = "";
      for (const candidate of candidates) {
        for (const key of Object.keys(map)) {
          if (key === "default") continue;
          if (candidate.startsWith(key) && key.length > bestKey.length) {
            bestKey = key;
          }
        }
      }
      if (bestKey) rate = map[bestKey];
    }
  }
  if (!rate) rate = map.default || DEFAULT_PRICING_MAP.default;

  const cost =
    (inTokens / 1_000_000) * rate.inputPerMillion +
    (outTokens / 1_000_000) * rate.outputPerMillion;
  return roundUsd(cost);
}

function nonNegativeInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function extractUsageFromResponse(provider, payload) {
  if (!payload || typeof payload !== "object") {
    return { promptTokens: 0, completionTokens: 0, model: null };
  }

  let model =
    typeof payload.model === "string" && payload.model.trim()
      ? payload.model.trim()
      : typeof payload.modelVersion === "string" && payload.modelVersion.trim()
        ? payload.modelVersion.trim()
        : null;

  // Gemini format: usageMetadata.{promptTokenCount, candidatesTokenCount, thoughtsTokenCount}
  if (payload.usageMetadata && typeof payload.usageMetadata === "object") {
    const meta = payload.usageMetadata;
    const promptTokens = nonNegativeInt(meta.promptTokenCount);
    const completionTokens =
      nonNegativeInt(meta.candidatesTokenCount) +
      nonNegativeInt(meta.thoughtsTokenCount);
    return { promptTokens, completionTokens, model };
  }

  // Anthropic message wrapper (e.g. message_start SSE event)
  const usage =
    payload.usage && typeof payload.usage === "object"
      ? payload.usage
      : payload.message?.usage && typeof payload.message.usage === "object"
        ? payload.message.usage
        : null;

  if (!model && typeof payload.message?.model === "string") {
    model = payload.message.model.trim();
  }

  if (!usage) {
    return { promptTokens: 0, completionTokens: 0, model };
  }

  if (provider === "anthropic") {
    const promptTokens =
      nonNegativeInt(usage.input_tokens) +
      nonNegativeInt(usage.cache_creation_input_tokens) +
      nonNegativeInt(usage.cache_read_input_tokens);
    const completionTokens = nonNegativeInt(usage.output_tokens);
    return { promptTokens, completionTokens, model };
  }

  // OpenAI / OpenRouter / openai_compatible (Chat Completions + Responses API)
  const promptTokens = nonNegativeInt(
    usage.prompt_tokens ?? usage.input_tokens ?? 0,
  );
  const completionTokens = nonNegativeInt(
    usage.completion_tokens ?? usage.output_tokens ?? 0,
  );
  if (promptTokens === 0 && completionTokens === 0 && usage.total_tokens) {
    return {
      promptTokens: nonNegativeInt(usage.total_tokens),
      completionTokens: 0,
      model,
    };
  }
  return { promptTokens, completionTokens, model };
}

function createSseUsageAccumulator(provider) {
  let buffer = "";
  let promptTokens = 0;
  let completionTokens = 0;
  let model = null;

  const processLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const raw = trimmed.slice(5).trim();
    if (!raw || raw === "[DONE]") return;
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const extracted = extractUsageFromResponse(provider, parsed);
    if (extracted.model) model = extracted.model;
    if (extracted.promptTokens > 0) {
      promptTokens = Math.max(promptTokens, extracted.promptTokens);
    }
    if (extracted.completionTokens > 0) {
      completionTokens = Math.max(completionTokens, extracted.completionTokens);
    }
  };

  return {
    push(chunkText) {
      buffer += chunkText;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) processLine(line);
    },
    finish() {
      if (buffer) {
        processLine(buffer);
        buffer = "";
      }
      return { promptTokens, completionTokens, model };
    },
  };
}

function extractRawToken(authInput, url = null) {
  if (typeof authInput === "string") {
    const trimmed = authInput.trim();
    if (!trimmed) return null;
    const bearerMatch = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(trimmed);
    if (bearerMatch) return bearerMatch[1];
    if (trimmed.startsWith("?") || /^[a-z]+:\/\//i.test(trimmed)) {
      try {
        const parsedUrl = trimmed.startsWith("?")
          ? new URL(`http://127.0.0.1/${trimmed}`)
          : new URL(trimmed);
        const keyParam = parsedUrl.searchParams.get("key");
        if (keyParam && keyParam.trim()) return keyParam.trim();
      } catch {}
    }
    return trimmed;
  }

  if (authInput && typeof authInput === "object") {
    const headers =
      authInput.headers && typeof authInput.headers === "object"
        ? authInput.headers
        : authInput;
    const getHeader = (name) => {
      if (typeof headers.get === "function") return headers.get(name);
      return headers[name] ?? headers[name.toLowerCase()] ?? null;
    };

    const authHeader = getHeader("authorization");
    if (typeof authHeader === "string" && authHeader.trim()) {
      const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(authHeader.trim());
      if (match) return match[1];
      return authHeader.trim();
    }

    const xApiKey = getHeader("x-api-key");
    if (typeof xApiKey === "string" && xApiKey.trim()) {
      return xApiKey.trim();
    }

    const xGoogKey = getHeader("x-goog-api-key");
    if (typeof xGoogKey === "string" && xGoogKey.trim()) {
      return xGoogKey.trim();
    }

    let resolvedUrl = url;
    if (!resolvedUrl && typeof authInput.url === "string") {
      try {
        resolvedUrl = new URL(authInput.url, "http://127.0.0.1");
      } catch {}
    }
    const queryKey = resolvedUrl?.searchParams?.get("key");
    if (typeof queryKey === "string" && queryKey.trim()) {
      return queryKey.trim();
    }
  }

  return null;
}

function getUpstreamBaseUrl(provider, env) {
  switch (provider) {
    case "openai":
      return (env?.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(
        /\/+$/,
        "",
      );
    case "anthropic":
      return (
        env?.ANTHROPIC_BASE_URL || "https://api.anthropic.com/v1"
      ).replace(/\/+$/, "");
    case "google":
      return (
        env?.GOOGLE_BASE_URL ||
        "https://generativelanguage.googleapis.com/v1beta"
      ).replace(/\/+$/, "");
    case "openrouter":
      return (
        env?.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1"
      ).replace(/\/+$/, "");
    case "openai_compatible":
      return (
        env?.OPENAI_COMPATIBLE_BASE_URL ||
        env?.OPENAI_BASE_URL ||
        "https://api.openai.com/v1"
      ).replace(/\/+$/, "");
    default:
      return null;
  }
}

function getCompanyApiKey(provider, env) {
  const pick = (...values) => {
    for (const v of values) {
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return null;
  };
  switch (provider) {
    case "anthropic":
      return pick(env?.ANTHROPIC_API_KEY);
    case "openai":
      return pick(env?.OPENAI_API_KEY);
    case "google":
      return pick(env?.GEMINI_API_KEY, env?.GOOGLE_GENERATIVE_AI_API_KEY);
    case "openrouter":
      return pick(env?.OPENROUTER_API_KEY);
    case "openai_compatible":
      return pick(env?.OPENAI_COMPATIBLE_API_KEY, env?.OPENAI_API_KEY);
    default:
      return null;
  }
}

function validateSubpath(subpath) {
  const clean = String(subpath || "").replace(/^\/+/, "");
  if (!clean || clean.includes("\0")) return clean;
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    throw httpError(400, "Malformed upstream path", "InvalidPath");
  }
  const segments = decoded.split("/");
  if (segments.some((seg) => seg === ".." || seg === ".")) {
    throw httpError(400, "Path traversal is not permitted", "InvalidPath");
  }
  return clean;
}

function inferModelFromPath(provider, subpath) {
  if (provider === "google") {
    const match = /(?:^|\/)models\/([^/:?]+)/i.exec(subpath || "");
    if (match) return match[1];
  }
  return null;
}

async function readRawBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  if (!req || req.method === "GET" || req.method === "HEAD") {
    return Buffer.alloc(0);
  }
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw httpError(413, "Request body exceeds maximum size", "PayloadTooLarge");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function iterateHeaders(headers) {
  const entries = [];
  if (!headers) return entries;
  if (typeof headers.forEach === "function") {
    headers.forEach((value, key) => entries.push([String(key), String(value)]));
    return entries;
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        entries.push([key, value.join(", ")]);
      } else {
        entries.push([key, String(value)]);
      }
    }
  }
  return entries;
}

function getHeaderCaseInsensitive(headers, targetName) {
  const lower = targetName.toLowerCase();
  for (const [k, v] of iterateHeaders(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function buildUpstreamHeaders(provider, incomingHeaders, apiKey) {
  const out = {};
  const dynamicHopByHop = new Set();
  const connectionVal = getHeaderCaseInsensitive(incomingHeaders, "connection");
  if (connectionVal) {
    for (const token of connectionVal.split(",")) {
      const cleaned = token.trim().toLowerCase();
      if (cleaned) dynamicHopByHop.add(cleaned);
    }
  }

  for (const [key, value] of iterateHeaders(incomingHeaders)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (dynamicHopByHop.has(lower)) continue;
    if (STRIPPED_REQUEST_AUTH_HEADERS.has(lower)) continue;
    out[lower] = value;
  }

  // Inject upstream provider auth strictly on the outbound request
  if (provider === "anthropic") {
    out["x-api-key"] = apiKey;
    if (!out["anthropic-version"]) {
      out["anthropic-version"] = DEFAULT_ANTHROPIC_VERSION;
    }
  } else if (provider === "google") {
    out["x-goog-api-key"] = apiKey;
  } else {
    out.authorization = `Bearer ${apiKey}`;
  }

  return out;
}

function buildClientResponseHeaders(upstreamHeaders, { isSse = false } = {}) {
  const out = {};
  for (const [key, value] of iterateHeaders(upstreamHeaders)) {
    const lower = key.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
    out[lower] = value;
  }
  out["x-content-type-options"] = "nosniff";
  out["cache-control"] = isSse ? "no-cache, no-transform" : "no-store";
  return out;
}

function parseOptionalQuota(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function createAiGateway({
  stateDir = null,
  env = process.env,
  masterKey = null,
  verifyActor = null,
  upstreamFetch = globalThis.fetch,
  pricingMap = null,
  byokEnabled = null,
  enforceQuotaOnByok = false,
  now = () => Date.now(),
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
} = {}) {
  const resolvedStateDir =
    stateDir ||
    env?.OMOS_CONTROL_PLANE_DIR ||
    path.join(env?.HOME || os.homedir(), ".fx", "control-plane");

  const resolvedByokEnabled =
    byokEnabled !== null && byokEnabled !== undefined
      ? Boolean(byokEnabled)
      : env?.OMOS_AI_GATEWAY_BYOK_ENABLED !== "false" &&
        env?.OMOS_AI_GATEWAY_BYOK_ENABLED !== "0";

  const rootKey = loadOrCreateMasterKey(resolvedStateDir, masterKey, env);
  const tokenSigningKey = deriveSubkey(
    rootKey,
    "omos.ai-gateway.token-signing/v1",
  );
  const byokEncryptionKey = deriveSubkey(
    rootKey,
    "omos.ai-gateway.byok-encryption/v1",
  );
  const effectivePricingMap = buildPricingMap(pricingMap);

  const byokPath = path.join(resolvedStateDir, "ai-byok.json");
  const usagePath = path.join(resolvedStateDir, "ai-usage.json");

  // In-memory state loaded from disk on startup
  const byokStore = new Map(); // actorId -> Map<provider, encryptedRecord>
  const usageLedger = []; // append-only array of metadata-only records

  function loadByokStore() {
    if (!fs.existsSync(byokPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(byokPath, "utf8"));
      const actorsObj =
        parsed && typeof parsed.actors === "object" && parsed.actors
          ? parsed.actors
          : {};
      for (const [actorId, providerMap] of Object.entries(actorsObj)) {
        if (!providerMap || typeof providerMap !== "object") continue;
        const inner = new Map();
        for (const [provider, rec] of Object.entries(providerMap)) {
          if (
            VALID_PROVIDER_SET.has(provider) &&
            rec &&
            typeof rec.iv === "string" &&
            typeof rec.tag === "string" &&
            typeof rec.ciphertext === "string"
          ) {
            inner.set(provider, {
              alg: rec.alg || "aes-256-gcm",
              iv: rec.iv,
              tag: rec.tag,
              ciphertext: rec.ciphertext,
              updatedAt: rec.updatedAt || null,
            });
          }
        }
        if (inner.size > 0) byokStore.set(actorId, inner);
      }
    } catch {}
  }

  function persistByokStore() {
    const actors = {};
    for (const [actorId, providerMap] of byokStore.entries()) {
      if (providerMap.size === 0) continue;
      actors[actorId] = {};
      for (const [provider, rec] of providerMap.entries()) {
        actors[actorId][provider] = {
          alg: rec.alg,
          iv: rec.iv,
          tag: rec.tag,
          ciphertext: rec.ciphertext,
          updatedAt: rec.updatedAt,
        };
      }
    }
    writeJsonAtomic(byokPath, {
      version: BYOK_STORE_VERSION,
      updatedAt: new Date(now()).toISOString(),
      actors,
    });
  }

  function loadUsageLedger() {
    if (!fs.existsSync(usagePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(usagePath, "utf8"));
      const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
      for (const entry of entries) {
        if (entry && typeof entry === "object" && typeof entry.actorId === "string") {
          usageLedger.push(entry);
        }
      }
    } catch {}
  }

  function persistUsageLedger() {
    writeJsonAtomic(usagePath, {
      version: USAGE_LEDGER_VERSION,
      updatedAt: new Date(now()).toISOString(),
      entries: usageLedger,
    });
  }

  loadByokStore();
  loadUsageLedger();

  function encryptByokSecret(actorId, provider, plaintextKey) {
    const iv = randomBytes(12);
    const aad = Buffer.from(`${actorId}:${provider}`, "utf8");
    const cipher = createCipheriv("aes-256-gcm", byokEncryptionKey, iv);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([
      cipher.update(plaintextKey, "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return {
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: encrypted.toString("base64"),
      updatedAt: new Date(now()).toISOString(),
    };
  }

  function decryptByokSecret(actorId, provider) {
    const actorMap = byokStore.get(actorId);
    const record = actorMap?.get(provider);
    if (!record) return null;
    const iv = Buffer.from(record.iv, "base64");
    const tag = Buffer.from(record.tag, "base64");
    const ciphertext = Buffer.from(record.ciphertext, "base64");
    const aad = Buffer.from(`${actorId}:${provider}`, "utf8");
    const decipher = createDecipheriv("aes-256-gcm", byokEncryptionKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  }

  function issueActorToken(
    actorId,
    { grantEpoch = 1, expiresAt = null, ttlMs = null } = {},
  ) {
    const cleanActorId = normalizeActorId(actorId);
    const epoch = Number(grantEpoch);
    if (!Number.isInteger(epoch) || epoch < 1) {
      throw httpError(
        400,
        "grantEpoch must be a positive integer",
        "InvalidGrantEpoch",
      );
    }
    const nowMs = now();
    const payload = {
      actorId: cleanActorId,
      grantEpoch: epoch,
      scope: TOKEN_SCOPE,
      issuedAt: new Date(nowMs).toISOString(),
    };
    if (expiresAt !== null && expiresAt !== undefined) {
      payload.expiresAt = new Date(expiresAt).toISOString();
    } else if (Number.isFinite(ttlMs) && ttlMs > 0) {
      payload.expiresAt = new Date(nowMs + ttlMs).toISOString();
    }

    const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const signingInput = `${TOKEN_PREFIX}.${encodedPayload}`;
    const sig = createHmac("sha256", tokenSigningKey)
      .update(signingInput)
      .digest("base64url");

    return `${signingInput}.${sig}`;
  }

  async function authenticateActorToken(authHeader, url = null) {
    const rawToken = extractRawToken(authHeader, url);
    if (!rawToken) {
      throw httpError(401, "Missing actor proxy token", "MissingActorToken");
    }

    const parts = rawToken.split(".");
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
      throw httpError(401, "Malformed actor proxy token", "InvalidActorToken");
    }

    const [, encodedPayload, providedSig] = parts;
    const expectedSigBuf = createHmac("sha256", tokenSigningKey)
      .update(`${TOKEN_PREFIX}.${encodedPayload}`)
      .digest();
    const providedSigBuf = Buffer.from(providedSig, "base64url");

    if (
      providedSigBuf.length !== expectedSigBuf.length ||
      providedSigBuf.toString("base64url") !== providedSig ||
      !timingSafeEqual(providedSigBuf, expectedSigBuf)
    ) {
      throw httpError(401, "Invalid actor proxy token signature", "InvalidActorToken");
    }

    let payload = null;
    try {
      payload = JSON.parse(
        Buffer.from(encodedPayload, "base64url").toString("utf8"),
      );
    } catch {
      throw httpError(401, "Invalid actor proxy token payload", "InvalidActorToken");
    }

    if (
      !payload ||
      typeof payload !== "object" ||
      typeof payload.actorId !== "string" ||
      !payload.actorId.trim() ||
      !Number.isInteger(payload.grantEpoch) ||
      payload.grantEpoch < 1 ||
      payload.scope !== TOKEN_SCOPE
    ) {
      throw httpError(401, "Invalid actor proxy token claims", "InvalidActorToken");
    }

    if (payload.expiresAt) {
      const expMs = Date.parse(payload.expiresAt);
      if (Number.isFinite(expMs) && now() > expMs) {
        throw httpError(401, "Actor proxy token has expired", "ActorTokenExpired");
      }
    }

    let actorMeta = {};
    if (typeof verifyActor === "function") {
      let verdict = null;
      try {
        verdict = await verifyActor(payload.actorId, payload.grantEpoch);
      } catch (err) {
        throw httpError(
          401,
          err?.message || "Actor verification failed",
          "ActorRevoked",
        );
      }

      if (!verdict) {
        throw httpError(
          401,
          `Actor "${payload.actorId}" is revoked or unauthorized`,
          "ActorRevoked",
        );
      }

      if (typeof verdict === "object") {
        if (verdict.valid === false || verdict.ok === false) {
          throw httpError(
            401,
            verdict.message ||
              verdict.reason ||
              `Actor "${payload.actorId}" is revoked or superseded`,
            "ActorRevoked",
          );
        }
        const merged = {
          ...verdict,
          ...(verdict.actor && typeof verdict.actor === "object"
            ? verdict.actor
            : {}),
        };
        if (merged.status === "revoked") {
          throw httpError(
            401,
            `Actor "${payload.actorId}" has been revoked`,
            "ActorRevoked",
          );
        }
        if (
          Number.isInteger(merged.grantEpoch) &&
          merged.grantEpoch !== payload.grantEpoch
        ) {
          throw httpError(
            401,
            `Actor "${payload.actorId}" grantEpoch ${payload.grantEpoch} is superseded`,
            "ActorRevoked",
          );
        }
        actorMeta = merged;
      }
    }

    return {
      actorId: payload.actorId,
      grantEpoch: payload.grantEpoch,
      scope: payload.scope,
      issuedAt: payload.issuedAt,
      role: typeof actorMeta.role === "string" ? actorMeta.role : null,
      contractId:
        typeof actorMeta.contractId === "string"
          ? actorMeta.contractId
          : typeof actorMeta.sandboxContractId === "string"
            ? actorMeta.sandboxContractId
            : null,
      spendQuotaUsd: parseOptionalQuota(actorMeta.spendQuotaUsd),
      tokenBudget: parseOptionalQuota(actorMeta.tokenBudget),
      byokEnabled:
        actorMeta.byokEnabled !== undefined
          ? Boolean(actorMeta.byokEnabled)
          : resolvedByokEnabled,
      actor: actorMeta,
    };
  }

  function setByokKey(actorId, provider, apiKey) {
    const cleanActorId = normalizeActorId(actorId);
    const cleanProvider = normalizeProviderName(provider);
    if (!cleanProvider) {
      throw httpError(
        400,
        `Invalid provider "${provider}": expected one of ${AI_GATEWAY_PROVIDERS.join(", ")}`,
        "InvalidProvider",
      );
    }
    if (typeof apiKey !== "string" || !apiKey.trim()) {
      throw httpError(400, "apiKey must be a non-empty string", "InvalidApiKey");
    }
    const encrypted = encryptByokSecret(
      cleanActorId,
      cleanProvider,
      apiKey.trim(),
    );
    let actorMap = byokStore.get(cleanActorId);
    if (!actorMap) {
      actorMap = new Map();
      byokStore.set(cleanActorId, actorMap);
    }
    actorMap.set(cleanProvider, encrypted);
    persistByokStore();
    return {
      actorId: cleanActorId,
      provider: cleanProvider,
      configured: true,
      updatedAt: encrypted.updatedAt,
    };
  }

  function deleteByokKey(actorId, provider) {
    const cleanActorId = normalizeActorId(actorId);
    const cleanProvider = normalizeProviderName(provider);
    if (!cleanProvider) {
      throw httpError(
        400,
        `Invalid provider "${provider}": expected one of ${AI_GATEWAY_PROVIDERS.join(", ")}`,
        "InvalidProvider",
      );
    }
    const actorMap = byokStore.get(cleanActorId);
    const deleted = Boolean(actorMap?.delete(cleanProvider));
    if (actorMap && actorMap.size === 0) {
      byokStore.delete(cleanActorId);
    }
    if (deleted) {
      persistByokStore();
    }
    return {
      actorId: cleanActorId,
      provider: cleanProvider,
      configured: false,
      deleted,
    };
  }

  function listByokStatus(actorId) {
    const cleanActorId = normalizeActorId(actorId);
    const actorMap = byokStore.get(cleanActorId);
    if (!actorMap) return [];
    const list = [];
    for (const [provider, rec] of actorMap.entries()) {
      list.push({
        provider,
        configured: true,
        updatedAt: rec.updatedAt,
      });
    }
    return list;
  }

  function getActorMonthlyUsage(actorId, month = null) {
    const targetMonth = month || toMonthKey(now());
    let companyUsd = 0;
    let byokUsd = 0;
    let companyTokens = 0;
    let byokTokens = 0;
    let requests = 0;

    for (const entry of usageLedger) {
      if (entry.actorId !== actorId) continue;
      const entryMonth =
        entry.month ||
        (typeof entry.timestamp === "string" ? entry.timestamp.slice(0, 7) : "");
      if (entryMonth !== targetMonth) continue;

      const usd = Number(entry.estimatedUsd) || 0;
      const tokens =
        Number(entry.totalTokens) ||
        (Number(entry.promptTokens) || 0) + (Number(entry.completionTokens) || 0);
      requests += 1;
      if (entry.keySource === "byok") {
        byokUsd += usd;
        byokTokens += tokens;
      } else {
        companyUsd += usd;
        companyTokens += tokens;
      }
    }

    const usedUsd = enforceQuotaOnByok
      ? roundUsd(companyUsd + byokUsd)
      : roundUsd(companyUsd);
    const usedTokens = enforceQuotaOnByok
      ? companyTokens + byokTokens
      : companyTokens;

    return {
      actorId,
      month: targetMonth,
      usedUsd,
      usedTokens,
      companyUsd: roundUsd(companyUsd),
      byokUsd: roundUsd(byokUsd),
      companyTokens,
      byokTokens,
      totalUsd: roundUsd(companyUsd + byokUsd),
      totalTokens: companyTokens + byokTokens,
      requests,
    };
  }

  function recordUsage({
    actorId,
    role = null,
    contractId = null,
    provider = "native",
    model = null,
    promptTokens,
    completionTokens,
    inputTokens,
    outputTokens,
    keySource = "company",
    status,
    statusCode,
  }) {
    const tsMs = now();
    const inTokens = nonNegativeInt(promptTokens ?? inputTokens);
    const outTokens = nonNegativeInt(completionTokens ?? outputTokens);
    const resolvedStatus = Number.isInteger(status)
      ? status
      : Number.isInteger(statusCode)
        ? statusCode
        : 200;
    const estimatedUsd = estimateUsageCost(
      model,
      inTokens,
      outTokens,
      effectivePricingMap,
    );
    const entry = {
      timestamp: new Date(tsMs).toISOString(),
      month: toMonthKey(tsMs),
      actorId,
      role: role || null,
      contractId: contractId || null,
      provider: provider || "native",
      model: model || "unknown",
      promptTokens: inTokens,
      completionTokens: outTokens,
      totalTokens: inTokens + outTokens,
      estimatedUsd,
      keySource: keySource || "company",
      status: resolvedStatus,
    };
    usageLedger.push(entry);
    persistUsageLedger();
    return entry;
  }

  async function checkQuota(
    actorId,
    { spendQuotaUsd = undefined, tokenBudget = undefined } = {},
  ) {
    const cleanActorId = normalizeActorId(actorId);
    let resolvedSpend =
      spendQuotaUsd !== undefined ? parseOptionalQuota(spendQuotaUsd) : null;
    let resolvedTokens =
      tokenBudget !== undefined ? parseOptionalQuota(tokenBudget) : null;
    let actorRole = null;

    if (
      (spendQuotaUsd === undefined || tokenBudget === undefined) &&
      typeof verifyActor === "function"
    ) {
      try {
        const verdict = await verifyActor(cleanActorId);
        if (verdict && typeof verdict === "object") {
          const merged = {
            ...verdict,
            ...(verdict.actor && typeof verdict.actor === "object"
              ? verdict.actor
              : {}),
          };
          if (spendQuotaUsd === undefined) {
            resolvedSpend = parseOptionalQuota(merged.spendQuotaUsd);
          }
          if (tokenBudget === undefined) {
            resolvedTokens = parseOptionalQuota(merged.tokenBudget);
          }
          if (typeof merged.role === "string") {
            actorRole = merged.role;
          }
        }
      } catch {
        // Leave quotas unset if actor verification fails transiently
      }
    }

    const monthly = getActorMonthlyUsage(cleanActorId);
    const spendExceeded =
      resolvedSpend !== null && monthly.usedUsd >= resolvedSpend;
    const tokenExceeded =
      resolvedTokens !== null && monthly.usedTokens >= resolvedTokens;
    const exceeded = spendExceeded || tokenExceeded;

    return {
      allowed: !exceeded,
      exceeded,
      reason: spendExceeded
        ? "spend_quota_exceeded"
        : tokenExceeded
          ? "token_budget_exceeded"
          : null,
      actorId: cleanActorId,
      role: actorRole,
      usedUsd: monthly.usedUsd,
      spendQuotaUsd: resolvedSpend,
      usedTokens: monthly.usedTokens,
      tokenBudget: resolvedTokens,
    };
  }

  function resolveProviderCredential(actorId, provider, actorByokEnabled) {
    const allowByok = resolvedByokEnabled && actorByokEnabled;
    if (allowByok) {
      const personalKey = decryptByokSecret(actorId, provider);
      if (personalKey) {
        return { apiKey: personalKey, keySource: "byok" };
      }
    }
    const companyKey = getCompanyApiKey(provider, env);
    if (companyKey) {
      return { apiKey: companyKey, keySource: "company" };
    }
    return null;
  }

  async function handleProxyRequest(req, res, url) {
    const resolvedUrl =
      url instanceof URL
        ? url
        : new URL(req.url || "/", "http://127.0.0.1");
    const match = PROXY_PATH_RE.exec(resolvedUrl.pathname);
    if (!match) return false;

    const method = String(req.method || "POST").toUpperCase();
    if (method !== "POST" && method !== "GET") {
      send(res, 405, {
        error: `Method ${method} is not allowed on AI gateway proxy routes`,
        code: "MethodNotAllowed",
      });
      return true;
    }

    const provider = normalizeProviderName(match[1]);
    if (!provider) {
      send(res, 404, {
        error: `Unsupported AI gateway provider "${match[1]}"`,
        code: "UnknownProvider",
      });
      return true;
    }

    let subpath = "";
    try {
      subpath = validateSubpath(match[2] || "");
    } catch (err) {
      send(res, err.status || 400, {
        error: err.message,
        code: err.code || "InvalidPath",
      });
      return true;
    }

    // 1. Authenticate scoped actor proxy token & verify active actor/epoch
    let auth = null;
    try {
      auth = await authenticateActorToken(req, resolvedUrl);
    } catch (err) {
      send(res, err.status || 401, {
        error: err.message,
        code: err.code || "ActorRevoked",
      });
      return true;
    }

    // 2. Resolve credential (BYOK takes precedence over company key)
    let credential = null;
    try {
      credential = resolveProviderCredential(
        auth.actorId,
        provider,
        auth.byokEnabled,
      );
    } catch {
      send(res, 500, {
        error: "Failed to decrypt actor BYOK credential",
        code: "ByokDecryptionFailed",
      });
      return true;
    }

    if (!credential) {
      send(res, 503, {
        error: `No API key configured for provider "${provider}"`,
        code: "ProviderNotConfigured",
        provider,
      });
      return true;
    }

    const { apiKey, keySource } = credential;

    // 3. Enforce hard external monthly spend & token quotas BEFORE calling upstream
    const shouldEnforceQuota =
      keySource === "company" || Boolean(enforceQuotaOnByok);
    if (shouldEnforceQuota) {
      const monthly = getActorMonthlyUsage(auth.actorId);
      const spendExceeded =
        auth.spendQuotaUsd !== null && monthly.usedUsd >= auth.spendQuotaUsd;
      const tokenExceeded =
        auth.tokenBudget !== null && monthly.usedTokens >= auth.tokenBudget;
      if (spendExceeded || tokenExceeded) {
        send(res, 429, {
          error: "Monthly spend or token quota exceeded",
          code: "QuotaExceeded",
          actorId: auth.actorId,
          usedUsd: monthly.usedUsd,
          spendQuotaUsd: auth.spendQuotaUsd,
          usedTokens: monthly.usedTokens,
          tokenBudget: auth.tokenBudget,
        });
        return true;
      }
    }

    // 4. Read request body and extract non-sensitive metadata (model, contractId)
    let rawBody = Buffer.alloc(0);
    try {
      rawBody = await readRawBody(req, maxBodyBytes);
    } catch (err) {
      send(res, err.status || 413, {
        error: err.message,
        code: err.code || "PayloadTooLarge",
      });
      return true;
    }

    let requestModel = inferModelFromPath(provider, subpath);
    let requestContractId =
      getHeaderCaseInsensitive(req.headers, "x-omos-contract-id") ||
      auth.contractId;

    if (rawBody.length > 0) {
      try {
        const parsedReq = JSON.parse(rawBody.toString("utf8"));
        if (typeof parsedReq?.model === "string" && parsedReq.model.trim()) {
          requestModel = parsedReq.model.trim();
        }
        if (
          !requestContractId &&
          typeof parsedReq?.metadata?.contractId === "string"
        ) {
          requestContractId = parsedReq.metadata.contractId.trim();
        }
      } catch {
        // Non-JSON payloads are forwarded verbatim without failing
      }
    }

    // 5. Build upstream URL (strip ?key= so sandbox token is never forwarded)
    const baseUrl = getUpstreamBaseUrl(provider, env);
    const upstreamTarget = new URL(
      subpath ? `${baseUrl}/${subpath}` : baseUrl,
    );
    for (const [k, v] of resolvedUrl.searchParams.entries()) {
      if (k.toLowerCase() === "key") continue;
      upstreamTarget.searchParams.append(k, v);
    }

    const upstreamHeaders = buildUpstreamHeaders(provider, req.headers, apiKey);

    if (typeof upstreamFetch !== "function") {
      send(res, 502, {
        error: "Upstream fetch transport is not available",
        code: "UpstreamError",
        provider,
      });
      return true;
    }

    let upstreamRes = null;
    try {
      upstreamRes = await upstreamFetch(upstreamTarget.toString(), {
        method,
        headers: upstreamHeaders,
        ...(method !== "GET" && method !== "HEAD" && rawBody.length > 0
          ? { body: rawBody }
          : {}),
      });
    } catch {
      recordUsage({
        actorId: auth.actorId,
        role: auth.role,
        contractId: requestContractId,
        provider,
        model: requestModel,
        promptTokens: 0,
        completionTokens: 0,
        keySource,
        status: 502,
      });
      send(res, 502, {
        error: "Upstream provider request failed",
        code: "UpstreamError",
        provider,
      });
      return true;
    }

    const upstreamStatus = Number(upstreamRes?.status) || 200;
    const contentType = String(
      getHeaderCaseInsensitive(upstreamRes?.headers, "content-type") || "",
    ).toLowerCase();
    const isSse = contentType.includes("text/event-stream");
    const responseHeaders = buildClientResponseHeaders(upstreamRes?.headers, {
      isSse,
    });

    // 6a. Preserve streaming SSE responses cleanly while harvesting usage metadata
    if (isSse) {
      res.writeHead(upstreamStatus, {
        ...responseHeaders,
        "content-type":
          getHeaderCaseInsensitive(upstreamRes?.headers, "content-type") ||
          "text/event-stream; charset=utf-8",
      });
      const sseAcc = createSseUsageAccumulator(provider);
      const decoder = new TextDecoder("utf-8");

      try {
        if (
          upstreamRes.body &&
          typeof upstreamRes.body[Symbol.asyncIterator] === "function"
        ) {
          for await (const chunk of upstreamRes.body) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (!res.destroyed && !res.writableEnded) {
              res.write(buf);
            }
            sseAcc.push(decoder.decode(buf, { stream: true }));
          }
          sseAcc.push(decoder.decode());
        } else if (typeof upstreamRes.text === "function") {
          const text = await upstreamRes.text();
          if (!res.destroyed && !res.writableEnded) {
            res.write(text);
          }
          sseAcc.push(text);
        }
      } finally {
        if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
        const usage = sseAcc.finish();
        recordUsage({
          actorId: auth.actorId,
          role: auth.role,
          contractId: requestContractId,
          provider,
          model: usage.model || requestModel,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          keySource,
          status: upstreamStatus,
        });
      }
      return true;
    }

    // 6b. Standard buffered response: forward body verbatim & parse JSON usage
    let responseBuf = Buffer.alloc(0);
    if (typeof upstreamRes.arrayBuffer === "function") {
      responseBuf = Buffer.from(await upstreamRes.arrayBuffer());
    } else if (typeof upstreamRes.text === "function") {
      responseBuf = Buffer.from(await upstreamRes.text(), "utf8");
    } else if (typeof upstreamRes.json === "function") {
      responseBuf = Buffer.from(JSON.stringify(await upstreamRes.json()), "utf8");
    } else if (
      upstreamRes.body &&
      typeof upstreamRes.body[Symbol.asyncIterator] === "function"
    ) {
      const chunks = [];
      for await (const chunk of upstreamRes.body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      responseBuf = Buffer.concat(chunks);
    }

    let extractedUsage = { promptTokens: 0, completionTokens: 0, model: null };
    if (
      responseBuf.length > 0 &&
      (contentType.includes("json") || !contentType)
    ) {
      try {
        const parsedRes = JSON.parse(responseBuf.toString("utf8"));
        extractedUsage = extractUsageFromResponse(provider, parsedRes);
      } catch {
        // Non-JSON response body
      }
    }

    recordUsage({
      actorId: auth.actorId,
      role: auth.role,
      contractId: requestContractId,
      provider,
      model: extractedUsage.model || requestModel,
      promptTokens: extractedUsage.promptTokens,
      completionTokens: extractedUsage.completionTokens,
      keySource,
      status: upstreamStatus,
    });

    if (!res.destroyed && !res.writableEnded) {
      if (!responseHeaders["content-type"] && contentType) {
        responseHeaders["content-type"] = contentType;
      }
      res.writeHead(upstreamStatus, responseHeaders);
      res.end(responseBuf);
    }
    return true;
  }

  function getUsageSummary({
    actorId = null,
    month = null,
    limit = 100,
  } = {}) {
    const cleanActor =
      typeof actorId === "string" && actorId.trim() ? actorId.trim() : null;
    const cleanMonth =
      typeof month === "string" && month.trim() && month.trim() !== "all"
        ? month.trim()
        : null;

    let totalUsd = 0;
    let totalTokens = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let requests = 0;

    const byActor = {};
    const byProvider = {};
    const filtered = [];

    for (const entry of usageLedger) {
      if (cleanActor && entry.actorId !== cleanActor) continue;
      const entryMonth =
        entry.month ||
        (typeof entry.timestamp === "string" ? entry.timestamp.slice(0, 7) : "");
      if (cleanMonth && entryMonth !== cleanMonth) continue;

      filtered.push(entry);

      const inTok = nonNegativeInt(entry.promptTokens);
      const outTok = nonNegativeInt(entry.completionTokens);
      const totTok = nonNegativeInt(entry.totalTokens) || inTok + outTok;
      const usd = Number(entry.estimatedUsd) || 0;

      requests += 1;
      promptTokens += inTok;
      completionTokens += outTok;
      totalTokens += totTok;
      totalUsd += usd;

      if (!byActor[entry.actorId]) {
        byActor[entry.actorId] = {
          actorId: entry.actorId,
          role: entry.role || null,
          requests: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          totalUsd: 0,
          companyUsd: 0,
          byokUsd: 0,
          companyTokens: 0,
          byokTokens: 0,
        };
      }
      const actorAgg = byActor[entry.actorId];
      if (entry.role) actorAgg.role = entry.role;
      actorAgg.requests += 1;
      actorAgg.promptTokens += inTok;
      actorAgg.completionTokens += outTok;
      actorAgg.totalTokens += totTok;
      actorAgg.totalUsd = roundUsd(actorAgg.totalUsd + usd);
      if (entry.keySource === "byok") {
        actorAgg.byokUsd = roundUsd(actorAgg.byokUsd + usd);
        actorAgg.byokTokens += totTok;
      } else {
        actorAgg.companyUsd = roundUsd(actorAgg.companyUsd + usd);
        actorAgg.companyTokens += totTok;
      }

      const prov = entry.provider || "unknown";
      if (!byProvider[prov]) {
        byProvider[prov] = {
          provider: prov,
          requests: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          totalUsd: 0,
        };
      }
      const provAgg = byProvider[prov];
      provAgg.requests += 1;
      provAgg.promptTokens += inTok;
      provAgg.completionTokens += outTok;
      provAgg.totalTokens += totTok;
      provAgg.totalUsd = roundUsd(provAgg.totalUsd + usd);
    }

    const safeLimit =
      Number.isInteger(limit) && limit >= 0 ? limit : 100;
    const recentAudit = filtered
      .slice(-safeLimit)
      .reverse()
      .map((entry) => ({
        timestamp: entry.timestamp,
        actorId: entry.actorId,
        role: entry.role || null,
        contractId: entry.contractId || null,
        provider: entry.provider,
        model: entry.model,
        promptTokens: entry.promptTokens,
        completionTokens: entry.completionTokens,
        estimatedUsd: entry.estimatedUsd,
        keySource: entry.keySource,
        status: entry.status,
      }));

    return {
      month: cleanMonth,
      actorId: cleanActor,
      totalUsd: roundUsd(totalUsd),
      totalTokens,
      promptTokens,
      completionTokens,
      requests,
      byActor,
      byProvider,
      recentAudit,
    };
  }

  return {
    providers: AI_GATEWAY_PROVIDERS,
    stateDir: resolvedStateDir,
    issueActorToken,
    authenticateActorToken,
    setByokKey,
    deleteByokKey,
    listByokStatus,
    handleProxyRequest,
    recordUsage,
    checkQuota,
    getUsageSummary,
    getActorMonthlyUsage,
    estimateCost(model, promptTokens, completionTokens) {
      return estimateUsageCost(
        model,
        promptTokens,
        completionTokens,
        effectivePricingMap,
      );
    },
  };
}
