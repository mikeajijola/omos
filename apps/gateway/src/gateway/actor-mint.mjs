import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  K8sSandboxDispatcher,
  resolveSandboxTemplate,
} from "./sandbox-dispatcher.mjs";
import { normalizeFleetRole } from "./identity-router.mjs";

export const ACTOR_ID_RE = /^[a-z0-9][a-z0-9._-]{1,62}$/;
export const GRANT_VERSION = "omos.actor-grant/v1";
export const BUNDLE_VERSION = "omos.capability-bundle/v1";
export const ACTIVE_ACTIVITY_SOURCES = Object.freeze([
  "web",
  "browser",
  "agent_working",
  "dm",
]);
const ACTIVE_ACTIVITY_SOURCE_SET = new Set(ACTIVE_ACTIVITY_SOURCES);
export const DEFAULT_ACTOR_SCHEDULE = Object.freeze({
  autostopMinutes: 15,
  autostartCron: null,
  timezone: "UTC",
  dormancyDays: 30,
});

const RESTRICTED_SEGMENT_RE =
  /(?:^|\/)(?:memory|secrets|vault|private)(?:\/|$)/i;
const RESTRICTED_FILE_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|company-root-key\.json|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?)$/i;

function httpError(status, message, code = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function writeJsonAtomic(filePath, data, { compact = false } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  const text = compact
    ? JSON.stringify(data) + "\n"
    : JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(tmpPath, text, {
    mode: 0o600,
  });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {}
  fs.renameSync(tmpPath, filePath);
}

async function writeJsonAtomicAsync(filePath, data, { compact = true } = {}) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await fsp.chmod(dir, 0o700);
  } catch {}
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  const text = compact
    ? JSON.stringify(data) + "\n"
    : JSON.stringify(data, null, 2) + "\n";
  await fsp.writeFile(tmpPath, text, { mode: 0o600 });
  try {
    await fsp.chmod(tmpPath, 0o600);
  } catch {}
  await fsp.rename(tmpPath, filePath);
}

class CoalescedJsonPersister {
  constructor(filePath, getPayload, { debounceMs = 50 } = {}) {
    this.filePath = filePath;
    this.getPayload = getPayload;
    this.debounceMs =
      Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : 50;
    this.dirty = false;
    this.timer = null;
    this.inFlight = null;
    this.windowStart = 0;
    this.syncWritesInWindow = 0;
    this.writeCount = 0;
  }

  schedule({ immediate = false, recordCount = 0 } = {}) {
    if (!this.filePath) return;
    if (immediate) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.dirty = false;
      writeJsonAtomic(this.filePath, this.getPayload(), {
        compact: recordCount >= 25,
      });
      this.writeCount += 1;
      return;
    }
    const now = Date.now();
    if (now - this.windowStart >= Math.max(this.debounceMs, 50)) {
      this.windowStart = now;
      this.syncWritesInWindow = 0;
    }
    // Low-volume writes on small stores persist immediately (strongly durable
    // for single mutations and synchronous reload tests); rapid bursts or large
    // stores coalesce into one debounced atomic async write within debounceMs.
    if (
      !this.timer &&
      !this.inFlight &&
      this.syncWritesInWindow < 6 &&
      recordCount < 25
    ) {
      this.dirty = false;
      this.syncWritesInWindow += 1;
      writeJsonAtomic(this.filePath, this.getPayload(), { compact: false });
      this.writeCount += 1;
      return;
    }
    this.dirty = true;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this._flushAsync();
      }, this.debounceMs);
      this.timer.unref?.();
    }
  }

  async _flushAsync() {
    if (!this.dirty || !this.filePath) return;
    if (this.inFlight) return this.inFlight;
    this.dirty = false;
    const payload = this.getPayload();
    const run = writeJsonAtomicAsync(this.filePath, payload, { compact: true })
      .then(() => {
        this.writeCount += 1;
      })
      .catch(() => {
        // Re-mark dirty so a subsequent flush retries cleanly.
        this.dirty = true;
      })
      .finally(() => {
        if (this.inFlight === run) this.inFlight = null;
        if (this.dirty && !this.timer) {
          this.timer = setTimeout(() => {
            this.timer = null;
            void this._flushAsync();
          }, this.debounceMs);
          this.timer.unref?.();
        }
      });
    this.inFlight = run;
    return run;
  }

  flushSync() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty || !this.filePath) return;
    this.dirty = false;
    writeJsonAtomic(this.filePath, this.getPayload(), { compact: true });
    this.writeCount += 1;
  }

  async flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
    while (this.dirty) {
      await this._flushAsync();
    }
  }
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
    .join(",")}}`;
}

export function isRestrictedPath(rawPath) {
  if (typeof rawPath !== "string") return true;
  const trimmed = rawPath.trim();
  if (!trimmed) return true;
  const normalized = trimmed.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return true;
  const stripped = normalized.replace(/^(?:\.\/)+/, "");
  if (!stripped) return true;
  const segments = stripped.split("/");
  if (segments.some((seg) => seg === ".." || seg === "")) return true;
  if (RESTRICTED_SEGMENT_RE.test(stripped)) return true;
  if (RESTRICTED_FILE_RE.test(stripped)) return true;
  return false;
}

function sanitizeAllowedPaths(paths, stats) {
  if (!Array.isArray(paths)) return [];
  const allowed = [];
  const seen = new Set();
  for (const raw of paths) {
    if (typeof raw !== "string") {
      stats.strippedCount += 1;
      continue;
    }
    const clean = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (isRestrictedPath(clean)) {
      stats.strippedCount += 1;
      continue;
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      allowed.push(clean);
    }
  }
  return allowed;
}

function normalizeCapabilities(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw httpError(
      400,
      "capabilities must be an array of strings",
      "InvalidCapabilities",
    );
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw httpError(
        400,
        "each capability must be a non-empty string",
        "InvalidCapabilities",
      );
    }
    const clean = item.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function normalizeOptionalQuota(value, fieldName, { integer = false } = {}) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw httpError(
      400,
      `${fieldName} must be null or a non-negative number`,
      "InvalidQuota",
    );
  }
  return integer ? Math.floor(parsed) : parsed;
}

export function buildScopedBundle(grant, companyCatalog = null) {
  const authorizedSet = new Set(
    Array.isArray(grant?.capabilities) ? grant.capabilities : [],
  );
  const stats = { strippedCount: 0 };
  const scopedCapabilities = [];
  const seenCapIds = new Set();
  const topLevelFiles = [];
  const seenTopFiles = new Set();

  const pushTopFile = (file) => {
    if (!seenTopFiles.has(file)) {
      seenTopFiles.add(file);
      topLevelFiles.push(file);
    }
  };

  const addCatalogEntry = (entry) => {
    if (typeof entry === "string") {
      if (!authorizedSet.has(entry) || seenCapIds.has(entry)) return;
      seenCapIds.add(entry);
      scopedCapabilities.push({ id: entry, paths: [] });
      return;
    }
    if (!entry || typeof entry !== "object") return;
    const capId = String(entry.id || entry.name || entry.capability || "").trim();
    if (!capId || !authorizedSet.has(capId) || seenCapIds.has(capId)) return;
    seenCapIds.add(capId);
    const rawPaths = [
      ...(Array.isArray(entry.paths) ? entry.paths : []),
      ...(Array.isArray(entry.files) ? entry.files : []),
    ];
    const safePaths = sanitizeAllowedPaths(rawPaths, stats);
    for (const p of safePaths) pushTopFile(p);
    const cleanEntry = {
      id: capId,
      ...(typeof entry.description === "string"
        ? { description: entry.description }
        : {}),
      paths: safePaths,
    };
    scopedCapabilities.push(cleanEntry);
  };

  if (Array.isArray(companyCatalog)) {
    for (const item of companyCatalog) addCatalogEntry(item);
  } else if (companyCatalog && typeof companyCatalog === "object") {
    if (Array.isArray(companyCatalog.capabilities)) {
      for (const item of companyCatalog.capabilities) addCatalogEntry(item);
    } else {
      // Support map form: { "crm.read": ["skills/crm/SKILL.md", ...] }
      for (const [key, value] of Object.entries(companyCatalog)) {
        if (key === "files" || key === "capabilities") continue;
        if (Array.isArray(value)) {
          addCatalogEntry({ id: key, paths: value });
        } else if (value && typeof value === "object") {
          addCatalogEntry({ id: key, ...value });
        }
      }
    }
    if (Array.isArray(companyCatalog.files)) {
      const safeTop = sanitizeAllowedPaths(companyCatalog.files, stats);
      for (const p of safeTop) pushTopFile(p);
    }
  }

  // Ensure every authorized capability without an explicit catalog entry is still
  // represented cleanly in the manifest (with no extra files attached).
  for (const capId of authorizedSet) {
    if (!seenCapIds.has(capId)) {
      seenCapIds.add(capId);
      scopedCapabilities.push({ id: capId, paths: [] });
    }
  }

  return {
    version: BUNDLE_VERSION,
    actorId: grant.actorId,
    role: grant.role,
    trustTier: grant.trustTier,
    grantEpoch: grant.grantEpoch,
    capabilities: scopedCapabilities,
    files: topLevelFiles,
    strippedCount: stats.strippedCount,
  };
}

export const PAIRABLE_CHANNELS = Object.freeze([
  "telegram",
  "whatsapp",
  "slack",
]);
const PAIRABLE_CHANNEL_SET = new Set(PAIRABLE_CHANNELS);
const PAIR_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const PAIR_CODE_PRUNE_MS = 24 * 3_600_000;

const CHANNEL_KEY_MAP = Object.freeze({
  telegram: "telegramId",
  telegramid: "telegramId",
  whatsapp: "whatsappId",
  whatsappid: "whatsappId",
  slack: "slackId",
  slackid: "slackId",
  email: "email",
});

const CHANNEL_KEY_TO_NAME = Object.freeze({
  telegramId: "telegram",
  whatsappId: "whatsapp",
  slackId: "slack",
  email: "email",
});

function normalizePairChannel(rawChannel) {
  const clean = String(rawChannel || "").trim().toLowerCase();
  if (!PAIRABLE_CHANNEL_SET.has(clean)) {
    throw httpError(
      400,
      `Unsupported channel "${rawChannel}": must be telegram, whatsapp, or slack`,
      "InvalidChannel",
    );
  }
  return clean;
}

function generatePairCode(length = 8) {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += PAIR_CODE_ALPHABET[bytes[i] & 31];
  }
  return out;
}

function normalizePairCode(rawCode) {
  if (typeof rawCode !== "string") return "";
  let clean = rawCode.trim();
  clean = clean.replace(/^(?:\/?pair[\s_-]+)/i, "").trim();
  clean = clean.replace(/[\s-]+/g, "").toUpperCase();
  return clean;
}

function resolveChannelKey(channelType) {
  const key = CHANNEL_KEY_MAP[String(channelType || "").trim().toLowerCase()];
  if (!key) {
    throw httpError(
      400,
      `Unsupported channelType "${channelType}": must be telegram, whatsapp, slack, or email`,
      "InvalidChannelType",
    );
  }
  return key;
}

function normalizeChannelValue(key, rawValue) {
  if (rawValue === null || rawValue === "") return null;
  if (typeof rawValue !== "string" && typeof rawValue !== "number") {
    throw httpError(
      400,
      `${key} must be a string, number, or null`,
      "InvalidChannelBinding",
    );
  }
  const clean = String(rawValue).trim();
  if (!clean) return null;
  return key === "email" ? clean.toLowerCase() : clean;
}

function sanitizeChannels(channels, fallbackEmail = null) {
  const src = channels && typeof channels === "object" ? channels : {};
  const emailVal =
    src.email !== undefined
      ? src.email
      : typeof fallbackEmail === "string" && fallbackEmail.trim()
        ? fallbackEmail.trim().toLowerCase()
        : null;
  return {
    telegramId: src.telegramId ?? null,
    slackId: src.slackId ?? null,
    email: emailVal ?? null,
    ...(src.whatsappId ? { whatsappId: src.whatsappId } : {}),
  };
}

function normalizeChannelBindingsList(record) {
  if (!record || record.status === "revoked") return [];
  const out = [];
  const seen = new Set();
  const pushBinding = (raw) => {
    if (!raw || typeof raw !== "object") return;
    const channel = String(raw.channel || "").trim().toLowerCase();
    if (!PAIRABLE_CHANNEL_SET.has(channel)) return;
    const externalId =
      raw.externalId !== undefined && raw.externalId !== null
        ? String(raw.externalId).trim()
        : "";
    if (!externalId) return;
    const dedupeKey = `${channel}:${externalId}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    out.push({
      channel,
      externalId,
      displayName:
        typeof raw.displayName === "string" ? raw.displayName.trim() : "",
      boundAt:
        typeof raw.boundAt === "string" && raw.boundAt.trim()
          ? raw.boundAt.trim()
          : record.updatedAt || record.createdAt || null,
    });
  };
  if (Array.isArray(record.channelBindings)) {
    for (const item of record.channelBindings) pushBinding(item);
  }
  const ch = record.channels && typeof record.channels === "object" ? record.channels : {};
  for (const [key, chName] of [
    ["telegramId", "telegram"],
    ["whatsappId", "whatsapp"],
    ["slackId", "slack"],
  ]) {
    if (ch[key]) {
      pushBinding({
        channel: chName,
        externalId: ch[key],
        displayName: "",
        boundAt: record.updatedAt || record.createdAt || null,
      });
    }
  }
  return out;
}

