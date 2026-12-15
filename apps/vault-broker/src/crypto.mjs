import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

export const VAULT_VERSION = "omos.vault/v1";
export const AES_ALG = "aes-256-gcm";
export const KEY_BYTES = 32;
export const IV_BYTES = 12;
export const AUTH_TAG_BYTES = 16;

// scrypt N=131072, r=8, p=1 requires 128 * N * r = 128 MiB of memory;
// Node.js defaults maxmem to 32 MiB, so we explicitly allow 256 MiB.
export const SCRYPT_PARAMS = Object.freeze({
  N: 131072,
  r: 8,
  p: 1,
  maxmem: 256 * 1024 * 1024,
});

// Strict canonical ID rule mitigating path/ACL canonicalization bugs
// (CVE-2026-126309, GHSA-fg5x-7whg-6c28).
export const CANONICAL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const DEFAULT_NAMESPACE = "personal/owner";
export const NAMESPACE_RE = /^(?:personal|company)\/[a-z0-9][a-z0-9._-]{0,63}$/;
export const NEO_SERVICE_NAME_RE = /^neo(?:-[a-z0-9][a-z0-9-]{0,40})?$/;

export function httpError(status, message, code = undefined) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

/**
 * Zero out a sensitive Buffer / Uint8Array in place.
 */
export function wipeBuffer(buf) {
  if (!buf) return;
  if (Buffer.isBuffer(buf) || ArrayBuffer.isView(buf)) {
    new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).fill(0);
  }
}

/**
 * Zero out multiple sensitive buffers in place.
 */
export function wipeBuffers(...bufs) {
  for (const buf of bufs) {
    wipeBuffer(buf);
  }
}

/**
 * Constant-time comparison over equal-length SHA-256 digests so timing never
 * leaks secret length or prefix bytes (mitigates CVE-2026-63132).
 */
export function timingSafeEqualSecret(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) {
    return false;
  }
  const bufA = Buffer.isBuffer(a)
    ? a
    : typeof a === "string"
      ? Buffer.from(a, "utf8")
      : null;
  const bufB = Buffer.isBuffer(b)
    ? b
    : typeof b === "string"
      ? Buffer.from(b, "utf8")
      : null;
  if (!bufA || !bufB || bufA.length === 0 || bufB.length === 0) {
    return false;
  }
  const digestA = createHash("sha256").update(bufA).digest();
  const digestB = createHash("sha256").update(bufB).digest();
  try {
    return timingSafeEqual(digestA, digestB);
  } finally {
    wipeBuffers(digestA, digestB);
    if (!Buffer.isBuffer(a)) wipeBuffer(bufA);
    if (!Buffer.isBuffer(b)) wipeBuffer(bufB);
  }
}

/**
 * Compute HMAC-SHA256 hex digest over raw payload bytes.
 */
export function computeHmacSha256Hex(secret, rawPayload) {
  const payloadBuf = Buffer.isBuffer(rawPayload)
    ? rawPayload
    : Buffer.from(String(rawPayload ?? ""), "utf8");
  return createHmac("sha256", secret).update(payloadBuf).digest("hex");
}

/**
 * Verify an HMAC-SHA256 signature header (supports `sha256=<hex>` or raw `<hex>`)
 * using constant-time digest comparison.
 */
export function verifyHmacSha256(secret, rawPayload, signatureHeader) {
  if (!secret || typeof signatureHeader !== "string") return false;
  const trimmed = signatureHeader.trim();
  if (!trimmed) return false;
  const providedHex = trimmed.toLowerCase().startsWith("sha256=")
    ? trimmed.slice(7).trim().toLowerCase()
    : trimmed.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(providedHex)) return false;
  const expectedHex = computeHmacSha256Hex(secret, rawPayload);
  return timingSafeEqualSecret(providedHex, expectedHex);
}

/**
 * Strictly validate a canonical credential ID or path segment.
 * Rejects `..`, `/`, `\`, uppercase, whitespace, control characters, percent-encoding.
 */
