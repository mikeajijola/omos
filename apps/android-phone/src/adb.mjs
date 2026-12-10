import { execFile as nodeExecFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";

export const MAX_COORDINATE = 4096;
export const MIN_SWIPE_DURATION_MS = 50;
export const MAX_SWIPE_DURATION_MS = 5000;
export const MAX_INPUT_TEXT_LENGTH = 128;
export const MAX_APK_BYTES = 150 * 1024 * 1024;
export const APK_TEMP_DIR = "/tmp/android-bridge-apks";
export const MAX_APK_REDIRECTS = 5;

export const ALLOWED_KEYEVENTS = Object.freeze({
  HOME: "KEYCODE_HOME",
  BACK: "KEYCODE_BACK",
  ENTER: "KEYCODE_ENTER",
  DEL: "KEYCODE_DEL",
  APP_SWITCH: "KEYCODE_APP_SWITCH",
  POWER: "KEYCODE_POWER",
  WAKEUP: "KEYCODE_WAKEUP",
  TAB: "KEYCODE_TAB",
});

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const SAFE_HOST_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9._:-]{0,253}[a-zA-Z0-9])?$/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/;
export const SAFE_PACKAGE_RE = /^[a-zA-Z0-9._-]{1,128}$/;
export const DEFAULT_DEVICE_ID = "android";
export const DEVICE_ID_RE = /^android(?:-[a-z0-9][a-z0-9-]{0,40})?$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
    this.status = 400;
  }
}

export function validateDeviceId(rawDeviceId, fallbackDeviceId = DEFAULT_DEVICE_ID) {
  if (rawDeviceId === undefined || rawDeviceId === null || rawDeviceId === "") {
    return fallbackDeviceId || DEFAULT_DEVICE_ID;
  }
  if (typeof rawDeviceId !== "string" || !DEVICE_ID_RE.test(rawDeviceId)) {
    throw new ValidationError(
      `Invalid deviceId: must match ${DEVICE_ID_RE.source} (cluster-internal hostname only)`,
    );
  }
  return rawDeviceId;
}

export function validateAdbTarget(host, port) {
  if (typeof host !== "string" || !SAFE_HOST_RE.test(host) || host.startsWith("-")) {
    throw new ValidationError("Invalid ADB host");
  }
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    throw new ValidationError("Invalid ADB port");
  }
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return {
    host,
    port: numericPort,
    serial: `${formattedHost}:${numericPort}`,
  };
}

export function validateCoordinate(value, label = "coordinate") {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_COORDINATE) {
    throw new ValidationError(
      `Invalid ${label}: must be an integer between 0 and ${MAX_COORDINATE}`,
    );
  }
  return value;
}

export function validateSwipeDuration(durationMs = 250) {
  if (
    typeof durationMs !== "number" ||
    !Number.isInteger(durationMs) ||
    durationMs < MIN_SWIPE_DURATION_MS ||
    durationMs > MAX_SWIPE_DURATION_MS
  ) {
    throw new ValidationError(
      `Invalid durationMs: must be an integer between ${MIN_SWIPE_DURATION_MS} and ${MAX_SWIPE_DURATION_MS}`,
    );
  }
  return durationMs;
}

export function validateKeyEvent(name) {
  if (typeof name !== "string") {
    throw new ValidationError("Invalid key name");
  }
  const normalized = name.trim().toUpperCase();
  if (!Object.hasOwn(ALLOWED_KEYEVENTS, normalized)) {
    throw new ValidationError(`Key event is not allowlisted: ${name}`);
  }
  return ALLOWED_KEYEVENTS[normalized];
}

// Validates strictly printable ASCII (<= 128 chars) and wraps the value in
// POSIX single quotes with spaces encoded as Android's `%s` so that neither
// the local runtime (shell: false) nor Android's remote `sh -c` can interpret
// any shell metacharacters.
export function escapeAdbInputText(text) {
  if (typeof text !== "string" || text.length === 0) {
    throw new ValidationError("Text must be a non-empty string");
  }
  if (text.length > MAX_INPUT_TEXT_LENGTH) {
    throw new ValidationError(`Text exceeds maximum length of ${MAX_INPUT_TEXT_LENGTH} characters`);
  }
  if (!PRINTABLE_ASCII_RE.test(text)) {
    throw new ValidationError("Text must contain only printable ASCII characters");
  }
  const withSpacesEncoded = text.replace(/ /g, "%s");
  const singleQuoted = `'${withSpacesEncoded.replace(/'/g, "'\\''")}'`;
  return singleQuoted;
}