function normalizeSchedule(raw = null, existing = DEFAULT_ACTOR_SCHEDULE) {
  const base = {
    autostopMinutes: existing?.autostopMinutes ?? DEFAULT_ACTOR_SCHEDULE.autostopMinutes,
    autostartCron: existing?.autostartCron ?? DEFAULT_ACTOR_SCHEDULE.autostartCron,
    timezone: existing?.timezone ?? DEFAULT_ACTOR_SCHEDULE.timezone,
    dormancyDays: existing?.dormancyDays ?? DEFAULT_ACTOR_SCHEDULE.dormancyDays,
  };
  if (raw === undefined || raw === null) return base;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw httpError(400, "schedule must be an object", "InvalidSchedule");
  }

  if (raw.autostopMinutes !== undefined) {
    if (raw.autostopMinutes === null || raw.autostopMinutes === "") {
      base.autostopMinutes = null;
    } else {
      const parsed = Number(raw.autostopMinutes);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw httpError(
          400,
          "schedule.autostopMinutes must be null or a positive number",
          "InvalidSchedule",
        );
      }
      base.autostopMinutes = parsed;
    }
  }

  if (raw.autostartCron !== undefined) {
    if (raw.autostartCron === null || raw.autostartCron === "") {
      base.autostartCron = null;
    } else if (typeof raw.autostartCron === "string") {
      const cron = raw.autostartCron.trim();
      const fields = cron.split(/\s+/);
      if (fields.length !== 5) {
        throw httpError(
          400,
          "schedule.autostartCron must be null or a 5-field cron expression",
          "InvalidSchedule",
        );
      }
      base.autostartCron = cron;
    } else {
      throw httpError(
        400,
        "schedule.autostartCron must be null or a cron string",
        "InvalidSchedule",
      );
    }
  }

  if (raw.timezone !== undefined) {
    if (typeof raw.timezone !== "string" || !raw.timezone.trim()) {
      throw httpError(
        400,
        "schedule.timezone must be a non-empty IANA timezone string",
        "InvalidSchedule",
      );
    }
    const tz = raw.timezone.trim();
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
    } catch {
      throw httpError(
        400,
        `Invalid schedule.timezone "${tz}"`,
        "InvalidSchedule",
      );
    }
    base.timezone = tz;
  }

  if (raw.dormancyDays !== undefined) {
    if (raw.dormancyDays === null || raw.dormancyDays === "") {
      base.dormancyDays = null;
    } else {
      const parsed = Number(raw.dormancyDays);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw httpError(
          400,
          "schedule.dormancyDays must be null or a positive number",
          "InvalidSchedule",
        );
      }
      base.dormancyDays = parsed;
    }
  }

  return base;
}

function parseTimestampMs(raw, fallbackMs) {
  if (raw === undefined || raw === null) return fallbackMs;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw httpError(400, "timestamp must be a finite number", "InvalidTimestamp");
    }
    return raw;
  }
  const parsed = Date.parse(String(raw));
  if (!Number.isFinite(parsed)) {
    throw httpError(400, "timestamp must be a valid ISO date or epoch ms", "InvalidTimestamp");
  }
  return parsed;
}