export function validateCanonicalId(id, label = "id") {
  if (typeof id !== "string" || id.length === 0 || id.length > 64) {
    throw httpError(400, `Invalid canonical ${label}: must be 1-64 chars`, "INVALID_ID");
  }
  if (
    id.includes("..") ||
    id.includes("/") ||
    id.includes("\\") ||
    id.includes("%") ||
    /[\s\x00-\x1f\x7f]/.test(id) ||
    !CANONICAL_ID_RE.test(id)
  ) {
    throw httpError(
      400,
      `Invalid canonical ${label}: must match ${CANONICAL_ID_RE.source} without path traversal`,
      "INVALID_ID",
    );
  }
  return id;
}

/**
 * Normalize a site or URL into a strict lowercase hostname without credentials,
 * path, query, fragment, trailing dot, whitespace, or control chars.
 */
export function normalizeSite(rawSite) {
  if (typeof rawSite !== "string") {
    throw httpError(400, "Site must be a non-empty string", "INVALID_SITE");
  }
  const trimmed = rawSite.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f\\]/.test(trimmed)) {
    throw httpError(400, "Invalid site: contains whitespace or control characters", "INVALID_SITE");
  }
  // Reject non-http(s) schemes such as javascript:, data:, file:, ftp:
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch && !trimmed.includes("://")) {
    // Allow host:port only when right side starts with digits (e.g. example.com:8443)
    const afterColon = trimmed.slice(schemeMatch[0].length);
    if (!/^\d+(?:\/|$)/.test(afterColon)) {
      throw httpError(400, "Site protocol must be http or https", "INVALID_SITE");
    }
  }
  let parsed;
  try {
    parsed = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  } catch {
    throw httpError(400, "Invalid site URL or hostname", "INVALID_SITE");
  }
  if (parsed.username || parsed.password) {
    throw httpError(400, "Site must not contain embedded credentials", "INVALID_SITE");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw httpError(400, "Site protocol must be http or https", "INVALID_SITE");
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (
    !host ||
    host.length > 253 ||
    host.includes("..") ||
    !/^[a-z0-9.-]+$/.test(host) ||
    host.startsWith("-") ||
    host.endsWith("-")
  ) {
    throw httpError(400, "Invalid site hostname", "INVALID_SITE");
  }
  return host;
}

/**
 * Strictly validate a canonical vault namespace:
 * MUST be `"personal/<actorId>"` or `"company/<scope>"` where `<actorId>`/`<scope>`
 * is a strict canonical ID (lowercase alphanumeric + `._-`, no traversal/uppercase/spaces).
 * Defaults to `"personal/owner"` when omitted.
 */
export function validateNamespace(rawNamespace, label = "namespace") {
  if (rawNamespace === undefined || rawNamespace === null || rawNamespace === "") {
    return DEFAULT_NAMESPACE;
  }
  if (typeof rawNamespace !== "string") {
    throw httpError(400, `Invalid ${label}: must be a string`, "INVALID_NAMESPACE");
  }
  if (
    rawNamespace.includes("..") ||
    rawNamespace.includes("\\") ||
    rawNamespace.includes("%") ||
    /[\s\x00-\x1f\x7f]/.test(rawNamespace) ||
    !NAMESPACE_RE.test(rawNamespace)
  ) {
    throw httpError(
      400,
      `Invalid ${label}: must be "personal/<actorId>" or "company/<scope>" (lowercase alphanumeric + ._- without traversal)`,
      "INVALID_NAMESPACE",
    );
  }
  const parts = rawNamespace.split("/");
  if (parts.length !== 2) {
    throw httpError(400, `Invalid ${label}: expected exactly one "/"`, "INVALID_NAMESPACE");
  }
  try {
    validateCanonicalId(parts[1], label);
  } catch {
    throw httpError(
      400,
      `Invalid ${label}: scope segment must be a canonical lowercase ID`,
      "INVALID_NAMESPACE",
    );
  }
  return rawNamespace;
}

