import { createHash, timingSafeEqual } from "node:crypto";

// A gateway principal is the channel-agnostic caller identity. Tokens produce a
// bearer principal; channel adapters (the browser UI, Telegram, Slack, ...) may
// hand the gateway a principal they already authenticated by other means.
export const GATEWAY_SCOPES = Object.freeze([
  "sessions:read",
  "sessions:write",
  "background:read",
  "background:write",
  "input:write",
]);

export function tokenFingerprint(token) {
  return createHash("sha256").update(String(token)).digest("hex").slice(0, 16);
}

export function bearerToken(req) {
  const header = String(req?.headers?.authorization || "");
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return match ? match[1] : null;
}

// Compare digests, never raw values: timingSafeEqual requires equal lengths and
// hashing keeps the comparison length constant for tokens of any size.
function matches(value, expected) {
  if (!expected || typeof value !== "string") return null;
  const provided = createHash("sha256").update(value).digest();
  if (provided.length !== expected.length) return null;
  return timingSafeEqual(provided, expected) ? value : null;
}

export function createGatewayAuth({
  token = null,
  scopes = GATEWAY_SCOPES,
} = {}) {
  const expected = token
    ? createHash("sha256").update(String(token)).digest()
    : null;
  const scopeList = Object.freeze([...scopes]);
  const principal = (value) =>
    Object.freeze({
      id: "gateway:" + tokenFingerprint(value),
      name: "gateway",
      source: "bearer",
      scopes: scopeList,
    });
  return {
    required: Boolean(expected),
    scopes: scopeList,
    // Authorize an incoming request that no channel adapter has pre-authenticated.
    authorize(req) {
      const value = matches(bearerToken(req), expected);
      return value ? principal(value) : null;
    },
    // Verify a token directly (used by non-HTTP callers and tests).
    verify(value) {
      const valid = matches(value, expected);
      return valid ? principal(valid) : null;
    },
  };
}

// A principal supplied by an adapter that already ran its own authentication
// (cookie + CSRF for the browser UI, a signed webhook for a chat channel, ...).
export function adapterPrincipal(
  id,
  { name = "channel", scopes = GATEWAY_SCOPES } = {},
) {
  return Object.freeze({
    id: String(id),
    name,
    source: "adapter",
    scopes: Object.freeze([...scopes]),
  });
}
