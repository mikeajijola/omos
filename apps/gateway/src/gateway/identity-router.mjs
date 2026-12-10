import {
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const FLEET_ROLES = Object.freeze([
  "owner",
  "org_admin",
  "user_admin",
  "auditor",
  "member",
]);

const FLEET_ROLE_SET = new Set(FLEET_ROLES);

export const APP_TICKET_SCOPE = "workspace_app";
export const APP_TICKET_PREFIX = "omos_at1";
export const DEFAULT_APP_TICKET_TTL_MS = 15 * 60 * 1000;

export const FLEET_PERMISSIONS = Object.freeze({
  "admin.users.manage": Object.freeze(["owner", "org_admin", "user_admin"]),
  "admin.roles.assign": Object.freeze(["owner", "org_admin"]),
  "admin.sandboxes.manage": Object.freeze(["owner", "org_admin"]),
  "admin.audit.read": Object.freeze(["owner", "org_admin", "auditor"]),
  "admin.company_truth.approve": Object.freeze(["owner", "org_admin"]),
});

// Single DNS-1123 label: 1..63 chars, lowercase alphanumeric + internal hyphens.
const DNS_1123_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const UNSAFE_HOST_CHARS_RE = /[\s/\\@?#%]/;

function httpError(status, message, code = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
  });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {}
  fs.renameSync(tmpPath, filePath);
}

export function normalizeFleetRole(
  role,
  { fallback = "member", strict = false } = {},
) {
  if (role === undefined || role === null || role === "") {
    if (strict) {
      throw httpError(
        400,
        `Invalid fleetRole: must be one of ${FLEET_ROLES.join(", ")}`,
        "InvalidFleetRole",
      );
    }
    return fallback;
  }
  const clean = String(role).trim().toLowerCase();
  if (FLEET_ROLE_SET.has(clean)) {
    return clean;
  }
  if (strict) {
    throw httpError(
      400,
      `Invalid fleetRole "${role}": must be one of ${FLEET_ROLES.join(", ")}`,
      "InvalidFleetRole",
    );
  }
  return fallback;
}

export function parseDisableOwnerWorkspaceAccess(
  env = process.env,
  explicit = undefined,
) {
  if (typeof explicit === "boolean") return explicit;
  const raw = env?.OMOS_DISABLE_OWNER_WORKSPACE_ACCESS;
  if (raw === undefined || raw === null || raw === "") return true;
  const lowered = String(raw).trim().toLowerCase();
  if (lowered === "false" || lowered === "0" || lowered === "no") return false;
  return true;
}

/**
 * Coder-grade RBAC permission matrix with strict owner privacy lockout.
 *
 * When `disableOwnerWorkspaceAccess` is true (the default), `workspace.access`
 * is strictly limited to `callerActorId === targetActorId`, so even `owner` and
 * `org_admin` cannot open another employee's personal workspace, browser, or
 * personal Vault.
 */
export function canPerform(
  actorRole,
  action,
  {
    targetActorId = null,
    callerActorId = null,
    disableOwnerWorkspaceAccess = true,
  } = {},
) {
  const role = typeof actorRole === "string" ? actorRole.trim().toLowerCase() : "";
  if (!FLEET_ROLE_SET.has(role)) return false;

  const normalizedAction = typeof action === "string" ? action.trim() : "";
  if (!normalizedAction) return false;

  if (normalizedAction === "workspace.access") {
    const caller =
      typeof callerActorId === "string" ? callerActorId.trim() : "";
    const target =
      typeof targetActorId === "string" ? targetActorId.trim() : "";
    if (!caller || !target) return false;
    if (caller === target) return true;
    if (disableOwnerWorkspaceAccess !== false) return false;
    return role === "owner" || role === "org_admin";
  }

  const allowedRoles = FLEET_PERMISSIONS[normalizedAction];
  if (!allowedRoles) return false;
  return allowedRoles.includes(role);
}

function normalizeHostOnly(rawHost) {
  if (typeof rawHost !== "string") return null;
  const trimmed = rawHost.trim();
  if (!trimmed || UNSAFE_HOST_CHARS_RE.test(trimmed)) return null;
  if (trimmed.includes("..")) return null;

  let hostname = trimmed;
  const colonIdx = hostname.lastIndexOf(":");
  if (colonIdx !== -1) {
    // Reject IPv6 brackets or multiple colons.
    if (hostname.indexOf(":") !== colonIdx) return null;
    const portStr = hostname.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portStr)) return null;
    const portNum = Number(portStr);
    if (portNum < 1 || portNum > 65535) return null;
    hostname = hostname.slice(0, colonIdx);
  }

  hostname = hostname.toLowerCase();
  if (!hostname || hostname.length > 253) return null;
  if (hostname.startsWith(".") || hostname.endsWith(".")) return null;
  return hostname;
}