/**
 * Parse a validated namespace into `{ namespace, kind, scope, ownerActorId }`.
 * For `"personal/<actorId>"`, `ownerActorId` is `<actorId>`.
 * For `"company/<scope>"`, `ownerActorId` is `null` (routes to Company Admins).
 */
export function parseNamespace(rawNamespace) {
  const namespace = validateNamespace(rawNamespace);
  const slashIdx = namespace.indexOf("/");
  const kind = namespace.slice(0, slashIdx);
  const scope = namespace.slice(slashIdx + 1);
  return {
    namespace,
    kind,
    scope,
    ownerActorId: kind === "personal" ? scope : null,
  };
}

/**
 * Strictly validate an optional Kubernetes BrowserOS Neo service name for SSRF-safe routing.
 * MUST match `/^neo(?:-[a-z0-9][a-z0-9-]{0,40})?$/` (never accepts URLs, IPs, ports, or dots).
 */
export function validateNeoServiceName(rawServiceName) {
  if (rawServiceName === undefined || rawServiceName === null || rawServiceName === "") {
    return null;
  }
  if (typeof rawServiceName !== "string" || !NEO_SERVICE_NAME_RE.test(rawServiceName)) {
    throw httpError(
      400,
      `Invalid neoServiceName: must match ${NEO_SERVICE_NAME_RE.source}`,
      "INVALID_NEO_SERVICE_NAME",
    );
  }
  return rawServiceName;
}

/**
 * Map a validated `neoServiceName` to its cluster-internal MCP endpoint URL.
 */
export function resolveNeoMcpUrl(rawServiceName, namespace = null) {
  const valid = validateNeoServiceName(rawServiceName);
  if (!valid) return null;
  const cleanNs =
    typeof namespace === "string" ? namespace.trim().toLowerCase() : "";
  if (cleanNs && /^[a-z0-9][a-z0-9-]{0,62}$/.test(cleanNs)) {
    return `http://${valid}.${cleanNs}.svc.cluster.local:9010/mcp`;
  }
  return `http://${valid}:9010/mcp`;
}

/**
 * Deterministically derive a canonical ID from normalized site + username (+ optional non-default namespace)
 * when the owner submits a Vault Card without specifying an explicit ID.
 */
export function deriveCanonicalId(site, username = "", namespace = DEFAULT_NAMESPACE) {
  const normSite = normalizeSite(site);
  const validNs = validateNamespace(namespace);
  const slug = normSite.replace(/[^a-z0-9.-]+/g, "-").replace(/\.{2,}/g, ".");
  const seed =
    validNs === DEFAULT_NAMESPACE
      ? `${normSite}\0${String(username || "").trim().toLowerCase()}`
      : `${validNs}\0${normSite}\0${String(username || "").trim().toLowerCase()}`;
  const suffix = createHash("sha256")
    .update(seed)
    .digest("hex")
    .slice(0, 8);
  const maxPrefix = 64 - 1 - suffix.length;
  const prefix = slug.slice(0, maxPrefix).replace(/[._-]+$/, "") || "cred";
  const candidate = `${prefix}-${suffix}`;
  return validateCanonicalId(candidate);
}

/**
 * Parse a high-entropy 256-bit key supplied as Buffer, 64-char hex, or 32-byte base64/base64url.
 * If another non-empty secret string (>= 16 chars) is supplied, derives a 32-byte key via HKDF-SHA256.
 */
