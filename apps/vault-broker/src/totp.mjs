import { createHmac } from "node:crypto";
import { httpError, wipeBuffer, wipeBuffers } from "./crypto.mjs";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE32_ALPHABET.length; i++) {
  BASE32_LOOKUP[BASE32_ALPHABET.charCodeAt(i)] = i;
}

const ALGORITHM_MAP = Object.freeze({
  SHA1: "sha1",
  "SHA-1": "sha1",
  SHA256: "sha256",
  "SHA-256": "sha256",
  SHA512: "sha512",
  "SHA-512": "sha512",
});

/**
 * Decode an RFC 4648 Base32 secret (case-insensitive, ignoring spaces/hyphens/padding)
 * into a Buffer. Caller is responsible for wiping the returned Buffer in `finally`.
 */
export function decodeBase32(input) {
  if (typeof input !== "string") {
    throw httpError(400, "TOTP secret must be a Base32 string", "INVALID_TOTP");
  }
  const cleaned = input.replace(/[\s-]+/g, "").replace(/=+$/g, "").toUpperCase();
  if (!cleaned) {
    throw httpError(400, "TOTP Base32 secret cannot be empty", "INVALID_TOTP");
  }
  const out = Buffer.alloc(Math.floor((cleaned.length * 5) / 8));
  let bits = 0;
  let value = 0;
  let index = 0;

  for (let i = 0; i < cleaned.length; i++) {
    const code = cleaned.charCodeAt(i);
    const digit = code < 128 ? BASE32_LOOKUP[code] : -1;
    if (digit === -1) {
      wipeBuffer(out);
      throw httpError(400, "Invalid Base32 character in TOTP secret", "INVALID_TOTP");
    }
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (value >>> bits) & 0xff;
    }
  }
  if (index === 0) {
    wipeBuffer(out);
    throw httpError(400, "TOTP Base32 secret decoded to empty key", "INVALID_TOTP");
  }
  return out.subarray(0, index);
}

/**
 * Encode a Buffer as unpadded RFC 4648 Base32 (helper for tests/interop).
 */