function getLastActivityMs(record) {
  if (typeof record.lastActivityAtMs === "number" && Number.isFinite(record.lastActivityAtMs)) {
    return record.lastActivityAtMs;
  }
  const parsed = Date.parse(record.lastActivityAt || record.updatedAt || record.createdAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function computeAutostopDeadlineIso(record) {
  const mins = record.schedule?.autostopMinutes;
  if (mins === null || mins === undefined) return null;
  const lastMs = getLastActivityMs(record);
  if (!Number.isFinite(lastMs)) return null;
  return new Date(lastMs + mins * 60_000).toISOString();
}

function sanitizeActorRecord(record) {
  if (!record) return null;
  const schedule = {
    ...DEFAULT_ACTOR_SCHEDULE,
    ...(record.schedule || {}),
  };
  const channels = sanitizeChannels(record.channels, record.status === "revoked" ? null : record.email);
  const lastActivityAt = record.lastActivityAt || record.createdAt;
  return {
    actorId: record.actorId,
    name: record.name,
    email: record.email,
    role: record.role,
    fleetRole: record.fleetRole || "member",
    trustTier: record.trustTier,
    capabilities: [...record.capabilities],
    spendQuotaUsd: record.spendQuotaUsd,
    tokenBudget: record.tokenBudget,
    requireHumanApproval: record.requireHumanApproval,
    channels,
    channelBindings:
      record.status === "revoked" ? [] : normalizeChannelBindingsList(record),
    schedule,
    lastActivityAt,
    lastActivitySource: record.lastActivitySource || null,
    autostopDeadlineAt: computeAutostopDeadlineIso({
      ...record,
      schedule,
      lastActivityAt,
    }),
    status: record.status,
    grantEpoch: record.grantEpoch,
    pvcName: record.pvcName,
    sandboxContractId: record.sandboxContractId,
    sandboxClaimName: record.sandboxClaimName,
    grant: record.grant ? { ...record.grant } : null,
    signature: record.signature || null,
    bundle: record.bundle || null,
    publicKeyFingerprint: record.publicKeyFingerprint,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    onboardedAt: record.onboardedAt || null,
    revokedAt: record.revokedAt || null,
    ...(record.revocationReason
      ? { revocationReason: record.revocationReason }
      : {}),
  };
}

export class ActorMintService {
  constructor({
    stateDir = null,
    sandboxDispatcher = null,
    env = process.env,
    now = () => Date.now(),
    onMint = null,
    onRevoke = null,
    offboardWebhookUrl = null,
    fetchImpl = globalThis.fetch,
    inviteSigningSecret = null,
  } = {}) {
    this.env = env;
    this.now = now;
    this.onMint = typeof onMint === "function" ? onMint : null;
    this.onRevoke = typeof onRevoke === "function" ? onRevoke : null;
    this.offboardWebhookUrl =
      offboardWebhookUrl || env?.OMOS_OFFBOARD_WEBHOOK_URL || null;
    this.fetchImpl = fetchImpl;
    this.stateDir =
      stateDir ||
      env?.OMOS_CONTROL_PLANE_DIR ||
      path.join(env?.HOME || os.homedir(), ".fx", "control-plane");
    this.keyPath = path.join(this.stateDir, "company-root-key.json");
    this.actorsPath = path.join(this.stateDir, "actors.json");
    this.invitesPath = path.join(this.stateDir, "consumed-invites.json");
    this.pairCodesPath = path.join(this.stateDir, "channel-pair-codes.json");
    this.sandboxDispatcher =
      sandboxDispatcher ||
      new K8sSandboxDispatcher({
        env,
        stateDir: this.stateDir,
        now,
      });
    this.actors = new Map();
    this.consumedInvites = new Map();
    this.channelPairCodes = new Map();
    this._channelIndex = new Map(); // `${channelKey}:${value}` -> actorId (active actors only)
    this._actorChannelKeys = new Map(); // actorId -> Set<string>
    this._ensuringSandboxes = new Map(); // actorId -> Promise
    const parsedDebounce = Number(env?.OMOS_PERSIST_DEBOUNCE_MS);
    const persistDebounceMs =
      env?.OMOS_PERSIST_DEBOUNCE_MS !== undefined &&
      env?.OMOS_PERSIST_DEBOUNCE_MS !== "" &&
      Number.isFinite(parsedDebounce) &&
      parsedDebounce >= 0
        ? parsedDebounce
        : 50;
    this._rootKey = this._loadOrCreateRootKey();
    this._publicKeyObject = createPublicKey(this._rootKey.publicKeyPem);
    this._privateKeyObject = createPrivateKey(this._rootKey.privateKeyPem);
    this._publicKeyFingerprint = createHash("sha256")
      .update(this._rootKey.publicKeyPem)
      .digest("hex")
      .slice(0, 16);
    this._actorsPersister = new CoalescedJsonPersister(
      this.actorsPath,
      () => ({
        version: "omos.actors/v1",
        publicKeyFingerprint: this._publicKeyFingerprint,
        updatedAt: new Date(this.now()).toISOString(),
        actors: [...this.actors.values()],
      }),
      { debounceMs: persistDebounceMs },
    );
    this._invitesPersister = new CoalescedJsonPersister(
      this.invitesPath,
      () => {
        const nowMs = this.now();
        const serialized = {};
        for (const [jti, meta] of this.consumedInvites.entries()) {
          if (Number.isFinite(meta?.exp) && meta.exp + 7 * 86_400_000 < nowMs) {
            this.consumedInvites.delete(jti);
            continue;
          }
          serialized[jti] = meta;
        }
        return {
          version: "omos.consumed-invites/v1",
          updatedAt: new Date(nowMs).toISOString(),
          consumed: serialized,
        };
      },
      { debounceMs: persistDebounceMs },
    );
    this._pairCodesPersister = new CoalescedJsonPersister(
      this.pairCodesPath,
      () => {
        const nowMs = this.now();
        const serialized = {};
        for (const [code, meta] of this.channelPairCodes.entries()) {
          const expiresAtMs = Number.isFinite(meta?.expiresAtMs)
            ? meta.expiresAtMs
            : Date.parse(meta?.expiresAt || "");
          if (
            Number.isFinite(expiresAtMs) &&
            expiresAtMs + PAIR_CODE_PRUNE_MS < nowMs
          ) {
            this.channelPairCodes.delete(code);
            continue;
          }
          serialized[code] = meta;
        }
        return {
          version: "omos.channel-pair-codes/v1",
          updatedAt: new Date(nowMs).toISOString(),
          codes: serialized,
        };
      },
      { debounceMs: persistDebounceMs },
    );
    const explicitInviteSecret =
      typeof inviteSigningSecret === "string" && inviteSigningSecret.trim()
        ? inviteSigningSecret.trim()
        : typeof env?.OMOS_INVITE_SECRET === "string" &&
            env.OMOS_INVITE_SECRET.trim()
          ? env.OMOS_INVITE_SECRET.trim()
          : null;
    this._inviteSigningSecret = explicitInviteSecret
      ? createHash("sha256")
          .update("omos.actor-invite/v1\n" + explicitInviteSecret)
          .digest()
      : createHash("sha256")
          .update("omos.actor-invite/v1\n" + this._rootKey.privateKeyPem)
          .digest();
    this._loadActors();
    this._loadConsumedInvites();
    this._loadChannelPairCodes();
  }

  _reindexActorChannels(record) {
    if (!record?.actorId) return;
    const prevKeys = this._actorChannelKeys.get(record.actorId);
    if (prevKeys) {
      for (const k of prevKeys) {
        if (this._channelIndex.get(k) === record.actorId) {
          this._channelIndex.delete(k);
        }
      }
      this._actorChannelKeys.delete(record.actorId);
    }
    if (record.status === "revoked") return;
    const nextKeys = new Set();
    const addKey = (key, val) => {
      if (!key || !val) return;
      const compound = `${key}:${val}`;
      nextKeys.add(compound);
      this._channelIndex.set(compound, record.actorId);
    };
    const ch = record.channels && typeof record.channels === "object" ? record.channels : {};
    for (const [key, val] of Object.entries(ch)) {
      if (val) addKey(key, val);
    }
    if (Array.isArray(record.channelBindings)) {
      for (const b of record.channelBindings) {
        const key = CHANNEL_KEY_MAP[String(b?.channel || "").toLowerCase()];
        if (key && b?.externalId) addKey(key, b.externalId);
      }
    }
    if (nextKeys.size > 0) {
      this._actorChannelKeys.set(record.actorId, nextKeys);
    }
  }

  flushSync() {
    this._actorsPersister.flushSync();
    this._invitesPersister.flushSync();
    this._pairCodesPersister.flushSync();
  }

  async flush() {
    await Promise.all([
      this._actorsPersister.flush(),
      this._invitesPersister.flush(),
      this._pairCodesPersister.flush(),
    ]);
  }

  close() {
    this.flushSync();
  }

  _loadOrCreateRootKey() {
    if (fs.existsSync(this.keyPath)) {
      const parsed = JSON.parse(fs.readFileSync(this.keyPath, "utf8"));
      if (
        typeof parsed?.publicKeyPem === "string" &&
        typeof parsed?.privateKeyPem === "string"
      ) {
        return parsed;
      }
    }
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.stateDir, 0o700);
    } catch {}
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const keyRecord = {
      version: "omos.company-root-key/v1",
      algorithm: "ed25519",
      publicKeyPem: publicKey,
      privateKeyPem: privateKey,
      createdAt: new Date(this.now()).toISOString(),
    };
    writeJsonAtomic(this.keyPath, keyRecord);
    return keyRecord;
  }

  _loadActors() {
    if (!fs.existsSync(this.actorsPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.actorsPath, "utf8"));
      const list = Array.isArray(parsed?.actors) ? parsed.actors : [];
      for (const actor of list) {
        if (actor && typeof actor.actorId === "string" && actor.actorId) {
          actor.fleetRole = normalizeFleetRole(actor.fleetRole, {
            fallback: "member",
          });
          actor.channels = sanitizeChannels(
            actor.channels,
            actor.status === "revoked" ? null : actor.email,
          );
          actor.channelBindings =
            actor.status === "revoked"
              ? []
              : normalizeChannelBindingsList(actor);
          actor.revokedChannelBindings = Array.isArray(
            actor.revokedChannelBindings,
          )
            ? actor.revokedChannelBindings
            : null;
          actor.schedule = {
            ...DEFAULT_ACTOR_SCHEDULE,
            ...(actor.schedule || {}),
          };
          actor.lastActivityAt =
            actor.lastActivityAt || actor.updatedAt || actor.createdAt;
          if (typeof actor.lastActivityAtMs !== "number") {
            const parsedMs = Date.parse(actor.lastActivityAt);
            if (Number.isFinite(parsedMs)) {
              actor.lastActivityAtMs = parsedMs;
            }
          }
          this.actors.set(actor.actorId, actor);
          this._reindexActorChannels(actor);
        }
      }
    } catch {}
  }

  _persistActors({ immediate = false } = {}) {
    this._actorsPersister.schedule({
      immediate,
      recordCount: this.actors.size,
    });
  }

  _loadConsumedInvites() {
    if (!fs.existsSync(this.invitesPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.invitesPath, "utf8"));
      const consumed =
        parsed?.consumed && typeof parsed.consumed === "object"
          ? parsed.consumed
          : {};
      const nowMs = this.now();
      for (const [jti, meta] of Object.entries(consumed)) {
        if (!jti || !meta || typeof meta !== "object") continue;
        if (Number.isFinite(meta.exp) && meta.exp + 7 * 86_400_000 < nowMs) {
          continue;
        }
        this.consumedInvites.set(jti, meta);
      }
    } catch {}
  }

  _persistConsumedInvites({ immediate = false } = {}) {
    this._invitesPersister.schedule({
      immediate,
      recordCount: this.consumedInvites.size,
    });
  }

  _loadChannelPairCodes() {
    if (!fs.existsSync(this.pairCodesPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.pairCodesPath, "utf8"));
      const codes =
        parsed?.codes && typeof parsed.codes === "object" ? parsed.codes : {};
      const nowMs = this.now();
      for (const [code, meta] of Object.entries(codes)) {
        if (!code || !meta || typeof meta !== "object") continue;
        const expiresAtMs = Number.isFinite(meta.expiresAtMs)
          ? meta.expiresAtMs
          : Date.parse(meta.expiresAt || "");
        if (
          Number.isFinite(expiresAtMs) &&
          expiresAtMs + PAIR_CODE_PRUNE_MS < nowMs
        ) {
          continue;
        }
        const normalizedCode = normalizePairCode(code);
        if (!normalizedCode) continue;
        this.channelPairCodes.set(normalizedCode, {
          ...meta,
          code: normalizedCode,
          expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : 0,
        });
      }
    } catch {}
  }

  _persistChannelPairCodes({ immediate = false } = {}) {
    this._pairCodesPersister.schedule({
      immediate,
      recordCount: this.channelPairCodes.size,
    });
  }

  _assertChannelsAvailable(actorId, candidateChannels) {
    for (const [key, value] of Object.entries(candidateChannels)) {
      if (!value) continue;
      const existingActorId = this._channelIndex.get(`${key}:${value}`);
      if (existingActorId && existingActorId !== actorId) {
        const existing = this.actors.get(existingActorId);
        if (existing && existing.status !== "revoked") {
          throw httpError(
            409,
            `Channel ${key}="${value}" is already bound to active actor "${existing.actorId}"`,
            "ChannelAlreadyBound",
          );
        }
      }
    }
  }

  publicKeyPem() {
    return this._rootKey.publicKeyPem;
  }

  publicKeyFingerprint() {
    return this._publicKeyFingerprint;
  }

  signGrant(grant) {
    const payload = Buffer.from(canonicalJson(grant), "utf8");
    return cryptoSign(null, payload, this._privateKeyObject).toString("base64");
  }

  verifyGrant(grant, signature) {
    if (!grant || typeof grant !== "object" || typeof signature !== "string" || !signature.trim()) {
      return { valid: false, reason: "invalid_grant_payload" };
    }
    let signatureOk = false;
    try {
      const payload = Buffer.from(canonicalJson(grant), "utf8");
      const sigBytes = Buffer.from(signature, "base64");
      signatureOk =
        sigBytes.length > 0 &&
        cryptoVerify(null, payload, this._publicKeyObject, sigBytes);
    } catch {
      signatureOk = false;
    }
    if (!signatureOk) {
      return { valid: false, reason: "invalid_signature" };
    }
    const actor = this.actors.get(grant.actorId);
    if (!actor) {
      return { valid: false, reason: "actor_not_found" };
    }
    if (actor.status === "revoked") {
      return { valid: false, reason: "actor_revoked" };
    }
    if (grant.grantEpoch !== actor.grantEpoch) {
      return {
        valid: false,
        reason: "grant_epoch_superseded",
        activeGrantEpoch: actor.grantEpoch,
      };
    }
    return {
      valid: true,
      reason: "ok",
      actorId: actor.actorId,
      role: grant.role,
      fleetRole: actor.fleetRole || "member",
      grantEpoch: grant.grantEpoch,
    };
  }

  buildScopedBundle(grant, companyCatalog = null) {
    return buildScopedBundle(grant, companyCatalog);
  }

  async mintActor({
    actorId,
    name,
    email = null,
    role,
    fleetRole = "member",
    capabilities = [],
    trustTier = "private",
    spendQuotaUsd = null,
    tokenBudget = null,
    requireHumanApproval = true,
    channels = null,
    schedule = null,
    companyCatalog = null,
    eagerSandbox = false,
  }) {
    if (typeof actorId !== "string" || !ACTOR_ID_RE.test(actorId)) {
      throw httpError(
        400,
        "Invalid actorId: must match /^[a-z0-9][a-z0-9._-]{1,62}$/",
        "InvalidActorId",
      );
    }
    if (this.actors.has(actorId)) {
      throw httpError(
        409,
        `Actor "${actorId}" already exists`,
        "ActorAlreadyExists",
      );
    }
    if (typeof name !== "string" || !name.trim()) {
      throw httpError(400, "name is required", "InvalidActorName");
    }
    if (typeof role !== "string" || !role.trim()) {
      throw httpError(400, "role is required", "InvalidActorRole");
    }
    const normalizedFleetRole = normalizeFleetRole(fleetRole, { strict: true });
    const { trustTier: normalizedTier } = resolveSandboxTemplate(trustTier);
    const normalizedCapabilities = normalizeCapabilities(capabilities);
    const normalizedSpendQuota = normalizeOptionalQuota(
      spendQuotaUsd,
      "spendQuotaUsd",
    );
    const normalizedTokenBudget = normalizeOptionalQuota(
      tokenBudget,
      "tokenBudget",
      { integer: true },
    );
    const normalizedSchedule = normalizeSchedule(schedule, DEFAULT_ACTOR_SCHEDULE);

    const cleanEmail =
      typeof email === "string" && email.trim() ? email.trim() : null;
    const rawChannels = channels && typeof channels === "object" ? channels : {};
    const whatsappVal = normalizeChannelValue(
      "whatsappId",
      rawChannels.whatsappId ?? null,
    );
    const normalizedChannels = {
      telegramId: normalizeChannelValue("telegramId", rawChannels.telegramId ?? null),
      slackId: normalizeChannelValue("slackId", rawChannels.slackId ?? null),
      email: normalizeChannelValue(
        "email",
        rawChannels.email !== undefined ? rawChannels.email : cleanEmail,
      ),
      ...(whatsappVal ? { whatsappId: whatsappVal } : {}),
    };
    this._assertChannelsAvailable(actorId, normalizedChannels);

    const nowMs = this.now();
    const issuedAt = new Date(nowMs).toISOString();

    const grant = {
      version: GRANT_VERSION,
      actorId,
      name: name.trim(),
      role: role.trim(),
      fleetRole: normalizedFleetRole,
      trustTier: normalizedTier,
      capabilities: normalizedCapabilities,
      requireHumanApproval: Boolean(requireHumanApproval),
      spendQuotaUsd: normalizedSpendQuota,
      tokenBudget: normalizedTokenBudget,
      grantEpoch: 1,
      issuedAt,
    };

    const signature = this.signGrant(grant);
    const bundle = this.buildScopedBundle(grant, companyCatalog);
    const pvcName = `actor-fossil-${actorId}`;
    const sandboxContractId = `actor:${actorId}`;
    const shouldClaimSandbox =
      eagerSandbox === true || this.env?.OMOS_EAGER_SANDBOX_MINT === "1";
    const sandbox = shouldClaimSandbox
      ? await this.sandboxDispatcher.claimSandbox({
          contractId: sandboxContractId,
          branch: "main",
          actorId,
          trustTier: normalizedTier,
          generation: 1,
          pvcName,
        })
      : null;

    const record = {
      actorId,
      name: grant.name,
      email: cleanEmail || normalizedChannels.email,
      role: grant.role,
      fleetRole: normalizedFleetRole,
      trustTier: grant.trustTier,
      capabilities: [...grant.capabilities],
      spendQuotaUsd: grant.spendQuotaUsd,
      tokenBudget: grant.tokenBudget,
      requireHumanApproval: grant.requireHumanApproval,
      channels: normalizedChannels,
      channelBindings: normalizeChannelBindingsList({
        status: "active",
        channels: normalizedChannels,
        createdAt: issuedAt,
        updatedAt: issuedAt,
      }),
      revokedChannels: null,
      revokedChannelBindings: null,
      schedule: normalizedSchedule,
      lastActivityAt: issuedAt,
      lastActivityAtMs: nowMs,
      lastActivitySource: "mint",
      status: "active",
      grantEpoch: 1,
      pvcName,
      sandboxContractId,
      sandboxClaimName: sandbox?.claimName || null,
      grant,
      signature,
      bundle,
      publicKeyFingerprint: this._publicKeyFingerprint,
      createdAt: issuedAt,
      updatedAt: issuedAt,
      onboardedAt: null,
      revokedAt: null,
    };

    this.actors.set(actorId, record);
    this._reindexActorChannels(record);
    this._persistActors();

    let promotionConfig = null;
    if (this.onMint) {
      try {
        promotionConfig = await this.onMint({
          actorId,
          name: grant.name,
          role: grant.role,
          fleetRole: normalizedFleetRole,
        });
      } catch {
        // Best-effort company promotion provisioning never blocks actor minting.
      }
    }

    return {
      actor: sanitizeActorRecord(record),
      grant,
      signature,
      bundle,
      sandbox,
      ...(promotionConfig ? { promotionConfig } : {}),
      publicKeyPem: this.publicKeyPem(),
      publicKeyFingerprint: this._publicKeyFingerprint,
    };
  }

  async ensureActorSandbox(actorId) {
    const cleanActorId = String(actorId || "").trim();
    const actor = this.actors.get(cleanActorId);
    if (!actor) {
      throw httpError(404, `Actor "${actorId}" not found`, "ActorNotFound");
    }
    if (actor.status !== "active") {
      throw httpError(
        409,
        `Actor "${actor.actorId}" is ${actor.status} and cannot provision a sandbox`,
        actor.status === "revoked" ? "ActorRevoked" : "ActorInactive",
      );
    }
    const existingLease =
      typeof this.sandboxDispatcher.getLease === "function"
        ? this.sandboxDispatcher.getLease(actor.sandboxContractId)
        : null;
    if (
      actor.sandboxClaimName &&
      existingLease &&
      existingLease.status !== "released"
    ) {
      return {
        alreadyProvisioned: true,
        actor: sanitizeActorRecord(actor),
        sandbox: existingLease,
      };
    }
    if (this._ensuringSandboxes.has(cleanActorId)) {
      return this._ensuringSandboxes.get(cleanActorId);
    }
    const pending = (async () => {
      const sandbox = await this.sandboxDispatcher.claimSandbox({
        contractId: actor.sandboxContractId,
        branch: "main",
        actorId: actor.actorId,
        trustTier: actor.trustTier,
        generation: 1,
        pvcName: actor.pvcName,
      });
      actor.sandboxClaimName = sandbox.claimName;
      actor.updatedAt = new Date(this.now()).toISOString();
      this._persistActors();
      return {
        alreadyProvisioned: false,
        actor: sanitizeActorRecord(actor),
        sandbox,
      };
    })().finally(() => {
      this._ensuringSandboxes.delete(cleanActorId);
    });
    this._ensuringSandboxes.set(cleanActorId, pending);
    return pending;
  }

  async updateActorRole(
    actorId,
    {
      role,
      fleetRole,
      capabilities,
      trustTier,
      spendQuotaUsd,
      tokenBudget,
      requireHumanApproval,
      companyCatalog = null,
    } = {},
  ) {
    const actor = this.actors.get(String(actorId || "").trim());
    if (!actor) {
      throw httpError(404, `Actor "${actorId}" not found`, "ActorNotFound");
    }
    if (actor.status === "revoked") {
      throw httpError(
        409,
        `Actor "${actor.actorId}" is revoked and cannot be updated`,
        "ActorRevoked",
      );
    }
    const nextRole =
      role !== undefined
        ? typeof role === "string" && role.trim()
          ? role.trim()
          : (() => {
              throw httpError(400, "role must be a non-empty string", "InvalidActorRole");
            })()
        : actor.role;
    const nextFleetRole =
      fleetRole !== undefined
        ? normalizeFleetRole(fleetRole, { strict: true })
        : actor.fleetRole || "member";
    const nextCapabilities =
      capabilities !== undefined
        ? normalizeCapabilities(capabilities)
        : [...actor.capabilities];
    const nextTier =
      trustTier !== undefined
        ? resolveSandboxTemplate(trustTier).trustTier
        : actor.trustTier;
    const nextSpendQuota =
      spendQuotaUsd !== undefined
        ? normalizeOptionalQuota(spendQuotaUsd, "spendQuotaUsd")
        : actor.spendQuotaUsd;
    const nextTokenBudget =
      tokenBudget !== undefined
        ? normalizeOptionalQuota(tokenBudget, "tokenBudget", { integer: true })
        : actor.tokenBudget;
    const nextRequireApproval =
      requireHumanApproval !== undefined
        ? Boolean(requireHumanApproval)
        : actor.requireHumanApproval;

    const nextEpoch = actor.grantEpoch + 1;
    const issuedAt = new Date(this.now()).toISOString();

    const grant = {
      version: GRANT_VERSION,
      actorId: actor.actorId,
      name: actor.name,
      role: nextRole,
      fleetRole: nextFleetRole,
      trustTier: nextTier,
      capabilities: nextCapabilities,
      requireHumanApproval: nextRequireApproval,
      spendQuotaUsd: nextSpendQuota,
      tokenBudget: nextTokenBudget,
      grantEpoch: nextEpoch,
      issuedAt,
    };

    const signature = this.signGrant(grant);
    const bundle = this.buildScopedBundle(grant, companyCatalog);

    // Day-2 update preserves pvcName and local workspace untouched.
    actor.role = nextRole;
    actor.fleetRole = nextFleetRole;
    actor.trustTier = nextTier;
    actor.capabilities = [...nextCapabilities];
    actor.spendQuotaUsd = nextSpendQuota;
    actor.tokenBudget = nextTokenBudget;
    actor.requireHumanApproval = nextRequireApproval;
    actor.grantEpoch = nextEpoch;
    actor.grant = grant;
    actor.signature = signature;
    actor.bundle = bundle;
    actor.updatedAt = issuedAt;

    this._persistActors();

    return {
      actor: sanitizeActorRecord(actor),
      grant,
      signature,
      bundle,
      publicKeyFingerprint: this._publicKeyFingerprint,
    };
  }

  bindChannels(actorId, { telegramId, whatsappId, slackId, email } = {}) {
    const actor = this.actors.get(String(actorId || "").trim());
    if (!actor) {
      throw httpError(404, `Actor "${actorId}" not found`, "ActorNotFound");
    }
    if (actor.status === "revoked") {
      throw httpError(
        409,
        `Actor "${actor.actorId}" is revoked and cannot bind channels`,
        "ActorRevoked",
      );
    }
    const current = sanitizeChannels(actor.channels, actor.email);
    const nextWhatsapp =
      whatsappId !== undefined
        ? normalizeChannelValue("whatsappId", whatsappId)
        : current.whatsappId ?? null;
    const next = {
      telegramId:
        telegramId !== undefined
          ? normalizeChannelValue("telegramId", telegramId)
          : current.telegramId,
      slackId:
        slackId !== undefined
          ? normalizeChannelValue("slackId", slackId)
          : current.slackId,
      email:
        email !== undefined
          ? normalizeChannelValue("email", email)
          : current.email,
      ...(nextWhatsapp ? { whatsappId: nextWhatsapp } : {}),
    };
    this._assertChannelsAvailable(actor.actorId, next);

    const nowIso = new Date(this.now()).toISOString();
    let nextBindings = normalizeChannelBindingsList(actor);
    const syncChannelBinding = (channelName, provided, nextVal) => {
      if (provided === undefined) return;
      const existing = nextBindings.find(
        (b) => b.channel === channelName && b.externalId === nextVal,
      );
      nextBindings = nextBindings.filter((b) => b.channel !== channelName);
      if (nextVal) {
        nextBindings.push(
          existing || {
            channel: channelName,
            externalId: nextVal,
            displayName: "",
            boundAt: nowIso,
          },
        );
      }
    };
    syncChannelBinding("telegram", telegramId, next.telegramId);
    syncChannelBinding("whatsapp", whatsappId, nextWhatsapp);
    syncChannelBinding("slack", slackId, next.slackId);

    actor.channels = next;
    actor.channelBindings = nextBindings;
    if (email !== undefined) {
      actor.email = next.email;
    }
    actor.updatedAt = nowIso;
    this._reindexActorChannels(actor);
    this._persistActors();

    return {
      actor: sanitizeActorRecord(actor),
      channels: { ...actor.channels },
    };
  }

  findActorByChannel(channelType, externalId, { includeRevoked = false } = {}) {
    const key = resolveChannelKey(channelType);
    const channelName = CHANNEL_KEY_TO_NAME[key] || null;
    const normalized = normalizeChannelValue(key, externalId);
    if (!normalized) return null;

    // O(1) lookup for active actors.
    const indexedActorId = this._channelIndex.get(`${key}:${normalized}`);
    if (indexedActorId) {
      const actor = this.actors.get(indexedActorId);
      if (actor && actor.status !== "revoked") {
        return sanitizeActorRecord(actor);
      }
    }

    if (includeRevoked) {
      let latestRevoked = null;
      for (const actor of this.actors.values()) {
        if (actor.status !== "revoked") continue;
        const matchesRevokedPrimary =
          actor.revokedChannels?.[key] === normalized;
        const matchesRevokedBinding =
          Boolean(channelName && PAIRABLE_CHANNEL_SET.has(channelName)) &&
          Array.isArray(actor.revokedChannelBindings) &&
          actor.revokedChannelBindings.some(
            (b) => b.channel === channelName && b.externalId === normalized,
          );
        if (matchesRevokedPrimary || matchesRevokedBinding) {
          if (
            !latestRevoked ||
            String(actor.revokedAt || "") > String(latestRevoked.revokedAt || "")
          ) {
            latestRevoked = actor;
          }
        }
      }
      if (latestRevoked) {
        return sanitizeActorRecord(latestRevoked);
      }
    }

    return null;
  }

  createChannelPairCode(
    actorId,
    {
      channel,
      ttlSeconds = 600,
      telegramBotUsername = null,
      whatsappNumber = null,
    } = {},
  ) {
    const cleanChannel = normalizePairChannel(channel);
    const cleanActorId = String(actorId || "").trim();
    const actor = this.actors.get(cleanActorId);
    if (!actor) {
      throw httpError(404, `Actor "${actorId}" not found`, "ActorNotFound");
    }
    if (actor.status !== "active") {
      throw httpError(
        409,
        `Actor "${actor.actorId}" is ${actor.status} and cannot create a channel pairing code`,
        actor.status === "revoked" ? "ActorRevoked" : "ActorInactive",
      );
    }
    const parsedTtl =
      ttlSeconds === undefined || ttlSeconds === null || ttlSeconds === ""
        ? 600
        : Number(ttlSeconds);
    if (!Number.isFinite(parsedTtl) || parsedTtl <= 0) {
      throw httpError(
        400,
        "ttlSeconds must be a positive number",
        "InvalidPairTtl",
      );
    }

    let code = generatePairCode(8);
    let attempts = 0;
    while (this.channelPairCodes.has(code) && attempts < 16) {
      code = generatePairCode(8);
      attempts += 1;
    }

    const nowMs = this.now();
    const expiresAtMs = nowMs + Math.floor(parsedTtl * 1000);
    const expiresAt = new Date(expiresAtMs).toISOString();
    this.channelPairCodes.set(code, {
      code,
      channel: cleanChannel,
      actorId: actor.actorId,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt,
      expiresAtMs,
      consumedAt: null,
      consumedByExternalId: null,
    });
    this._persistChannelPairCodes();

    let deepLink = null;
    if (cleanChannel === "telegram") {
      const cleanBot =
        typeof telegramBotUsername === "string"
          ? telegramBotUsername.trim().replace(/^@+/, "")
          : "";
      if (cleanBot) {
        deepLink = `https://t.me/${cleanBot}?start=pair_${code}`;
      }
    } else if (cleanChannel === "whatsapp") {
      const digits =
        typeof whatsappNumber === "string" || typeof whatsappNumber === "number"
          ? String(whatsappNumber).replace(/\D+/g, "")
          : "";
      if (digits) {
        deepLink = `https://wa.me/${digits}?text=${encodeURIComponent(`PAIR ${code}`)}`;
      }
    }

    return {
      code,
      channel: cleanChannel,
      actorId: actor.actorId,
      actorName: actor.name,
      expiresAt,
      ttlSeconds: parsedTtl,
      deepLink,
      fallbackCommand:
        cleanChannel === "telegram" ? `/pair ${code}` : `PAIR ${code}`,
    };
  }

  redeemChannelPairCode({ code, channel, externalId, displayName = "" } = {}) {
    const cleanChannel = normalizePairChannel(channel);
    const normalizedCode = normalizePairCode(code);
    if (!normalizedCode) {
      throw httpError(400, "Pairing code is required", "InvalidPairCode");
    }
    const cleanExternalId =
      externalId !== undefined && externalId !== null
        ? String(externalId).trim()
        : "";
    if (!cleanExternalId) {
      throw httpError(400, "externalId is required", "InvalidExternalId");
    }

    const pairRecord = this.channelPairCodes.get(normalizedCode);
    if (!pairRecord) {
      throw httpError(
        400,
        "Pairing code is invalid or expired",
        "PairCodeInvalid",
      );
    }
    if (pairRecord.channel !== cleanChannel) {
      throw httpError(
        400,
        `Pairing code was issued for ${pairRecord.channel}, not ${cleanChannel}`,
        "PairCodeChannelMismatch",
      );
    }
    if (pairRecord.consumedAt) {
      throw httpError(
        410,
        "Pairing code has already been used",
        "PairCodeAlreadyUsed",
      );
    }
    const nowMs = this.now();
    if (nowMs >= pairRecord.expiresAtMs) {
      throw httpError(410, "Pairing code has expired", "PairCodeExpired");
    }

    const actor = this.actors.get(pairRecord.actorId);
    if (!actor) {
      throw httpError(
        404,
        `Actor "${pairRecord.actorId}" not found`,
        "ActorNotFound",
      );
    }
    if (actor.status !== "active") {
      throw httpError(
        409,
        `Actor "${actor.actorId}" is ${actor.status} and cannot pair channels`,
        actor.status === "revoked" ? "ActorRevoked" : "ActorInactive",
      );
    }

    // Cross-actor hijacking guard: O(1) check via active channel index.
    const channelKey = resolveChannelKey(cleanChannel);
    const existingOwnerId = this._channelIndex.get(
      `${channelKey}:${cleanExternalId}`,
    );
    if (existingOwnerId && existingOwnerId !== actor.actorId) {
      const existing = this.actors.get(existingOwnerId);
      if (existing && existing.status === "active") {
        throw httpError(
          409,
          "This channel account is already paired to another active workspace. Disconnect it first.",
          "ChannelAlreadyBound",
        );
      }
    }

    const nowIso = new Date(nowMs).toISOString();
    const binding = {
      channel: cleanChannel,
      externalId: cleanExternalId,
      displayName: String(displayName || "").trim(),
      boundAt: nowIso,
    };

    const currentBindings = normalizeChannelBindingsList(actor);
    const nextBindings = currentBindings.filter(
      (b) => !(b.channel === cleanChannel && b.externalId === cleanExternalId),
    );
    nextBindings.push(binding);

    actor.channelBindings = nextBindings;
    actor.channels = sanitizeChannels(
      {
        ...(actor.channels || {}),
        [channelKey]: cleanExternalId,
      },
      actor.email,
    );
    actor.updatedAt = nowIso;
    this._reindexActorChannels(actor);
    this._persistActors();

    pairRecord.consumedAt = nowIso;
    pairRecord.consumedByExternalId = cleanExternalId;
    this._persistChannelPairCodes();

    return {
      ok: true,
      actor: sanitizeActorRecord(actor),
      binding,
    };
  }

  listActorChannels(actorId) {
    const cleanActorId = String(actorId || "").trim();
    if (!cleanActorId) return [];
    const actor = this.actors.get(cleanActorId);
    if (!actor || actor.status === "revoked") return [];
    return normalizeChannelBindingsList(actor);
  }

  unbindActorChannel(actorId, { channel, externalId = null } = {}) {
    const cleanChannel = normalizePairChannel(channel);
    const cleanActorId = String(actorId || "").trim();
    const actor = this.actors.get(cleanActorId);
    if (!actor) {
      throw httpError(404, `Actor "${actorId}" not found`, "ActorNotFound");
    }
    if (actor.status === "revoked") {
      throw httpError(
        409,
        `Actor "${actor.actorId}" is revoked`,
        "ActorRevoked",
      );
    }
    const cleanExternalId =
      externalId !== undefined &&
      externalId !== null &&
      String(externalId).trim()
        ? String(externalId).trim()
        : null;

    const currentBindings = normalizeChannelBindingsList(actor);
    const nextBindings = currentBindings.filter((b) => {
      if (b.channel !== cleanChannel) return true;
      if (cleanExternalId !== null) return b.externalId !== cleanExternalId;
      return false;
    });

    const channelKey = resolveChannelKey(cleanChannel);
    const remainingForChannel = nextBindings.filter(
      (b) => b.channel === cleanChannel,
    );
    const nextPrimaryVal =
      remainingForChannel.length > 0
        ? remainingForChannel[remainingForChannel.length - 1].externalId
        : null;

    actor.channelBindings = nextBindings;
    actor.channels = sanitizeChannels(
      {
        ...(actor.channels || {}),
        [channelKey]: nextPrimaryVal,
      },
      actor.email,
    );
    actor.updatedAt = new Date(this.now()).toISOString();
    this._reindexActorChannels(actor);
    this._persistActors();

    return {
      ok: true,
      actorId: actor.actorId,
      bindings: this.listActorChannels(actor.actorId),
    };
  }

  updateSchedule(actorId, schedule = {}) {
    const actor = this.actors.get(String(actorId || "").trim());
    if (!actor) {
      throw httpError(404, `Actor "${actorId}" not found`, "ActorNotFound");
    }
    if (actor.status === "revoked") {
      throw httpError(
        409,
        `Actor "${actor.actorId}" is revoked and cannot update schedule`,
        "ActorRevoked",
      );
    }
    actor.schedule = normalizeSchedule(schedule, actor.schedule);
    actor.updatedAt = new Date(this.now()).toISOString();
    this._persistActors();

    return {
      actor: sanitizeActorRecord(actor),
      schedule: { ...actor.schedule },
    };
  }

  recordActivity(actorId, { source = "web", at = undefined } = {}) {
    const actor = this.actors.get(String(actorId || "").trim());
    if (!actor) {
      throw httpError(404, `Actor "${actorId}" not found`, "ActorNotFound");
    }
    if (actor.status === "revoked") {
      throw httpError(
        409,
        `Actor "${actor.actorId}" is revoked`,
        "ActorRevoked",
      );
    }
    if (typeof source !== "string" || !source.trim()) {
      throw httpError(400, "activity source must be a non-empty string", "InvalidActivitySource");
    }
    const normalizedSource = source.trim().toLowerCase();
    const atMs = parseTimestampMs(at, this.now());
    const bumped = ACTIVE_ACTIVITY_SOURCE_SET.has(normalizedSource);

    if (bumped) {
      const currentMs = getLastActivityMs(actor);
      if (atMs >= currentMs) {
        actor.lastActivityAtMs = atMs;
        actor.lastActivityAt = new Date(atMs).toISOString();
        actor.lastActivitySource = normalizedSource;
        actor.updatedAt = new Date(this.now()).toISOString();
        this._persistActors();
      }
    }

    return {
      actorId: actor.actorId,
      bumped,
      source: normalizedSource,
      lastActivityAt: actor.lastActivityAt,
      autostopDeadlineAt: computeAutostopDeadlineIso(actor),
    };
  }

  findIdleActors(now = this.now()) {
    const nowMs = parseTimestampMs(now, this.now());
    const idle = [];
    for (const actor of this.actors.values()) {
      if (actor.status !== "active") continue;
      const mins = actor.schedule?.autostopMinutes;
      if (mins === null || mins === undefined) continue;
      const lastMs = getLastActivityMs(actor);
      const deadlineMs = lastMs + mins * 60_000;
      if (deadlineMs <= nowMs) {
        idle.push({
          ...sanitizeActorRecord(actor),
          idleMinutes: Math.floor((nowMs - lastMs) / 60_000),
          autostopDeadlineAt: new Date(deadlineMs).toISOString(),
        });
      }
    }
    return idle;
  }

  findDormantActors(now = this.now()) {
    const nowMs = parseTimestampMs(now, this.now());
    const dormant = [];
    for (const actor of this.actors.values()) {
      if (actor.status !== "active") continue;
      const days = actor.schedule?.dormancyDays;
      if (days === null || days === undefined) continue;
      const lastMs = getLastActivityMs(actor);
      const deadlineMs = lastMs + days * 86_400_000;
      if (deadlineMs <= nowMs) {
        dormant.push({
          ...sanitizeActorRecord(actor),
          inactiveDays: Math.floor((nowMs - lastMs) / 86_400_000),
          dormancyDeadlineAt: new Date(deadlineMs).toISOString(),
        });
      }
    }
    return dormant;
  }

  async revokeActor(
    actorId,
    { reason = "offboarded", callerActorId = null } = {},
  ) {
    const actor = this.actors.get(String(actorId || "").trim());
    if (!actor) {
      throw httpError(404, `Actor "${actorId}" not found`, "ActorNotFound");
    }
    const cleanCallerId =
      typeof callerActorId === "string" ? callerActorId.trim() : "";
    if (cleanCallerId && cleanCallerId === actor.actorId) {
      throw httpError(
        409,
        "You cannot offboard your own account.",
        "SelfOffboardForbidden",
      );
    }
    if (actor.status === "active" && actor.fleetRole === "owner") {
      let activeOwnerCount = 0;
      for (const candidate of this.actors.values()) {
        if (candidate.status === "active" && candidate.fleetRole === "owner") {
          activeOwnerCount += 1;
        }
      }
      if (activeOwnerCount <= 1) {
        throw httpError(
          409,
          "Cannot revoke the last active workspace owner. Promote another owner first.",
          "LastActiveOwnerProtected",
        );
      }
    }
    const revokedAt = new Date(this.now()).toISOString();
    const revokedChannels = sanitizeChannels(actor.channels, actor.email);
    const revokedChannelBindings = normalizeChannelBindingsList(actor);

    actor.status = "revoked";
    actor.grantEpoch += 1;
    actor.revokedAt = revokedAt;
    actor.revocationReason = String(reason || "offboarded");
    actor.revokedChannels = revokedChannels;
    actor.revokedChannelBindings = revokedChannelBindings;
    actor.channels = { telegramId: null, slackId: null, email: null };
    actor.channelBindings = [];
    actor.updatedAt = revokedAt;
    this._reindexActorChannels(actor);
    // Persist revocation immediately BEFORE network sandbox teardown or webhooks
    // so verifyGrant(), verifyAppTicket(), and findActorByChannel() reject instantly.
    this._persistActors({ immediate: true });

    const sandboxReleased = await this.sandboxDispatcher.releaseSandbox(
      actor.sandboxContractId,
    );
    actor.sandboxClaimName = null;
    this._persistActors({ immediate: true });

    const revokeEvent = {
      event: "actor.revoked",
      actorId: actor.actorId,
      grantEpoch: actor.grantEpoch,
      channels: revokedChannels,
      reason: actor.revocationReason,
      revokedAt,
    };

    const notifications = {
      callbackInvoked: false,
      webhookSent: false,
      errors: [],
    };

    if (this.onRevoke) {
      try {
        await this.onRevoke(revokeEvent);
        notifications.callbackInvoked = true;
      } catch (err) {
        notifications.errors.push(`onRevoke: ${err?.message || String(err)}`);
      }
    }

    if (this.offboardWebhookUrl && typeof this.fetchImpl === "function") {
      try {
        const res = await this.fetchImpl(this.offboardWebhookUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-omos-event": "actor.revoked",
          },
          body: JSON.stringify(revokeEvent),
          ...(typeof AbortSignal?.timeout === "function"
            ? { signal: AbortSignal.timeout(2000) }
            : {}),
        });
        if (!res?.ok) {
          notifications.errors.push(
            `webhook: HTTP ${res?.status ?? "unknown"}`,
          );
        } else {
          notifications.webhookSent = true;
        }
      } catch (err) {
        notifications.errors.push(`webhook: ${err?.message || String(err)}`);
      }
    }

    return {
      actor: sanitizeActorRecord(actor),
      revoked: true,
      sandboxReleased,
      revokeEvent,
      notifications,
    };
  }

  createInviteToken(actorId, { ttlSeconds = 86400, publicOrigin = null } = {}) {
    const cleanActorId = String(actorId || "").trim();
    const actor = this.actors.get(cleanActorId);
    if (!actor) {
      throw httpError(404, `Actor "${actorId}" not found`, "ActorNotFound");
    }
    if (actor.status !== "active") {
      throw httpError(
        409,
        `Actor "${actor.actorId}" is ${actor.status} and cannot receive an invite`,
        actor.status === "revoked" ? "ActorRevoked" : "ActorInactive",
      );
    }
    const parsedTtl =
      ttlSeconds === undefined || ttlSeconds === null || ttlSeconds === ""
        ? 86400
        : Number(ttlSeconds);
    if (!Number.isFinite(parsedTtl) || parsedTtl <= 0) {
      throw httpError(
        400,
        "ttlSeconds must be a positive number",
        "InvalidInviteTtl",
      );
    }
    const exp = this.now() + Math.floor(parsedTtl * 1000);
    const payload = {
      v: 1,
      k: "actor_invite",
      actorId: actor.actorId,
      name: actor.name,
      role: actor.role,
      fleetRole: actor.fleetRole || "member",
      ep: actor.grantEpoch,
      jti: randomBytes(12).toString("base64url"),
      exp,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const sigB64 = createHmac("sha256", this._inviteSigningSecret)
      .update(payloadB64)
      .digest("base64url");
    const token = `${payloadB64}.${sigB64}`;
    const cleanOrigin =
      typeof publicOrigin === "string" && publicOrigin.trim()
        ? publicOrigin.trim().replace(/\/+$/, "")
        : null;
    const inviteUrl = cleanOrigin
      ? `${cleanOrigin}/auth/invite?token=${encodeURIComponent(token)}`
      : `/auth/invite?token=${encodeURIComponent(token)}`;
    return {
      token,
      actorId: actor.actorId,
      name: actor.name,
      role: actor.role,
      fleetRole: actor.fleetRole || "member",
      grantEpoch: actor.grantEpoch,
      expiresAt: new Date(exp).toISOString(),
      inviteUrl,
    };
  }

  _inspectInviteTokenInternal(token) {
    if (typeof token !== "string" || !token.trim()) {
      return { valid: false, reason: "missing_token" };
    }
    const trimmed = token.trim();
    const parts = trimmed.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { valid: false, reason: "malformed_token" };
    }
    const [payloadB64, sigB64] = parts;
    const expectedSig = createHmac("sha256", this._inviteSigningSecret)
      .update(payloadB64)
      .digest();
    let actualSig;
    try {
      actualSig = Buffer.from(sigB64, "base64url");
    } catch {
      return { valid: false, reason: "invalid_signature" };
    }
    if (
      actualSig.length !== expectedSig.length ||
      actualSig.toString("base64url") !== sigB64 ||
      !timingSafeEqual(actualSig, expectedSig)
    ) {
      return { valid: false, reason: "invalid_signature" };
    }
    let payload;
    try {
      payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    } catch {
      return { valid: false, reason: "malformed_payload" };
    }
    if (
      !payload ||
      typeof payload !== "object" ||
      payload.v !== 1 ||
      payload.k !== "actor_invite" ||
      typeof payload.actorId !== "string" ||
      !payload.actorId ||
      typeof payload.jti !== "string" ||
      !payload.jti ||
      !Number.isFinite(payload.exp)
    ) {
      return { valid: false, reason: "invalid_token_kind" };
    }
    if (this.now() >= payload.exp) {
      return { valid: false, reason: "invite_expired" };
    }
    if (this.consumedInvites.has(payload.jti)) {
      return { valid: false, reason: "invite_already_consumed" };
    }
    const actor = this.actors.get(payload.actorId);
    if (!actor) {
      return { valid: false, reason: "actor_not_found" };
    }
    if (actor.status !== "active") {
      return {
        valid: false,
        reason: actor.status === "revoked" ? "actor_revoked" : "actor_inactive",
      };
    }
    if (Number(actor.grantEpoch) !== Number(payload.ep)) {
      return { valid: false, reason: "grant_epoch_superseded" };
    }
    return {
      valid: true,
      actorId: actor.actorId,
      name: actor.name,
      role: actor.role,
      fleetRole: actor.fleetRole || "member",
      grantEpoch: actor.grantEpoch,
      expiresAt: new Date(payload.exp).toISOString(),
      _jti: payload.jti,
      _exp: payload.exp,
      _actor: actor,
    };
  }

  inspectInviteToken(token) {
    const checked = this._inspectInviteTokenInternal(token);
    if (!checked.valid) {
      return { valid: false, reason: checked.reason };
    }
    return {
      valid: true,
      actorId: checked.actorId,
      name: checked.name,
      role: checked.role,
      fleetRole: checked.fleetRole,
      grantEpoch: checked.grantEpoch,
      expiresAt: checked.expiresAt,
    };
  }

  consumeInviteToken(token) {
    const checked = this._inspectInviteTokenInternal(token);
    if (!checked.valid) {
      return { valid: false, reason: checked.reason };
    }
    const nowIso = new Date(this.now()).toISOString();
    this.consumedInvites.set(checked._jti, {
      actorId: checked.actorId,
      consumedAt: nowIso,
      exp: checked._exp,
    });
    this._persistConsumedInvites();
    checked._actor.onboardedAt = nowIso;
    checked._actor.updatedAt = nowIso;
    this._persistActors();
    return {
      valid: true,
      actorId: checked.actorId,
      name: checked.name,
      role: checked.role,
      fleetRole: checked.fleetRole,
      grantEpoch: checked.grantEpoch,
      expiresAt: checked.expiresAt,
    };
  }

  verifyActiveSession(actorId, grantEpoch) {
    const cleanActorId = String(actorId || "").trim();
    if (!cleanActorId) {
      return { valid: false, reason: "missing_actor_id" };
    }
    const actor = this.actors.get(cleanActorId);
    if (!actor) {
      return { valid: false, reason: "actor_not_found" };
    }
    if (actor.status !== "active") {
      return {
        valid: false,
        reason: actor.status === "revoked" ? "actor_revoked" : "actor_inactive",
      };
    }
    if (
      grantEpoch === undefined ||
      grantEpoch === null ||
      grantEpoch === "" ||
      !Number.isFinite(Number(grantEpoch))
    ) {
      return { valid: false, reason: "invalid_grant_epoch" };
    }
    if (Number(actor.grantEpoch) !== Number(grantEpoch)) {
      return { valid: false, reason: "grant_epoch_superseded" };
    }
    return {
      valid: true,
      actor: {
        actorId: actor.actorId,
        name: actor.name,
        role: actor.role,
        fleetRole: actor.fleetRole || "member",
        grantEpoch: actor.grantEpoch,
      },
    };
  }

  listActors() {
    return [...this.actors.values()].map(sanitizeActorRecord);
  }

  getActor(actorId) {
    const actor = this.actors.get(String(actorId || "").trim());
    return sanitizeActorRecord(actor);
  }
}