export function parseHighEntropyKey(input, salt = Buffer.alloc(0), info = `${VAULT_VERSION}:master-key`) {
  if (Buffer.isBuffer(input)) {
    if (input.length === KEY_BYTES) return Buffer.from(input);
    if (input.length >= 16) {
      return Buffer.from(hkdfSync("sha256", input, salt, info, KEY_BYTES));
    }
    throw httpError(400, "Master key buffer must be at least 16 bytes");
  }
  if (typeof input !== "string" || input.trim().length === 0) {
    throw httpError(400, "Master key must be a non-empty string or Buffer");
  }
  const trimmed = input.trim();
  if (/^[a-fA-F0-9]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  // Check raw 32-byte base64 / base64url
  if (/^[A-Za-z0-9+/_-]{42,44}={0,2}$/.test(trimmed)) {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = Buffer.from(normalized, "base64");
    if (decoded.length === KEY_BYTES) return decoded;
    wipeBuffer(decoded);
  }
  if (trimmed.length < 16) {
    throw httpError(400, "Master key must be 256-bit hex/base64 or at least 16 characters");
  }
  const raw = Buffer.from(trimmed, "utf8");
  try {
    return Buffer.from(hkdfSync("sha256", raw, salt, info, KEY_BYTES));
  } finally {
    wipeBuffer(raw);
  }
}

/**
 * Derive a 256-bit KEK from a passphrase using scrypt (N=131072, r=8, p=1)
 * or from a high-entropy master key.
 */
export function deriveKek({ passphrase, masterKey, salt, scryptParams = SCRYPT_PARAMS }) {
  const saltBuf = Buffer.isBuffer(salt)
    ? salt
    : typeof salt === "string"
      ? Buffer.from(salt, "base64")
      : null;
  if (!saltBuf || saltBuf.length < 16) {
    throw httpError(400, "KDF salt must be at least 16 bytes");
  }
  if (masterKey !== undefined && masterKey !== null && masterKey !== "") {
    return parseHighEntropyKey(masterKey, saltBuf, `${VAULT_VERSION}:kek`);
  }
  if (passphrase !== undefined && passphrase !== null && passphrase !== "") {
    const passBuf = Buffer.isBuffer(passphrase)
      ? Buffer.from(passphrase)
      : Buffer.from(String(passphrase), "utf8");
    try {
      return scryptSync(passBuf, saltBuf, KEY_BYTES, {
        N: scryptParams.N ?? SCRYPT_PARAMS.N,
        r: scryptParams.r ?? SCRYPT_PARAMS.r,
        p: scryptParams.p ?? SCRYPT_PARAMS.p,
        maxmem: scryptParams.maxmem ?? SCRYPT_PARAMS.maxmem,
      });
    } finally {
      wipeBuffer(passBuf);
    }
  }
  throw httpError(400, "Either masterKey or passphrase is required to derive KEK");
}

/**
 * Generate a 256-bit recovery key (never relying on Passkey PRF alone).
 * Returns { keyBuf, formatted } where formatted is grouped hex (OMOS-XXXX-...).
 */
export function generateRecoveryKey() {
  const keyBuf = randomBytes(KEY_BYTES);
  const hex = keyBuf.toString("hex").toUpperCase();
  const groups = hex.match(/.{1,8}/g);
  return {
    keyBuf,
    formatted: `OMOS-${groups.join("-")}`,
  };
}

/**
 * Parse a formatted recovery key (`OMOS-XXXXXXXX-...`) or raw 64-char hex into a 32-byte Buffer.
 */
export function parseRecoveryKey(input) {
  if (Buffer.isBuffer(input)) {
    if (input.length !== KEY_BYTES) {
      throw httpError(400, "Recovery key buffer must be 32 bytes");
    }
    return Buffer.from(input);
  }
  if (typeof input !== "string") {
    throw httpError(400, "Recovery key must be a string or Buffer");
  }
  const cleaned = input.trim().toUpperCase().replace(/^OMOS-/, "").replace(/[-\s]/g, "");
  if (!/^[A-F0-9]{64}$/.test(cleaned)) {
    throw httpError(400, "Invalid recovery key format");
  }
  return Buffer.from(cleaned, "hex");
}

function buildKeyWrapAad(context) {
  return Buffer.from(
    JSON.stringify({ version: VAULT_VERSION, purpose: "key-wrap", context: String(context) }),
    "utf8",
  );
}

/**
 * Wrap a 256-bit root key with a wrapping KEK (passphrase KEK, master key, or recovery key).
 */
export function wrapKey(targetKeyBuf, wrappingKekBuf, context = "primary") {
  if (!Buffer.isBuffer(targetKeyBuf) || targetKeyBuf.length !== KEY_BYTES) {
    throw httpError(400, "targetKeyBuf must be a 32-byte Buffer");
  }
  if (!Buffer.isBuffer(wrappingKekBuf) || wrappingKekBuf.length !== KEY_BYTES) {
    throw httpError(400, "wrappingKekBuf must be a 32-byte Buffer");
  }
  const iv = randomBytes(IV_BYTES);
  const aad = buildKeyWrapAad(context);
  const cipher = createCipheriv(AES_ALG, wrappingKekBuf, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  cipher.setAAD(aad);
  const wrappedKey = Buffer.concat([cipher.update(targetKeyBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    alg: AES_ALG,
    context: String(context),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    wrappedKey: wrappedKey.toString("base64"),
  };
}

/**
 * Unwrap a 256-bit root key from a key slot. Caller must wipe returned Buffer in finally.
 */
export function unwrapKey(slot, wrappingKekBuf, context = "primary") {
  if (!slot || typeof slot !== "object") {
    throw httpError(400, "Invalid key wrap slot");
  }
  if (!Buffer.isBuffer(wrappingKekBuf) || wrappingKekBuf.length !== KEY_BYTES) {
    throw httpError(400, "wrappingKekBuf must be a 32-byte Buffer");
  }
  const iv = Buffer.from(String(slot.iv || ""), "base64");
  const authTag = Buffer.from(String(slot.authTag || ""), "base64");
  const wrappedKey = Buffer.from(String(slot.wrappedKey || ""), "base64");
  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES || wrappedKey.length !== KEY_BYTES) {
    throw httpError(400, "Corrupt key wrap slot");
  }
  const aad = buildKeyWrapAad(context);
  const decipher = createDecipheriv(AES_ALG, wrappingKekBuf, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);
  try {
    return Buffer.concat([decipher.update(wrappedKey), decipher.final()]);
  } catch {
    throw httpError(401, "Failed to unwrap vault key: invalid key or tampered slot", "UNWRAP_FAILED");
  }
}

/**
 * Build deterministic AAD binding every entry ciphertext to { version, id, site }
 * so envelopes cannot be transplanted across items or domains.
 */
export function buildEntryAad({ id, site }) {
  const validId = validateCanonicalId(id);
  const normSite = normalizeSite(site);
  return Buffer.from(
    JSON.stringify({ version: VAULT_VERSION, id: validId, site: normSite }),
    "utf8",
  );
}

function buildDekWrapAad({ id, site }) {
  const validId = validateCanonicalId(id);
  const normSite = normalizeSite(site);
  return Buffer.from(
    JSON.stringify({ version: VAULT_VERSION, purpose: "dek-wrap", id: validId, site: normSite }),
    "utf8",
  );
}

/**
 * Encrypt an entry payload with a fresh per-entry 256-bit DEK and 96-bit IV (AES-256-GCM),
 * binding both the payload and wrapped DEK via AAD `{ version: "omos.vault/v1", id, site }`.
 */
export function encryptEntry({ id, site, plaintext }, rootKekBuf) {
  if (!Buffer.isBuffer(rootKekBuf) || rootKekBuf.length !== KEY_BYTES) {
    throw httpError(500, "Vault KEK must be a 32-byte Buffer");
  }
  const validId = validateCanonicalId(id);
  const normSite = normalizeSite(site);
  const aad = buildEntryAad({ id: validId, site: normSite });
  const dekAad = buildDekWrapAad({ id: validId, site: normSite });

  const dek = randomBytes(KEY_BYTES);
  const iv = randomBytes(IV_BYTES);
  const dekIv = randomBytes(IV_BYTES);
  const ownPlaintextBuf = !Buffer.isBuffer(plaintext);
  const plaintextBuf = Buffer.isBuffer(plaintext)
    ? plaintext
    : Buffer.from(typeof plaintext === "string" ? plaintext : JSON.stringify(plaintext), "utf8");

  try {
    const cipher = createCipheriv(AES_ALG, dek, iv, { authTagLength: AUTH_TAG_BYTES });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const dekCipher = createCipheriv(AES_ALG, rootKekBuf, dekIv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    dekCipher.setAAD(dekAad);
    const wrappedDek = Buffer.concat([dekCipher.update(dek), dekCipher.final()]);
    const dekAuthTag = dekCipher.getAuthTag();

    return {
      version: VAULT_VERSION,
      alg: AES_ALG,
      id: validId,
      site: normSite,
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      dekIv: dekIv.toString("base64"),
      dekAuthTag: dekAuthTag.toString("base64"),
      wrappedDek: wrappedDek.toString("base64"),
    };
  } finally {
    wipeBuffer(dek);
    if (ownPlaintextBuf) wipeBuffer(plaintextBuf);
  }
}

/**
 * Decrypt an AES-256-GCM envelope. Verifies AAD `{ version, id, site }` on both
 * the wrapped DEK and entry ciphertext. Caller MUST call `wipeBuffer(result)` in `finally`.
 *
 * Optionally accepts `expectedId` and `expectedSite` to enforce caller-side anti-transplant checks.
 */
export function decryptEntry(envelope, rootKekBuf, { expectedId, expectedSite } = {}) {
  if (!Buffer.isBuffer(rootKekBuf) || rootKekBuf.length !== KEY_BYTES) {
    throw httpError(500, "Vault KEK must be a 32-byte Buffer");
  }
  if (!envelope || typeof envelope !== "object") {
    throw httpError(400, "Invalid vault envelope");
  }
  if (envelope.version !== VAULT_VERSION || envelope.alg !== AES_ALG) {
    throw httpError(400, "Unsupported vault envelope version or algorithm", "INVALID_ENVELOPE");
  }

  const validId = validateCanonicalId(expectedId ?? envelope.id);
  const normSite = normalizeSite(expectedSite ?? envelope.site);
  if (envelope.id !== validId || envelope.site !== normSite) {
    throw httpError(400, "Vault envelope identity mismatch", "AAD_MISMATCH");
  }

  const iv = Buffer.from(String(envelope.iv || ""), "base64");
  const authTag = Buffer.from(String(envelope.authTag || ""), "base64");
  const ciphertext = Buffer.from(String(envelope.ciphertext || ""), "base64");
  const dekIv = Buffer.from(String(envelope.dekIv || ""), "base64");
  const dekAuthTag = Buffer.from(String(envelope.dekAuthTag || ""), "base64");
  const wrappedDek = Buffer.from(String(envelope.wrappedDek || ""), "base64");

  if (
    iv.length !== IV_BYTES ||
    authTag.length !== AUTH_TAG_BYTES ||
    dekIv.length !== IV_BYTES ||
    dekAuthTag.length !== AUTH_TAG_BYTES ||
    wrappedDek.length !== KEY_BYTES
  ) {
    throw httpError(400, "Corrupt vault envelope parameters", "CORRUPT_ENVELOPE");
  }

  const dekAad = buildDekWrapAad({ id: validId, site: normSite });
  const aad = buildEntryAad({ id: validId, site: normSite });

  let dek = null;
  try {
    const dekDecipher = createDecipheriv(AES_ALG, rootKekBuf, dekIv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    dekDecipher.setAAD(dekAad);
    dekDecipher.setAuthTag(dekAuthTag);
    try {
      dek = Buffer.concat([dekDecipher.update(wrappedDek), dekDecipher.final()]);
    } catch {
      throw httpError(400, "DEK authentication failed (tampered or wrong key)", "DECRYPT_FAILED");
    }

    const decipher = createDecipheriv(AES_ALG, dek, iv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    try {
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw httpError(400, "Envelope authentication failed (tampered ciphertext or AAD)", "DECRYPT_FAILED");
    }
  } finally {
    wipeBuffer(dek);
  }
}