function isValidDnsDomain(domain) {
  if (!domain || domain.length > 253) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => DNS_1123_LABEL_RE.test(label));
}

/**
 * Safely parses a wildcard app subdomain against `*.apps.example.com` or
 * `*-apps.example.com`.
 *
 * Accepted host shapes:
 *   - `<actorId>.apps.example.com`        -> { app: "workspace", actorId }
 *   - `<app>--<actorId>.apps.example.com` -> { app, actorId }
 *   - `<actorId>-apps.example.com`        -> { app: "workspace", actorId }
 *   - `<app>--<actorId>-apps.example.com` -> { app, actorId }
 *
 * Rejects path traversal, multi-level subdomains, mismatched suffixes,
 * non-DNS-1123 labels, and malformed patterns by returning `null`.
 */
export function parseWildcardAppHost(host, wildcardPattern) {
  if (typeof wildcardPattern !== "string") return null;
  const pattern = wildcardPattern.trim().toLowerCase();
  if (!pattern || UNSAFE_HOST_CHARS_RE.test(pattern)) return null;
  if (!pattern.startsWith("*.") && !pattern.startsWith("*-")) return null;
  if (pattern.indexOf("*", 1) !== -1) return null;

  const isDashWildcard = pattern.startsWith("*-");
  const suffix = pattern.slice(1); // ".apps.example.com" or "-apps.example.com"
  const suffixDomain = suffix.slice(1); // "apps.example.com"
  if (!isValidDnsDomain(suffixDomain)) return null;

  const normalizedHost = normalizeHostOnly(host);
  if (!normalizedHost) return null;

  // Validate full host DNS labels first.
  const fullLabels = normalizedHost.split(".");
  if (!fullLabels.every((label) => DNS_1123_LABEL_RE.test(label))) return null;

  // Exact suffix match required.
  if (!normalizedHost.endsWith(suffix)) return null;
  const prefix = normalizedHost.slice(0, normalizedHost.length - suffix.length);
  if (!prefix) return null;

  // For dot-wildcard, prefix must be a single DNS-1123 label (no nested dots).
  // For dash-wildcard, prefix must also be a single DNS-1123 label and the
  // combined first host label was already verified as <= 63 chars above.
  if (prefix.includes(".")) return null;
  if (!DNS_1123_LABEL_RE.test(prefix)) return null;

  let app = "workspace";
  let actorId = prefix;

  if (prefix.includes("--")) {
    const parts = prefix.split("--");
    if (parts.length !== 2) return null;
    const [rawApp, rawActor] = parts;
    if (!DNS_1123_LABEL_RE.test(rawApp) || !DNS_1123_LABEL_RE.test(rawActor)) {
      return null;
    }
    app = rawApp;
    actorId = rawActor;
  }

  return {
    host: normalizedHost,
    app,
    actorId,
    label: prefix,
    pattern,
    mode: isDashWildcard ? "dash" : "dot",
  };
}

function normalizeSecret(secret) {
  if (Buffer.isBuffer(secret) && secret.length > 0) return secret;
  if (typeof secret === "string" && secret.length > 0) {
    return Buffer.from(secret, "utf8");
  }
  throw httpError(
    500,
    "App ticket signing secret is not configured",
    "MissingSigningSecret",
  );
}

/**
 * Mints an HMAC-SHA256 signed, subdomain-scoped app ticket.
 * Bound strictly to `{ scope: "workspace_app", actorId, app, host, grantEpoch, exp }`.
 */