export function readPngDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return null;
  }
  if (buffer.subarray(12, 16).toString("ascii") !== "IHDR") {
    return null;
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width < 1 || width > MAX_COORDINATE || height < 1 || height > MAX_COORDINATE) {
    return null;
  }
  return { width, height };
}

export function validatePackageName(packageName) {
  if (
    typeof packageName !== "string" ||
    !SAFE_PACKAGE_RE.test(packageName) ||
    packageName.startsWith("-") ||
    packageName.includes("..")
  ) {
    throw new ValidationError("Invalid Android package name");
  }
  return packageName;
}

export function validateSha256Hex(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value.trim())) {
    throw new ValidationError("expectedSha256 must be a 64-character hex string");
  }
  return value.trim().toLowerCase();
}

function isBlockedIpv4Octets(a, b, c) {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function parseIpv6ToWords(ip) {
  let addr = ip.toLowerCase();
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx);

  // Convert embedded trailing IPv4 (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
    const v4Part = addr.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split(".").map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const groups = [...left, ...new Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const words = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

export function isBlockedIpAddress(rawIp) {
  if (typeof rawIp !== "string" || !rawIp) return true;
  let clean = rawIp.trim().toLowerCase();
  if (clean.startsWith("[") && clean.endsWith("]")) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf("%");
  if (zoneIdx >= 0) clean = clean.slice(0, zoneIdx);

  if (net.isIPv4(clean)) {
    const [a, b, c] = clean.split(".").map(Number);
    return isBlockedIpv4Octets(a, b, c);
  }
  if (net.isIPv6(clean)) {
    const words = parseIpv6ToWords(clean);
    if (!words) return true;
    const isAllZero = words.every((w) => w === 0);
    if (isAllZero) return true; // ::
    const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
    if (isLoopback) return true; // ::1
    const isV4Mapped =
      words.slice(0, 5).every((w) => w === 0) && (words[5] === 0xffff || words[5] === 0x0000);
    if (isV4Mapped) {
      const a = (words[6] >> 8) & 0xff;
      const b = words[6] & 0xff;
      const c = (words[7] >> 8) & 0xff;
      return isBlockedIpv4Octets(a, b, c);
    }
    if ((words[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((words[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((words[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

export function validateApkDownloadUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    throw new ValidationError("APK URL must be a string");
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new ValidationError("APK URL must be between 1 and 2048 characters");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError("Invalid APK download URL");
  }
  if (parsed.protocol !== "https:") {
    throw new ValidationError("APK download URL must use HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError("APK download URL must not contain embedded credentials");
  }

  let host = parsed.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  if (!host) {
    throw new ValidationError("APK download URL must include a hostname");
  }

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host === "metadata"
  ) {
    throw new ValidationError(`APK download host is blocked: ${host}`);
  }

  if (net.isIP(host)) {
    if (isBlockedIpAddress(host)) {
      throw new ValidationError(`APK download IP address is blocked: ${host}`);
    }
  } else if (!host.includes(".")) {
    throw new ValidationError(`APK download host must be a public FQDN: ${host}`);
  }

  return {
    url: parsed.toString(),
    host,
  };
}

async function defaultLookupHost(hostname) {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

async function assertPublicHostResolution(host, lookup) {
  if (net.isIP(host)) {
    if (isBlockedIpAddress(host)) {
      throw new ValidationError(`APK download IP address is blocked: ${host}`);
    }
    return;
  }
  let records;
  try {
    records = await lookup(host);
  } catch (err) {
    throw new ValidationError(`Unable to resolve APK host ${host}: ${err.message}`);
  }
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (list.length === 0) {
    throw new ValidationError(`APK host ${host} resolved to no IP addresses`);
  }
  for (const entry of list) {
    const addr = typeof entry === "string" ? entry : entry?.address;
    if (!addr || isBlockedIpAddress(addr)) {
      throw new ValidationError(`APK host ${host} resolved to a blocked IP address`);
    }
  }
}

export async function downloadAndVerifyApk({
  url,
  expectedSha256 = null,
  maxBytes = MAX_APK_BYTES,
  tempDir = APK_TEMP_DIR,
  fetchImpl = globalThis.fetch,
  lookup = defaultLookupHost,
  timeoutMs = 120_000,
} = {}) {
  const expectedHex = validateSha256Hex(expectedSha256);
  if (!Number.isInteger(maxBytes) || maxBytes < 4 || maxBytes > MAX_APK_BYTES) {
    throw new ValidationError(`maxBytes must be an integer between 4 and ${MAX_APK_BYTES}`);
  }

  let current = validateApkDownloadUrl(url);
  await assertPublicHostResolution(current.host, lookup);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let response = null;
  let filePath = null;
  let writeStream = null;

  try {
    for (let redirectCount = 0; redirectCount <= MAX_APK_REDIRECTS; redirectCount++) {
      response = await fetchImpl(current.url, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": "omos-android-bridge/1.0",
          accept: "application/vnd.android.package-archive, application/octet-stream, */*",
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel?.().catch(() => {});
        if (!location) {
          throw new ValidationError(`APK download redirect (${response.status}) missing Location header`);
        }
        if (redirectCount === MAX_APK_REDIRECTS) {
          throw new ValidationError("APK download exceeded maximum redirect count");
        }
        const nextUrl = new URL(location, current.url).toString();
        current = validateApkDownloadUrl(nextUrl);
        await assertPublicHostResolution(current.host, lookup);
        continue;
      }
      break;
    }

    if (!response || !response.ok) {
      const status = response ? response.status : "unknown";
      throw new Error(`APK download failed with HTTP ${status}`);
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null && contentLengthHeader !== "") {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        await response.body?.cancel?.().catch(() => {});
        const err = new ValidationError(`APK exceeds maximum allowed size of ${maxBytes} bytes`);
        err.status = 413;
        throw err;
      }
    }

    if (!response.body) {
      throw new Error("APK download response had no body");
    }

    await fs.mkdir(tempDir, { recursive: true, mode: 0o700 });
    filePath = path.join(tempDir, `apk_${randomBytes(12).toString("hex")}.apk`);
    writeStream = createWriteStream(filePath, { flags: "wx", mode: 0o600 });

    const hash = createHash("sha256");
    let totalBytes = 0;
    const headerBuf = Buffer.alloc(4);
    let headerFilled = 0;

    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        if (chunk.length === 0) continue;

        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          const err = new ValidationError(`APK exceeds maximum allowed size of ${maxBytes} bytes`);
          err.status = 413;
          throw err;
        }

        if (headerFilled < 4) {
          const toCopy = Math.min(4 - headerFilled, chunk.length);
          chunk.copy(headerBuf, headerFilled, 0, toCopy);
          headerFilled += toCopy;
          if (headerFilled === 4 && !headerBuf.equals(ZIP_MAGIC)) {
            throw new ValidationError("Downloaded file is not a valid APK/ZIP archive");
          }
        }

        hash.update(chunk);
        await new Promise((resolve, reject) => {
          writeStream.write(chunk, (err) => (err ? reject(err) : resolve()));
        });
      }
    } finally {
      reader.releaseLock();
    }

    await new Promise((resolve, reject) => {
      writeStream.once("error", reject);
      writeStream.end(resolve);
    });
    writeStream = null;

    if (headerFilled < 4 || !headerBuf.equals(ZIP_MAGIC)) {
      throw new ValidationError("Downloaded file is not a valid APK/ZIP archive");
    }

    const sha256 = hash.digest("hex");
    if (expectedHex) {
      const actualDigest = Buffer.from(sha256, "hex");
      const expectedDigest = Buffer.from(expectedHex, "hex");
      if (actualDigest.length !== expectedDigest.length || !timingSafeEqual(actualDigest, expectedDigest)) {
        throw new ValidationError(`APK SHA-256 mismatch (got ${sha256})`);
      }
    }

    return {
      filePath,
      sha256,
      bytes: totalBytes,
    };
  } catch (err) {
    if (writeStream) {
      writeStream.destroy();
    }
    if (filePath) {
      await fs.unlink(filePath).catch(() => {});
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function defaultExec(binary, args, options) {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      binary,
      args,
      {
        shell: false,
        encoding: "buffer",
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer,
      },
      (error, stdout, stderr) => {
        if (error) {
          const stderrText = Buffer.isBuffer(stderr) ? stderr.toString("utf8").trim() : String(stderr || "").trim();
          const err = new Error(stderrText || error.message);
          err.code = error.code;
          err.stderr = stderrText;
          reject(err);
          return;
        }
        resolve({
          stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || ""),
          stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr || ""),
        });
      },
    );
  });
}

function normalizeExecResult(result) {
  if (Buffer.isBuffer(result)) {
    return { stdout: result, stderr: Buffer.alloc(0) };
  }
  if (typeof result === "string") {
    return { stdout: Buffer.from(result, "utf8"), stderr: Buffer.alloc(0) };
  }
  const stdout = Buffer.isBuffer(result?.stdout)
    ? result.stdout
    : Buffer.from(String(result?.stdout ?? ""), "utf8");
  const stderr = Buffer.isBuffer(result?.stderr)
    ? result.stderr
    : Buffer.from(String(result?.stderr ?? ""), "utf8");
  return { stdout, stderr };
}

const OTP_KEYWORDS_RE =
  /\b(?:otp|code|passcode|pin|verify|verification|one[- ]time|security|login|sign[- ]?in|2fa|mfa|auth|confirm|confirmation)\b/i;

const OTP_EXTRACTION_PATTERNS = [
  // Prefixed codes like "G-482910" or "FB-123456"
  /\b[A-Z]{1,3}-(\d{4,8})(?!\d)/,
  // Keyword followed shortly by 4-8 digits (e.g. "verification code is 482910", "OTP: 123456")
  /\b(?:otp|code|passcode|pin|verification(?:\s+code)?|one[- ]time(?:\s+(?:code|passcode|password))?|security\s+code|2fa|mfa)\b[^0-9\n]{0,24}(?<!\d)(\d{4,8})(?!\d)/i,
  // 4-8 digits followed shortly by keyword (e.g. "482910 is your Google verification code")
  /(?<!\d)(\d{4,8})(?!\d)[^0-9\n]{0,32}\b(?:is\s+your|otp|code|passcode|pin|verification|verify|one[- ]time|security|login|sign[- ]?in)\b/i,
  // Split 6-digit OTP when OTP keywords are present (e.g. "code: 482-910" or "code: 482 910")
  /\b(?:otp|code|passcode|verification)\b[^0-9\n]{0,24}(?<!\d)(\d{3})[- ](\d{3})(?!\d)/i,
];

function extractCodeFromContent(text, { allowGenericFallback = false } = {}) {
  for (const pattern of OTP_EXTRACTION_PATTERNS) {
    const match = pattern.exec(text);
    if (match) {
      const code = match[2] ? `${match[1]}${match[2]}` : match[1];
      if (/^\d{4,8}$/.test(code)) return code;
    }
  }
  if (allowGenericFallback && OTP_KEYWORDS_RE.test(text)) {
    const fallback = /(?<!\d)(\d{4,8})(?!\d)/.exec(text);
    if (fallback && /^\d{4,8}$/.test(fallback[1])) {
      return fallback[1];
    }
  }
  return null;
}

function extractRecordFields(block) {
  const pkgMatch = /\bpkg=([a-zA-Z0-9._-]+)/.exec(block);
  const rawPkg = pkgMatch ? pkgMatch[1] : "unknown";
  const packageName = SAFE_PACKAGE_RE.test(rawPkg) ? rawPkg : "unknown";

  const postTimeMatch = /\b(?:postTime|mPostTime)=(\d{10,16})/.exec(block);
  const postTime = postTimeMatch ? Number(postTimeMatch[1]) : 0;

  const contentParts = [];
  const metaParts = [packageName];

  // Match lines like:
  //   android.title=String (Google)
  //   android.text=String (482910 is your verification code)
  //   android.bigText=SpannableString (...)
  //   android.subText=String (...)
  const extraFieldRe =
    /^\s*(android\.(?:title|text|bigText|subText|summaryText|infoText))\s*=\s*(?:[A-Za-z0-9_.$]+\s*\(([^\n]*)\)|([^\n]+))\s*$/gm;
  let match;
  while ((match = extraFieldRe.exec(block)) !== null) {
    const key = match[1];
    const value = (match[2] ?? match[3] ?? "").trim();
    if (!value || value === "null") continue;
    contentParts.push(value);
    if (key === "android.title" || key === "android.subText") {
      metaParts.push(value);
    }
  }

  // Match tickerText=... on Notification(...) line when present and not null
  const tickerRe = /\btickerText=([^\n,)]+)/g;
  while ((match = tickerRe.exec(block)) !== null) {
    const value = match[1].trim();
    if (value && value !== "null") {
      contentParts.push(value);
    }
  }

  // Match MessagingStyle bundles: Bundle[{text=..., sender=...}]
  const msgTextRe = /\btext=([^,}\]\n]+)/g;
  while ((match = msgTextRe.exec(block)) !== null) {
    const value = match[1].trim();
    if (value && value !== "null") {
      contentParts.push(value);
    }
  }
  const msgSenderRe = /\bsender=([^,}\]\n]+)/g;
  while ((match = msgSenderRe.exec(block)) !== null) {
    const value = match[1].trim();
    if (value && value !== "null") {
      metaParts.push(value);
    }
  }

  return {
    packageName,
    postTime,
    contentText: contentParts.join("\n"),
    hintHaystack: [...metaParts, ...contentParts].join("\n").toLowerCase(),
  };
}

// Pure parser for `dumpsys notification --noredact`.
// NEVER returns raw notification text; returns strictly `{ matched: true, code, packageName }`
// where `code` is 4-8 digits, or `{ matched: false }`.
export function parseNotificationDumpForOtp(dumpText, { senderHint } = {}) {
  if (typeof dumpText !== "string" || dumpText.length === 0) {
    return { matched: false };
  }
  let normalizedHint = null;
  if (senderHint !== undefined && senderHint !== null && senderHint !== "") {
    if (typeof senderHint !== "string" || senderHint.length > 64) {
      throw new ValidationError("senderHint must be a string up to 64 characters");
    }
    normalizedHint = senderHint.trim().toLowerCase();
  }

  // Focus on active NotificationRecord entries (stop before Zen/Archive/History sections if present)
  const historyIdx = dumpText.search(/^\s*(?:Notification History|Snoozed notifications|Zen Mode):/m);
  const activeDump = historyIdx >= 0 ? dumpText.slice(0, historyIdx) : dumpText;

  const blocks = activeDump.split(/(?=NotificationRecord\()/g).filter((b) =>
    b.startsWith("NotificationRecord("),
  );

  const candidates = [];
  for (let index = 0; index < blocks.length; index++) {
    const record = extractRecordFields(blocks[index]);
    if (!record.contentText) continue;
    if (normalizedHint && !record.hintHaystack.includes(normalizedHint)) {
      continue;
    }
    const code = extractCodeFromContent(record.contentText, {
      allowGenericFallback: Boolean(normalizedHint),
    });
    if (code && /^\d{4,8}$/.test(code)) {
      candidates.push({
        code,
        packageName: record.packageName,
        postTime: record.postTime,
        index,
      });
    }
  }

  if (candidates.length === 0) {
    return { matched: false };
  }

  // Prefer the newest notification when postTime is available, otherwise preserve order.
  candidates.sort((a, b) => {
    if (b.postTime !== a.postTime) return b.postTime - a.postTime;
    return a.index - b.index;
  });

  const best = candidates[0];
  return {
    matched: true,
    code: best.code,
    packageName: best.packageName,
  };
}

export function createAdbClient({
  host = process.env.ANDROID_ADB_HOST || "android",
  port = Number(process.env.ANDROID_ADB_PORT || 5555),
  adbBinary = process.env.ADB_BINARY || "adb",
  timeoutMs = 10_000,
  exec = defaultExec,
} = {}) {
  const target = validateAdbTarget(host, port);

  async function run(args, { maxBuffer = 8 * 1024 * 1024, timeout = timeoutMs } = {}) {
    const raw = await exec(adbBinary, args, {
      shell: false,
      timeoutMs: timeout,
      maxBuffer,
    });
    return normalizeExecResult(raw);
  }

  async function connect() {
    try {
      const { stdout, stderr } = await run(["connect", target.serial]);
      const output = `${stdout.toString("utf8")} ${stderr.toString("utf8")}`.trim();
      const connected = /\b(?:already\s+)?connected\s+to\b/i.test(output);
      return {
        connected,
        target: target.serial,
      };
    } catch {
      return {
        connected: false,
        target: target.serial,
      };
    }
  }

  async function isConnected() {
    try {
      const { stdout } = await run(["-s", target.serial, "get-state"]);
      return stdout.toString("utf8").trim() === "device";
    } catch {
      return false;
    }
  }

  async function getScreenSize() {
    const { stdout } = await run(["-s", target.serial, "shell", "wm", "size"]);
    const text = stdout.toString("utf8");
    const overrideMatch = /Override size:\s*(\d+)x(\d+)/i.exec(text);
    const physicalMatch = /Physical size:\s*(\d+)x(\d+)/i.exec(text);
    const match = overrideMatch || physicalMatch;
    if (!match) {
      throw new Error("Unable to parse Android screen size");
    }
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      width > MAX_COORDINATE ||
      height < 1 ||
      height > MAX_COORDINATE
    ) {
      throw new Error("Parsed Android screen size is out of bounds");
    }
    return { width, height };
  }

  async function screencapPng() {
    const { stdout } = await run(["-s", target.serial, "exec-out", "screencap", "-p"], {
      maxBuffer: 24 * 1024 * 1024,
    });
    if (!readPngDimensions(stdout)) {
      throw new Error("ADB screencap did not return a valid PNG image");
    }
    return stdout;
  }

  async function tap(x, y) {
    const vx = validateCoordinate(x, "x");
    const vy = validateCoordinate(y, "y");
    await run(["-s", target.serial, "shell", "input", "tap", String(vx), String(vy)]);
  }

  async function swipe(x1, y1, x2, y2, durationMs = 250) {
    const vx1 = validateCoordinate(x1, "x1");
    const vy1 = validateCoordinate(y1, "y1");
    const vx2 = validateCoordinate(x2, "x2");
    const vy2 = validateCoordinate(y2, "y2");
    const vd = validateSwipeDuration(durationMs);
    await run([
      "-s",
      target.serial,
      "shell",
      "input",
      "swipe",
      String(vx1),
      String(vy1),
      String(vx2),
      String(vy2),
      String(vd),
    ]);
  }

  async function keyEvent(name) {
    const keycode = validateKeyEvent(name);
    await run(["-s", target.serial, "shell", "input", "keyevent", keycode]);
  }

  async function inputText(text) {
    const safeArg = escapeAdbInputText(text);
    await run(["-s", target.serial, "shell", "input", "text", safeArg]);
  }

  async function extractNotificationOtp({ senderHint } = {}) {
    if (senderHint !== undefined && senderHint !== null && senderHint !== "") {
      if (typeof senderHint !== "string" || senderHint.length > 64) {
        throw new ValidationError("senderHint must be a string up to 64 characters");
      }
    }
    const { stdout } = await run(
      ["-s", target.serial, "shell", "dumpsys", "notification", "--noredact"],
      { maxBuffer: 16 * 1024 * 1024 },
    );
    return parseNotificationDumpForOtp(stdout.toString("utf8"), { senderHint });
  }

  async function listPackages({ thirdPartyOnly = true } = {}) {
    const args = ["-s", target.serial, "shell", "pm", "list", "packages"];
    if (thirdPartyOnly) {
      args.push("-3");
    }
    const { stdout } = await run(args, { maxBuffer: 8 * 1024 * 1024 });
    const lines = stdout.toString("utf8").split(/\r?\n/);
    const seen = new Set();
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const pkg = line.startsWith("package:") ? line.slice("package:".length).trim() : line;
      if (SAFE_PACKAGE_RE.test(pkg) && !pkg.startsWith("-") && !pkg.includes("..")) {
        seen.add(pkg);
      }
    }
    return [...seen].sort();
  }

  async function launchApp(packageName) {
    const validPkg = validatePackageName(packageName);
    const { stdout, stderr } = await run([
      "-s",
      target.serial,
      "shell",
      "monkey",
      "-p",
      validPkg,
      "-c",
      "android.intent.category.LAUNCHER",
      "1",
    ]);
    const combined = `${stdout.toString("utf8")}\n${stderr.toString("utf8")}`;
    if (/No activities found to run/i.test(combined)) {
      throw new Error(`No launchable activity found for package ${validPkg}`);
    }
    return { ok: true, packageName: validPkg };
  }

  async function installApkFile(localApkPath, { allowedDir = APK_TEMP_DIR, installTimeoutMs = 120_000 } = {}) {
    if (typeof localApkPath !== "string" || !localApkPath || !path.isAbsolute(localApkPath)) {
      throw new ValidationError("localApkPath must be an absolute path");
    }
    const resolvedAllowedDir = path.resolve(allowedDir);
    const resolvedPath = path.resolve(localApkPath);
    if (!resolvedPath.startsWith(`${resolvedAllowedDir}${path.sep}`)) {
      throw new ValidationError(`APK path must reside under ${resolvedAllowedDir}`);
    }
    if (!resolvedPath.toLowerCase().endsWith(".apk")) {
      throw new ValidationError("APK file must end with .apk");
    }

    let safeToUnlink = false;
    try {
      let stat;
      try {
        stat = await fs.lstat(resolvedPath);
      } catch {
        throw new ValidationError("APK file does not exist");
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new ValidationError("APK path must be a regular file");
      }
      const [realAllowedDir, realApkPath] = await Promise.all([
        fs.realpath(resolvedAllowedDir),
        fs.realpath(resolvedPath),
      ]);
      if (!realApkPath.startsWith(`${realAllowedDir}${path.sep}`)) {
        throw new ValidationError("APK realpath escapes allowed directory");
      }
      safeToUnlink = true;

      if (stat.size <= 0 || stat.size > MAX_APK_BYTES) {
        const err = new ValidationError(`APK file size must be between 1 and ${MAX_APK_BYTES} bytes`);
        err.status = 413;
        throw err;
      }

      const { stdout, stderr } = await run(
        ["-s", target.serial, "install", "-r", realApkPath],
        { timeout: installTimeoutMs, maxBuffer: 4 * 1024 * 1024 },
      );
      const output = `${stdout.toString("utf8")}\n${stderr.toString("utf8")}`.trim();
      const failureMatch = /Failure\s*\[([^\]]+)\]/i.exec(output);
      if (failureMatch) {
        throw new Error(`ADB install failed: ${failureMatch[1]}`);
      }
      return { ok: true, output };
    } finally {
      if (safeToUnlink) {
        await fs.unlink(resolvedPath).catch(() => {});
      }
    }
  }

  const deviceClients = new Map();

  const client = Object.freeze({
    target: target.serial,
    host: target.host,
    port: target.port,
    forDevice(deviceId) {
      const validId = validateDeviceId(deviceId, target.host);
      if (validId === target.host) {
        return client;
      }
      let cached = deviceClients.get(validId);
      if (!cached) {
        cached = createAdbClient({
          host: validId,
          port: 5555,
          adbBinary,
          timeoutMs,
          exec,
        });
        deviceClients.set(validId, cached);
      }
      return cached;
    },
    connect,
    isConnected,
    getScreenSize,
    screencapPng,
    tap,
    swipe,
    keyEvent,
    inputText,
    extractNotificationOtp,
    listPackages,
    launchApp,
    installApkFile,
  });

  return client;
}
