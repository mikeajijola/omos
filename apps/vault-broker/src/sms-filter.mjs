import { randomBytes } from "node:crypto";
import { DEFAULT_NAMESPACE, httpError, validateNamespace, verifyHmacSha256, wipeBuffer } from "./crypto.mjs";

const OTP_KEYWORD_BEFORE_RE =
  /(?:code|otp|verification|verify|passcode|pin|security|login|sign[- ]?in|2fa|mfa|one[- ]?time|confirm(?:ation)?|token|auth(?:entication)?)(?:[^\d]{0,24})(?<!\d)(\d{4,8})(?!\d)/i;

const OTP_KEYWORD_AFTER_RE =
  /(?<!\d)(\d{4,8})(?!\d)(?:[^\d]{0,24})(?:is your|verification|code|otp|passcode|pin|login|security|2fa|mfa)/i;

const ISOLATED_OTP_RE = /(?<!\d)(\d{4,8})(?!\d)/g;

function sanitizeSender(raw) {
  return String(raw || "unknown")
    .replace(/[\x00-\x1f\x7f\r\n]+/g, " ")
    .trim()
    .slice(0, 64) || "unknown";
}

/**
 * Extract ONLY a 4 to 8 digit numeric OTP code from raw SMS text.
 * Never returns surrounding prose (defends against SMS prompt injection).
 */
export function extractNumericOtp(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;

  const beforeMatch = OTP_KEYWORD_BEFORE_RE.exec(rawText);
  if (beforeMatch && /^\d{4,8}$/.test(beforeMatch[1])) {
    return beforeMatch[1];
  }

  const afterMatch = OTP_KEYWORD_AFTER_RE.exec(rawText);
  if (afterMatch && /^\d{4,8}$/.test(afterMatch[1])) {
    return afterMatch[1];
  }

  const candidates = [];
  let m;
  ISOLATED_OTP_RE.lastIndex = 0;
  while ((m = ISOLATED_OTP_RE.exec(rawText)) !== null) {
    candidates.push(m[1]);
  }
  if (candidates.length === 0) return null;

  // Prefer 6-digit codes (standard TOTP/SMS OTP length), then 8, 5, 7, 4.
  const preferred =
    candidates.find((c) => c.length === 6) ||
    candidates.find((c) => c.length === 8) ||
    candidates.find((c) => c.length === 5) ||
    candidates[0];

  return /^\d{4,8}$/.test(preferred) ? preferred : null;
}

/**
 * Parse generic JSON, Twilio form-urlencoded/JSON, Telnyx JSON, or SIM-relay payloads.
 */
export function parseSmsWebhookPayload(rawBody, contentType = "application/json") {
  const ct = String(contentType || "").toLowerCase();
  const text = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || "");

  if (ct.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(text);
    const sender = params.get("From") || params.get("from") || params.get("sender") || params.get("number") || "unknown";
    const body = params.get("Body") || params.get("body") || params.get("text") || params.get("message") || params.get("sms") || "";
    const receivedAt = params.get("receivedAt") || params.get("Timestamp") || new Date().toISOString();
    const namespace = params.get("namespace") || null;
    return { sender: sanitizeSender(sender), body: String(body), receivedAt: String(receivedAt), namespace };
  }

  let parsed;
  try {
    parsed = JSON.parse(text || "{}");
  } catch {
    throw httpError(400, "Malformed SMS webhook payload", "INVALID_SMS_PAYLOAD");
  }
  if (!parsed || typeof parsed !== "object") {
    throw httpError(400, "SMS webhook payload must be an object", "INVALID_SMS_PAYLOAD");
  }

  // Telnyx nested webhook shape: { data: { payload: { from: { phone_number }, text, received_at } } }
  const telnyx = parsed?.data?.payload;
  if (telnyx && typeof telnyx === "object") {
    const sender = telnyx.from?.phone_number || telnyx.from || "unknown";
    const body = telnyx.text || telnyx.body || "";
    const receivedAt = telnyx.received_at || parsed.data?.occurred_at || new Date().toISOString();
    const namespace = parsed.namespace || telnyx.namespace || null;
    return { sender: sanitizeSender(sender), body: String(body), receivedAt: String(receivedAt), namespace };
  }

  // Generic JSON / Twilio JSON / SIM-relay JSON
  const sender =
    parsed.from?.phone_number ||
    parsed.from ||
    parsed.From ||
    parsed.sender ||
    parsed.number ||
    "unknown";
  const body =
    parsed.body ??
    parsed.Body ??
    parsed.text ??
    parsed.message ??
    parsed.content ??
    parsed.sms ??
    "";
  const receivedAt =
    parsed.receivedAt || parsed.received_at || parsed.timestamp || new Date().toISOString();
  const namespace = parsed.namespace || null;

  return {
    sender: sanitizeSender(sender),
    body: String(body),
    receivedAt: String(receivedAt),
    namespace,
  };
}

function siteBrandTokens(site) {
  if (!site || typeof site !== "string") return [];
  const cleaned = site.toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
  return cleaned
    .split(".")
    .map((part) => part.trim())
    .filter((part) => part.length >= 3 && !["www", "com", "org", "net", "app", "auth", "login", "sso"].includes(part));
}