export function issueAppTicket({
  actorId,
  app = "workspace",
  host,
  grantEpoch = 1,
  ttlMs = DEFAULT_APP_TICKET_TTL_MS,
  secret,
  now = () => Date.now(),
}) {
  const cleanActorId = typeof actorId === "string" ? actorId.trim() : "";
  if (!cleanActorId) {
    throw httpError(400, "actorId is required to issue an app ticket", "InvalidActorId");
  }
  const cleanApp = typeof app === "string" && app.trim() ? app.trim().toLowerCase() : "workspace";
  if (!DNS_1123_LABEL_RE.test(cleanApp)) {
    throw httpError(400, "app must be a valid DNS-1123 label", "InvalidAppName");
  }
  const normalizedHost = normalizeHostOnly(host);
  if (!normalizedHost) {
    throw httpError(400, "A valid host is required to issue an app ticket", "InvalidAppHost");
  }
  if (!Number.isInteger(grantEpoch) || grantEpoch < 1) {
    throw httpError(400, "grantEpoch must be a positive integer", "InvalidGrantEpoch");
  }
  const ttl = Number(ttlMs);
  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw httpError(400, "ttlMs must be a positive number", "InvalidTicketTtl");
  }

  const key = normalizeSecret(secret);
  const iat = now();
  const exp = iat + Math.floor(ttl);
  const payload = {
    v: 1,
    scope: APP_TICKET_SCOPE,
    actorId: cleanActorId,
    app: cleanApp,
    host: normalizedHost,
    grantEpoch,
    iat,
    exp,
    jti: randomBytes(12).toString("base64url"),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigB64 = createHmac("sha256", key).update(payloadB64).digest("base64url");
  return `${APP_TICKET_PREFIX}.${payloadB64}.${sigB64}`;
}

function finalizeActorVerification(payload, actorCheck) {
  if (actorCheck === true) {
    return {
      valid: true,
      reason: "ok",
      scope: payload.scope,
      actorId: payload.actorId,
      app: payload.app,
      host: payload.host,
      grantEpoch: payload.grantEpoch,
      iat: payload.iat,
      exp: payload.exp,
    };
  }
  if (actorCheck && typeof actorCheck === "object" && actorCheck.valid === true) {
    return {
      valid: true,
      reason: "ok",
      scope: payload.scope,
      actorId: payload.actorId,
      app: payload.app,
      host: payload.host,
      grantEpoch: payload.grantEpoch,
      iat: payload.iat,
      exp: payload.exp,
    };
  }
  const reason =
    actorCheck && typeof actorCheck === "object" && typeof actorCheck.reason === "string"
      ? actorCheck.reason
      : "actor_revoked";
  return {
    valid: false,
    reason,
    actorId: payload.actorId,
    host: payload.host,
  };
}

/**
 * Verifies a subdomain-scoped app ticket with constant-time HMAC verification,
 * expiry check, exact host binding check, and live `verifyActor(actorId, grantEpoch)`.
 */
export function verifyAppTicket(
  ticket,
  {
    expectedHost,
    verifyActor = null,
    secret,
    now = () => Date.now(),
  } = {},
) {
  if (typeof ticket !== "string" || !ticket.trim()) {
    return { valid: false, reason: "missing_ticket" };
  }
  const normalizedExpectedHost = normalizeHostOnly(expectedHost);
  if (!normalizedExpectedHost) {
    return { valid: false, reason: "invalid_expected_host" };
  }

  let key;
  try {
    key = normalizeSecret(secret);
  } catch {
    return { valid: false, reason: "missing_signing_secret" };
  }

  const parts = ticket.trim().split(".");
  if (parts.length !== 3 || parts[0] !== APP_TICKET_PREFIX) {
    return { valid: false, reason: "malformed_ticket" };
  }
  const [, payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) {
    return { valid: false, reason: "malformed_ticket" };
  }

  let providedSig;
  try {
    providedSig = Buffer.from(sigB64, "base64url");
  } catch {
    return { valid: false, reason: "invalid_signature" };
  }
  const expectedSig = createHmac("sha256", key).update(payloadB64).digest();
  if (
    providedSig.length !== expectedSig.length ||
    !timingSafeEqual(providedSig, expectedSig)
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
    payload.scope !== APP_TICKET_SCOPE ||
    typeof payload.actorId !== "string" ||
    !payload.actorId ||
    typeof payload.app !== "string" ||
    !payload.app ||
    typeof payload.host !== "string" ||
    !payload.host ||
    !Number.isInteger(payload.grantEpoch) ||
    payload.grantEpoch < 1 ||
    !Number.isFinite(payload.exp)
  ) {
    return { valid: false, reason: "invalid_payload_claims" };
  }

  if (now() >= payload.exp) {
    return {
      valid: false,
      reason: "ticket_expired",
      actorId: payload.actorId,
      host: payload.host,
    };
  }

  if (payload.host !== normalizedExpectedHost) {
    return {
      valid: false,
      reason: "host_mismatch",
      actorId: payload.actorId,
      expectedHost: normalizedExpectedHost,
      ticketHost: payload.host,
    };
  }

  if (typeof verifyActor === "function") {
    const actorCheck = verifyActor(payload.actorId, payload.grantEpoch);
    if (actorCheck && typeof actorCheck.then === "function") {
      return actorCheck.then((resolved) =>
        finalizeActorVerification(payload, resolved),
      );
    }
    return finalizeActorVerification(payload, actorCheck);
  }

  return finalizeActorVerification(payload, true);
}