export function encodeBase32(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), "utf8");
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < data.length; i++) {
    value = (value << 8) | data[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function normalizeAlgorithm(raw) {
  const key = String(raw || "SHA1").trim().toUpperCase();
  const nodeAlg = ALGORITHM_MAP[key];
  if (!nodeAlg) {
    throw httpError(400, `Unsupported TOTP algorithm: ${raw}`, "INVALID_TOTP");
  }
  return {
    algorithm: key.replace("-", ""),
    nodeAlg,
  };
}

function normalizeDigits(raw) {
  const digits = raw === undefined || raw === null || raw === "" ? 6 : Number(raw);
  if (digits !== 6 && digits !== 8) {
    throw httpError(400, "TOTP digits must be 6 or 8", "INVALID_TOTP");
  }
  return digits;
}

function normalizePeriod(raw) {
  const period = raw === undefined || raw === null || raw === "" ? 30 : Number(raw);
  if (!Number.isInteger(period) || period < 1 || period > 300) {
    throw httpError(400, "TOTP period must be an integer between 1 and 300 seconds", "INVALID_TOTP");
  }
  return period;
}

/**
 * Parse an `otpauth://totp/...` URI into normalized TOTP parameters.
 */
export function parseOtpAuthUri(uri) {
  if (typeof uri !== "string") {
    throw httpError(400, "otpauth URI must be a string", "INVALID_TOTP");
  }
  let parsed;
  try {
    parsed = new URL(uri.trim());
  } catch {
    throw httpError(400, "Invalid otpauth URI", "INVALID_TOTP");
  }
  if (parsed.protocol !== "otpauth:" || parsed.hostname.toLowerCase() !== "totp") {
    throw httpError(400, "Only otpauth://totp/ URIs are supported", "INVALID_TOTP");
  }
  const secret = parsed.searchParams.get("secret");
  if (!secret) {
    throw httpError(400, "otpauth URI is missing required secret parameter", "INVALID_TOTP");
  }
  // Validate Base32 immediately and wipe decoded bytes.
  const testBuf = decodeBase32(secret);
  wipeBuffer(testBuf);

  const { algorithm } = normalizeAlgorithm(parsed.searchParams.get("algorithm") || "SHA1");
  const digits = normalizeDigits(parsed.searchParams.get("digits"));
  const period = normalizePeriod(parsed.searchParams.get("period"));
  const label = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  let issuer = parsed.searchParams.get("issuer") || "";
  let account = label;
  if (label.includes(":")) {
    const idx = label.indexOf(":");
    if (!issuer) issuer = label.slice(0, idx).trim();
    account = label.slice(idx + 1).trim();
  }

  return {
    secret: secret.replace(/[\s-]+/g, "").toUpperCase(),
    algorithm,
    digits,
    period,
    issuer,
    account,
  };
}

/**
 * Normalize either a raw Base32 string, an `otpauth://totp/...` URI, or a config object.
 */
export function normalizeTotpConfig(input) {
  if (input === null || input === undefined || input === "") {
    return null;
  }
  if (Buffer.isBuffer(input)) {
    const str = input.toString("utf8").trim();
    return normalizeTotpConfig(str);
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (trimmed.toLowerCase().startsWith("otpauth://")) {
      return parseOtpAuthUri(trimmed);
    }
    const check = decodeBase32(trimmed);
    wipeBuffer(check);
    return {
      secret: trimmed.replace(/[\s-]+/g, "").toUpperCase(),
      algorithm: "SHA1",
      digits: 6,
      period: 30,
      issuer: "",
      account: "",
    };
  }
  if (typeof input === "object") {
    if (typeof input.uri === "string" && input.uri.trim()) {
      return parseOtpAuthUri(input.uri);
    }
    const check = decodeBase32(String(input.secret || ""));
    wipeBuffer(check);
    const { algorithm } = normalizeAlgorithm(input.algorithm || "SHA1");
    return {
      secret: String(input.secret).replace(/[\s-]+/g, "").toUpperCase(),
      algorithm,
      digits: normalizeDigits(input.digits),
      period: normalizePeriod(input.period),
      issuer: String(input.issuer || ""),
      account: String(input.account || ""),
    };
  }
  throw httpError(400, "Invalid TOTP configuration", "INVALID_TOTP");
}

/**
 * Generate an RFC 6238 TOTP code.
 * Supports SHA1 (default), SHA256, SHA512, 6 or 8 digits, and configurable period (default 30s).
 * Accepts a Base32 string, `otpauth://totp/...` URI, Buffer containing either, or config object
 * (or `{ keyBuf, algorithm, digits, period }` for raw key bytes).
 */
export function generateTotp(input, { timestamp = Date.now() } = {}) {
  let keyBuf = null;
  let algorithm = "SHA1";
  let nodeAlg = "sha1";
  let digits = 6;
  let period = 30;
  let ownsKeyBuf = false;

  if (input && typeof input === "object" && !Buffer.isBuffer(input) && Buffer.isBuffer(input.keyBuf)) {
    keyBuf = input.keyBuf;
    const alg = normalizeAlgorithm(input.algorithm || "SHA1");
    algorithm = alg.algorithm;
    nodeAlg = alg.nodeAlg;
    digits = normalizeDigits(input.digits);
    period = normalizePeriod(input.period);
  } else {
    const config = normalizeTotpConfig(input);
    if (!config) {
      throw httpError(400, "TOTP secret is required", "INVALID_TOTP");
    }
    keyBuf = decodeBase32(config.secret);
    ownsKeyBuf = true;
    const alg = normalizeAlgorithm(config.algorithm);
    algorithm = alg.algorithm;
    nodeAlg = alg.nodeAlg;
    digits = config.digits;
    period = config.period;
  }

  const counterBuf = Buffer.alloc(8);
  let digest = null;
  try {
    const epochSeconds = Math.floor(Number(timestamp) / 1000);
    const step = BigInt(Math.floor(epochSeconds / period));
    counterBuf.writeBigUInt64BE(step, 0);

    digest = createHmac(nodeAlg, keyBuf).update(counterBuf).digest();
    const offset = digest[digest.length - 1] & 0x0f;
    const binary =
      ((digest[offset] & 0x7f) << 24) |
      ((digest[offset + 1] & 0xff) << 16) |
      ((digest[offset + 2] & 0xff) << 8) |
      (digest[offset + 3] & 0xff);
    const mod = 10 ** digits;
    const code = String(binary % mod).padStart(digits, "0");
    const remainingSeconds = period - (((epochSeconds % period) + period) % period);

    return {
      code,
      digits,
      period,
      algorithm,
      remainingSeconds,
    };
  } finally {
    if (ownsKeyBuf) wipeBuffer(keyBuf);
    wipeBuffers(counterBuf, digest);
  }
}