/**
 * In-memory Matched-OTP SMS Filter.
 * - Verifies HMAC-SHA256 webhook signature (`X-Vault-Signature`).
 * - Extracts ONLY a 4-8 digit numeric OTP code and immediately discards raw SMS body text.
 * - Stores `{ code, sender, expiresAt }` in RAM with 120s TTL and one-time consumption.
 */
export function createSmsFilter({
  webhookSecret = null,
  allowUnsigned = false,
  ttlMs = 120_000,
  now = () => Date.now(),
  maxPending = 100,
} = {}) {
  /** @type {Array<{ id: string, code: string, sender: string, namespace: string, receivedAt: string, expiresAt: number }>} */
  const pending = [];

  function pruneExpired() {
    const current = now();
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i].expiresAt <= current) {
        pending.splice(i, 1);
      }
    }
  }

  return {
    ingestWebhook({ rawBody, contentType = "application/json", signatureHeader = "", namespace = null } = {}) {
      const ownsBuf = !Buffer.isBuffer(rawBody);
      const rawBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ""), "utf8");

      try {
        if (webhookSecret) {
          const valid = verifyHmacSha256(webhookSecret, rawBuf, signatureHeader);
          if (!valid) {
            throw httpError(401, "Invalid or missing X-Vault-Signature header", "INVALID_SIGNATURE");
          }
        } else if (!allowUnsigned) {
          throw httpError(
            503,
            "SMS webhook secret is not configured; unsigned requests are rejected",
            "WEBHOOK_UNCONFIGURED",
          );
        }

        const parsed = parseSmsWebhookPayload(rawBuf, contentType);
        const bodyNamespace = parsed.namespace ? validateNamespace(parsed.namespace) : null;
        const explicitNamespace = namespace ? validateNamespace(namespace) : null;
        if (bodyNamespace && explicitNamespace && bodyNamespace !== explicitNamespace) {
          throw httpError(
            403,
            "NamespaceForbidden: webhook namespace does not match request namespace",
            "NamespaceForbidden",
          );
        }
        const effectiveNamespace = explicitNamespace || bodyNamespace || DEFAULT_NAMESPACE;
        const code = extractNumericOtp(parsed.body);
        // Raw SMS body text is intentionally never stored or returned.
        const sender = parsed.sender;
        const current = now();
        const expiresAt = current + ttlMs;

        pruneExpired();

        if (code) {
          while (pending.length >= maxPending) {
            pending.shift();
          }
          pending.push({
            id: randomBytes(8).toString("hex"),
            code,
            sender,
            namespace: effectiveNamespace,
            receivedAt: parsed.receivedAt,
            expiresAt,
          });
        }

        return {
          accepted: true,
          hasOtp: Boolean(code),
          sender,
          namespace: effectiveNamespace,
          expiresAt: new Date(expiresAt).toISOString(),
        };
      } finally {
        if (ownsBuf) wipeBuffer(rawBuf);
      }
    },

    /**
     * Broker-internal only: consume and immediately delete a matched 4-8 digit numeric OTP
     * strictly within the requested namespace.
     */
    consumeMatchedOtp({ site = "", senderHint = "", namespace = DEFAULT_NAMESPACE } = {}) {
      pruneExpired();
      const targetNamespace = validateNamespace(namespace);
      if (pending.length === 0) return null;

      const hint = String(senderHint || "").trim().toLowerCase();
      if (hint) {
        for (let i = pending.length - 1; i >= 0; i--) {
          if (pending[i].namespace !== targetNamespace) continue;
          if (pending[i].sender.toLowerCase().includes(hint)) {
            const [matched] = pending.splice(i, 1);
            return { code: matched.code, sender: matched.sender };
          }
        }
        return null;
      }

      const tokens = siteBrandTokens(site);
      if (tokens.length > 0) {
        for (let i = pending.length - 1; i >= 0; i--) {
          if (pending[i].namespace !== targetNamespace) continue;
          const lowerSender = pending[i].sender.toLowerCase();
          if (tokens.some((tok) => lowerSender.includes(tok))) {
            const [matched] = pending.splice(i, 1);
            return { code: matched.code, sender: matched.sender };
          }
        }
      }

      // Fallback when sender is a numeric shortcode/phone number: consume newest unexpired OTP in this namespace.
      for (let i = pending.length - 1; i >= 0; i--) {
        if (pending[i].namespace !== targetNamespace) continue;
        const [matched] = pending.splice(i, 1);
        return { code: matched.code, sender: matched.sender };
      }
      return null;
    },

    /**
     * Safe diagnostic helper for status/tests — NEVER exposes codes or raw messages.
     */
    pendingSummary({ namespace = null } = {}) {
      pruneExpired();
      const filterNs = namespace ? validateNamespace(namespace) : null;
      return pending
        .filter((entry) => !filterNs || entry.namespace === filterNs)
        .map((entry) => ({
          sender: entry.sender,
          namespace: entry.namespace,
          expiresAt: new Date(entry.expiresAt).toISOString(),
        }));
    },
  };
}