/**
 * Coder's `/api/v2/applications/auth-redirect` flow:
 * 1. Validates `redirectUri` is http(s), has no credentials, and does NOT point
 *    to the primary Control Plane origin (HTTP 400).
 * 2. Validates the target host matches `wildcardPattern` and DNS-1123 rules (HTTP 400).
 * 3. Enforces RBAC + owner workspace privacy lockout via `canPerform` (HTTP 403).
 * 4. Mints a subdomain-scoped app ticket and appends `?omos_app_ticket=...`.
 */
export function buildAppRedirectUrl({
  redirectUri,
  callerActorId,
  callerRole = "member",
  grantEpoch = 1,
  wildcardPattern,
  disableOwnerWorkspaceAccess = true,
  primaryOrigin = null,
  ttlMs = DEFAULT_APP_TICKET_TTL_MS,
  secret,
  now = () => Date.now(),
}) {
  if (typeof redirectUri !== "string" || !redirectUri.trim()) {
    throw httpError(400, "redirect_uri is required", "MissingRedirectUri");
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(redirectUri.trim());
  } catch {
    throw httpError(400, "Invalid redirect_uri", "InvalidRedirectUri");
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw httpError(
      400,
      "redirect_uri must use http or https scheme",
      "InvalidRedirectScheme",
    );
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw httpError(
      400,
      "redirect_uri must not contain embedded credentials",
      "InvalidRedirectUri",
    );
  }

  if (primaryOrigin) {
    let parsedPrimary;
    try {
      parsedPrimary = new URL(primaryOrigin);
    } catch {
      parsedPrimary = null;
    }
    if (parsedPrimary) {
      const targetHost = parsedUrl.hostname.toLowerCase();
      const primaryHost = parsedPrimary.hostname.toLowerCase();
      if (
        parsedUrl.origin.toLowerCase() === parsedPrimary.origin.toLowerCase() ||
        targetHost === primaryHost
      ) {
        throw httpError(
          400,
          "redirect_uri must not target the primary Control Plane origin",
          "PrimaryOriginDisallowed",
        );
      }
    }
  }

  if (typeof wildcardPattern !== "string" || !wildcardPattern.trim()) {
    throw httpError(
      503,
      "Wildcard app domain (OMOS_WILDCARD_APP_HOST) is not configured",
      "WildcardHostNotConfigured",
    );
  }

  const parsedHost = parseWildcardAppHost(parsedUrl.hostname, wildcardPattern);
  if (!parsedHost) {
    throw httpError(
      400,
      `redirect_uri host "${parsedUrl.hostname}" does not match allowed wildcard pattern "${wildcardPattern}"`,
      "InvalidAppHost",
    );
  }

  const allowed = canPerform(callerRole, "workspace.access", {
    callerActorId,
    targetActorId: parsedHost.actorId,
    disableOwnerWorkspaceAccess,
  });
  if (!allowed) {
    throw httpError(
      403,
      `Access to workspace "${parsedHost.actorId}" is forbidden`,
      "WorkspaceAccessForbidden",
    );
  }

  const ticket = issueAppTicket({
    actorId: parsedHost.actorId,
    app: parsedHost.app,
    host: parsedHost.host,
    grantEpoch,
    ttlMs,
    secret,
    now,
  });

  parsedUrl.searchParams.set("omos_app_ticket", ticket);
  const expiresAt = new Date(now() + Math.floor(Number(ttlMs))).toISOString();

  return {
    redirectUrl: parsedUrl.toString(),
    ticket,
    host: parsedHost.host,
    app: parsedHost.app,
    actorId: parsedHost.actorId,
    grantEpoch,
    expiresAt,
  };
}

export class IdentityRouter {
  constructor({
    stateDir = null,
    env = process.env,
    actors = null,
    signingSecret = null,
    wildcardPattern = null,
    primaryOrigin = null,
    disableOwnerWorkspaceAccess = undefined,
    defaultTicketTtlMs = DEFAULT_APP_TICKET_TTL_MS,
    now = () => Date.now(),
  } = {}) {
    this.env = env;
    this.actors = actors;
    this.now = now;
    this.stateDir = stateDir;
    this.wildcardPattern =
      wildcardPattern ||
      env?.OMOS_WILDCARD_APP_HOST ||
      null;
    this.primaryOrigin =
      primaryOrigin ||
      env?.OMOS_PUBLIC_ORIGIN ||
      null;
    this.disableOwnerWorkspaceAccess = parseDisableOwnerWorkspaceAccess(
      env,
      disableOwnerWorkspaceAccess,
    );
    this.defaultTicketTtlMs = defaultTicketTtlMs;
    this._secret = this._loadOrCreateSecret(signingSecret);
  }

  _loadOrCreateSecret(explicitSecret) {
    if (explicitSecret) return normalizeSecret(explicitSecret);
    if (this.env?.OMOS_APP_TICKET_SECRET) {
      return normalizeSecret(this.env.OMOS_APP_TICKET_SECRET);
    }
    if (this.stateDir) {
      const secretPath = path.join(this.stateDir, "app-ticket-secret.json");
      if (fs.existsSync(secretPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(secretPath, "utf8"));
          if (typeof parsed?.secretHex === "string" && parsed.secretHex.length >= 32) {
            return Buffer.from(parsed.secretHex, "hex");
          }
        } catch {}
      }
      const generated = randomBytes(32);
      try {
        writeJsonAtomic(secretPath, {
          version: "omos.app-ticket-secret/v1",
          algorithm: "hmac-sha256",
          secretHex: generated.toString("hex"),
          createdAt: new Date(this.now()).toISOString(),
        });
      } catch {}
      return generated;
    }
    return randomBytes(32);
  }

  canPerform(actorRole, action, options = {}) {
    return canPerform(actorRole, action, {
      disableOwnerWorkspaceAccess: this.disableOwnerWorkspaceAccess,
      ...options,
    });
  }

  parseWildcardAppHost(host, wildcardPattern = this.wildcardPattern) {
    return parseWildcardAppHost(host, wildcardPattern);
  }

  defaultVerifyActor(actorId, grantEpoch) {
    if (!this.actors) return { valid: true };
    const actor = this.actors.getActor(actorId);
    if (!actor) return { valid: false, reason: "actor_not_found" };
    if (actor.status === "revoked") {
      return { valid: false, reason: "actor_revoked" };
    }
    if (actor.grantEpoch !== grantEpoch) {
      return { valid: false, reason: "grant_epoch_superseded" };
    }
    return { valid: true };
  }

  issueAppTicket({
    actorId,
    app = "workspace",
    host,
    grantEpoch = 1,
    ttlMs = this.defaultTicketTtlMs,
  }) {
    return issueAppTicket({
      actorId,
      app,
      host,
      grantEpoch,
      ttlMs,
      secret: this._secret,
      now: this.now,
    });
  }

  verifyAppTicket(ticket, { expectedHost, verifyActor } = {}) {
    const checker =
      verifyActor !== undefined
        ? verifyActor
        : (actorId, grantEpoch) => this.defaultVerifyActor(actorId, grantEpoch);
    return verifyAppTicket(ticket, {
      expectedHost,
      verifyActor: checker,
      secret: this._secret,
      now: this.now,
    });
  }

  buildAppRedirectUrl({
    redirectUri,
    callerActorId,
    callerRole = "member",
    grantEpoch = 1,
    wildcardPattern = this.wildcardPattern,
    disableOwnerWorkspaceAccess = this.disableOwnerWorkspaceAccess,
    primaryOrigin = this.primaryOrigin,
    ttlMs = this.defaultTicketTtlMs,
  }) {
    return buildAppRedirectUrl({
      redirectUri,
      callerActorId,
      callerRole,
      grantEpoch,
      wildcardPattern,
      disableOwnerWorkspaceAccess,
      primaryOrigin,
      ttlMs,
      secret: this._secret,
      now: this.now,
    });
  }
}

export function createIdentityRouter(options = {}) {
  return new IdentityRouter(options);
}
