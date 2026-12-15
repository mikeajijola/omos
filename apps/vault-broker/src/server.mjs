import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import {
  DEFAULT_NAMESPACE,
  deriveCanonicalId,
  httpError,
  normalizeSite,
  parseNamespace,
  timingSafeEqualSecret,
  validateCanonicalId,
  validateNamespace,
  validateNeoServiceName,
  wipeBuffer,
} from "./crypto.mjs";
import { generateTotp, normalizeTotpConfig } from "./totp.mjs";
import { validatePolicy } from "./backends/local-envelope.mjs";
import {
  buildEnvBrandingFallback,
  createBrandingResolver,
  DEFAULT_BRANDING_CACHE_TTL_MS,
  DEFAULT_BRANDING_TIMEOUT_MS,
} from "./branding.mjs";

const MAX_BODY_BYTES = 128 * 1024; // 128 KiB hard cap for broker/card payloads
const DEFAULT_LOGIN_REQUEST_TTL_MS = 15 * 60 * 1000;
const DEFAULT_CARD_TTL_MS = 15 * 60 * 1000;
const DEFAULT_NOTIFY_TIMEOUT_MS = 3000;
const ANDROID_SURFACE_RE = /(?:android|phone|instagram|whatsapp|tiktok|okta[\s._-]*verify)/i;

function detectSurface({ surface = "", site = "", reason = "" } = {}) {
  const explicit = String(surface || "").trim().toLowerCase();
  if (explicit === "android") return "android";
  const haystack = `${site || ""} ${reason || ""}`;
  if (ANDROID_SURFACE_RE.test(haystack)) return "android";
  return "web";
}

export const DEFAULT_HIGH_RISK_SITES = Object.freeze([
  "accounts.google.com",
  "mail.google.com",
  "myaccount.google.com",
  "console.cloud.google.com",
  "signin.aws.amazon.com",
  "console.aws.amazon.com",
  "portal.azure.com",
  "github.com",
  "paypal.com",
  "stripe.com",
  "dashboard.stripe.com",
  "wise.com",
  "revolut.com",
  "monzo.com",
  "chase.com",
  "hsbc.co.uk",
  "barclays.co.uk",
  "lloydsbank.co.uk",
  "natwest.com",
  "1password.com",
  "vault.bitwarden.com",
  "bitwarden.com",
  "dashlane.com",
  "okta.com",
]);

function baseSecurityHeaders() {
  return {
    "cache-control": "no-store",
    pragma: "no-cache",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
  };
}

const PASSWORD_TOGGLE_SCRIPT = `(function(){var b=document.getElementById("toggle-password"),i=document.getElementById("password");if(!b||!i)return;b.hidden=false;b.addEventListener("click",function(){var s=i.type==="password";i.type=s?"text":"password";b.textContent=s?"Hide":"Show";b.setAttribute("aria-pressed",s?"true":"false");b.setAttribute("aria-label",s?"Hide password":"Show password");});})();`;
const PASSWORD_TOGGLE_SCRIPT_HASH = createHash("sha256")
  .update(PASSWORD_TOGGLE_SCRIPT, "utf8")
  .digest("base64");

function cardSecurityHeaders({ hasExternalImage = false, includeToggleScript = false } = {}) {
  const imgSrc = hasExternalImage ? "'self' data: https:" : "'self' data:";
  const directives = [
    "default-src 'none'",
    `img-src ${imgSrc}`,
    "style-src 'unsafe-inline'",
    ...(includeToggleScript ? [`script-src 'sha256-${PASSWORD_TOGGLE_SCRIPT_HASH}'`] : []),
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ];
  return {
    ...baseSecurityHeaders(),
    "content-security-policy": directives.join("; "),
  };
}

function sendJson(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    ...baseSecurityHeaders(),
    "content-type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(data));
}

function sendHtml(res, status, html, cspOptions = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    ...cardSecurityHeaders(cspOptions),
    "content-type": "text/html; charset=utf-8",
  });
  res.end(html);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function hashToken(token) {
  return createHash("sha256").update(String(token), "utf8").digest("hex");
}

function extractBearerToken(req) {
  const header = String(req?.headers?.authorization || "");
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return match ? match[1] : null;
}

async function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      for (const c of chunks) wipeBuffer(c);
      wipeBuffer(buf);
      throw httpError(413, "Request body too large", "BODY_TOO_LARGE");
    }
    chunks.push(buf);
  }
  const merged = Buffer.concat(chunks);
  for (const c of chunks) wipeBuffer(c);
  return merged;
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  try {
    const text = raw.toString("utf8").trim();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw httpError(400, "JSON body must be an object", "INVALID_JSON");
      }
      return parsed;
    } catch (err) {
      if (err?.status) throw err;
      throw httpError(400, "Malformed JSON request body", "INVALID_JSON");
    }
  } finally {
    wipeBuffer(raw);
  }
}

function parseCardSubmission(rawBuf, contentType) {
  const ct = String(contentType || "").toLowerCase();
  const text = rawBuf.toString("utf8");
  if (ct.includes("application/json")) {
    let parsed;
    try {
      parsed = JSON.parse(text || "{}");
    } catch {
      throw httpError(400, "Malformed JSON card submission", "INVALID_JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw httpError(400, "Card submission must be an object", "INVALID_INPUT");
    }
    return {
      id: parsed.id ? String(parsed.id).trim() : "",
      site: parsed.site ? String(parsed.site).trim() : "",
      username: parsed.username !== undefined && parsed.username !== null ? String(parsed.username) : "",
      password: parsed.password !== undefined && parsed.password !== null ? String(parsed.password) : "",
      totpSecret:
        parsed.totpSecret ?? parsed.totp ?? parsed.totpUri ?? "",
      policy: parsed.policy ? String(parsed.policy).trim() : "",
    };
  }

  const params = new URLSearchParams(text);
  return {
    id: (params.get("id") || "").trim(),
    site: (params.get("site") || "").trim(),
    username: params.get("username") ?? "",
    password: params.get("password") ?? "",
    totpSecret: params.get("totpSecret") ?? params.get("totp") ?? "",
    policy: (params.get("policy") || "").trim(),
  };
}

function generateTotpFromBuffer(totpBuf, timestamp) {
  if (!totpBuf || totpBuf.length === 0) return null;
  const raw = totpBuf.toString("utf8").trim();
  if (!raw) return null;
  if (raw.startsWith("{")) {
    const parsed = JSON.parse(raw);
    return generateTotp(parsed, { timestamp });
  }
  return generateTotp(raw, { timestamp });
}

function hasExternalBrandingImage(branding) {
  const logo = String(branding?.logoSrc || "");
  const fav = String(branding?.faviconSrc || "");
  return logo.startsWith("https://") || fav.startsWith("https://");
}

function renderBrandVarsCss(branding) {
  const p = branding?.palette || buildEnvBrandingFallback({}).palette;
  const safe = (v) => String(v || "").replace(/[;<>{}]/g, "");
  return `:root {
  --brand-accent: ${safe(p.accent)};
  --brand-accent-hover: ${safe(p.accentHover)};
  --brand-accent-soft: ${safe(p.accentSoft)};
  --brand-accent-ring: ${safe(p.accentRing)};
  --brand-accent-fg: ${safe(p.accentFg)};
  --brand-badge-text: ${safe(p.badgeText)};
  --brand-surface: ${safe(p.surface)};
}`;
}

function renderBrandHeaderHtml(branding) {
  const companyName = branding?.companyName || "OmniSeed";
  const tagline = branding?.tagline || "";
  const logoSrc = branding?.logoSrc || "";
  const safeCompany = escapeHtml(companyName);
  const safeTagline = escapeHtml(tagline);
  const monogram = escapeHtml(companyName.slice(0, 1).toUpperCase() || "O");
  const logoMarkup = logoSrc
    ? `<img class="brand-logo" src="${escapeHtml(logoSrc)}" alt="${safeCompany} logo">`
    : `<span class="brand-monogram" aria-hidden="true">${monogram}</span>`;
  return `<header class="brand-header">
    ${logoMarkup}
    <div class="brand-meta">
      <strong class="brand-name">${safeCompany}</strong>
      ${safeTagline ? `<span class="brand-tagline">${safeTagline}</span>` : ""}
    </div>
  </header>`;
}

function renderCardSharedStyles(branding) {
  return `<style>
  ${renderBrandVarsCss(branding)}
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    min-height: 100%;
    background: var(--brand-surface);
    color: #111827;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  body {
    min-height: 100dvh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
  }
  .card {
    width: 100%;
    max-width: 440px;
    background: #ffffff;
    border: 1px solid rgba(17, 24, 39, 0.08);
    border-radius: 18px;
    padding: 26px 24px 22px;
    box-shadow: 0 18px 48px rgba(17, 24, 39, 0.06);
  }
  .brand-header {
    display: flex;
    align-items: center;
    gap: 12px;
    padding-bottom: 18px;
    margin-bottom: 18px;
    border-bottom: 1px solid rgba(17, 24, 39, 0.07);
  }
  .brand-logo {
    width: 40px;
    height: 40px;
    object-fit: contain;
    border-radius: 10px;
    display: block;
    flex-shrink: 0;
  }
  .brand-monogram {
    width: 40px;
    height: 40px;
    border-radius: 10px;
    background: var(--brand-accent);
    color: var(--brand-accent-fg);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 18px;
    flex-shrink: 0;
  }
  .brand-meta {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .brand-name {
    font-size: 15px;
    font-weight: 600;
    color: #111827;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .brand-tagline {
    font-size: 12.5px;
    color: #6b7280;
    line-height: 1.3;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    margin-bottom: 12px;
    border-radius: 999px;
    background: var(--brand-accent-soft);
    color: var(--brand-badge-text);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.01em;
  }
  .badge-icon {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 22px;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.25;
    color: #111827;
  }
  .subtitle {
    margin: 0 0 20px;
    color: #4b5563;
    font-size: 14.5px;
    line-height: 1.5;
  }
  .reason-note {
    margin: -8px 0 18px;
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--brand-surface);
    border: 1px solid rgba(17, 24, 39, 0.08);
    color: #374151;
    font-size: 13.5px;
    line-height: 1.45;
  }
  .field {
    margin-bottom: 15px;
  }
  .field:last-child {
    margin-bottom: 0;
  }
  label {
    display: block;
    margin: 0 0 6px;
    font-size: 13.5px;
    font-weight: 600;
    color: #1f2937;
  }
  input, select {
    width: 100%;
    min-height: 46px;
    padding: 11px 14px;
    border-radius: 11px;
    border: 1px solid rgba(17, 24, 39, 0.16);
    background: #ffffff;
    color: #111827;
    font-size: 16px;
    line-height: 1.35;
    font-family: inherit;
    appearance: none;
    -webkit-appearance: none;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  select {
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16' fill='none'%3E%3Cpath d='M4 6l4 4 4-4' stroke='%236b7280' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 14px center;
    padding-right: 38px;
  }
  input::placeholder {
    color: #9ca3af;
  }
  input:focus, select:focus {
    outline: none;
    border-color: var(--brand-accent);
    box-shadow: 0 0 0 3px var(--brand-accent-ring);
  }
  .password-wrap {
    position: relative;
    display: flex;
    align-items: center;
  }
  .password-wrap input {
    padding-right: 72px;
  }
  .toggle-btn {
    position: absolute;
    right: 6px;
    top: 50%;
    transform: translateY(-50%);
    min-height: 36px;
    padding: 6px 10px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: #4b5563;
    font-size: 13px;
    font-weight: 600;
    font-family: inherit;
    cursor: pointer;
  }
  .toggle-btn:hover {
    background: rgba(17, 24, 39, 0.05);
    color: #111827;
  }
  .toggle-btn:focus-visible {
    outline: 2px solid var(--brand-accent);
    outline-offset: 1px;
  }
  .more-options {
    margin-top: 16px;
    border: 1px solid rgba(17, 24, 39, 0.09);
    border-radius: 12px;
    background: var(--brand-surface);
  }
  .more-options summary {
    list-style: none;
    cursor: pointer;
    padding: 13px 14px;
    min-height: 46px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 13.5px;
    font-weight: 600;
    color: #374151;
    user-select: none;
  }
  .more-options summary::-webkit-details-marker {
    display: none;
  }
  .more-options summary::after {
    content: "";
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16' fill='none'%3E%3Cpath d='M4 6l4 4 4-4' stroke='%236b7280' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: center;
    transition: transform 0.16s ease;
  }
  .more-options[open] summary::after {
    transform: rotate(180deg);
  }
  .more-body {
    padding: 4px 14px 14px;
    border-top: 1px solid rgba(17, 24, 39, 0.07);
  }
  .more-body .field:first-child {
    margin-top: 12px;
  }
  .hint {
    margin: 6px 0 0;
    font-size: 12.5px;
    color: #6b7280;
    line-height: 1.4;
  }
  .err {
    margin-bottom: 16px;
    padding: 11px 13px;
    border-radius: 10px;
    background: #fef2f2;
    border: 1px solid #fecaca;
    color: #991b1b;
    font-size: 13.5px;
    line-height: 1.4;
  }
  .btn-primary {
    width: 100%;
    min-height: 50px;
    margin-top: 20px;
    padding: 13px 18px;
    border: 0;
    border-radius: 12px;
    background: var(--brand-accent);
    color: var(--brand-accent-fg);
    font-size: 16px;
    font-weight: 600;
    font-family: inherit;
    line-height: 1.25;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    text-decoration: none;
    transition: background-color 0.15s ease;
  }
  .btn-primary:hover {
    background: var(--brand-accent-hover);
  }
  .btn-primary:focus-visible {
    outline: none;
    box-shadow: 0 0 0 3px var(--brand-accent-ring);
  }
  .card-result .result-body {
    text-align: center;
    padding: 6px 0 4px;
  }
  .status-icon {
    width: 52px;
    height: 52px;
    border-radius: 999px;
    margin: 0 auto 16px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .status-icon.success {
    background: var(--brand-accent-soft);
    color: var(--brand-badge-text);
  }
  .status-icon.muted {
    background: rgba(180, 83, 9, 0.10);
    color: #92400e;
  }
  .status-icon svg {
    width: 26px;
    height: 26px;
  }
  .card-footer {
    margin-top: 18px;
    padding-top: 14px;
    border-top: 1px solid rgba(17, 24, 39, 0.06);
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    font-size: 12px;
    color: #6b7280;
    text-align: center;
  }
  .footer-icon {
    width: 13px;
    height: 13px;
    flex-shrink: 0;
  }
  @media (max-width: 420px) {
    body {
      padding: 14px 12px;
      align-items: flex-start;
    }
    .card {
      padding: 22px 18px 18px;
      border-radius: 16px;
    }
  }
</style>`;
}

export function renderVaultCardHtml({
  site = "",
  suggestedUsername = "",
  policy = "require_approval",
  reason = "",
  error = "",
  branding = null,
} = {}) {
  const resolvedBrand = branding || buildEnvBrandingFallback({});
  const safeCompany = escapeHtml(resolvedBrand.companyName);
  const safeSite = escapeHtml(site);
  const safeUser = escapeHtml(suggestedUsername);
  const safeReason = reason ? `<p class="reason-note">${escapeHtml(reason)}</p>` : "";
  const safeError = error ? `<div class="err" role="alert">${escapeHtml(error)}</div>` : "";
  const reqSelected = policy !== "auto_fill_exact_domain" ? " selected" : "";
  const autoSelected = policy === "auto_fill_exact_domain" ? " selected" : "";
  const faviconTag = resolvedBrand.faviconSrc
    ? `<link rel="icon" href="${escapeHtml(resolvedBrand.faviconSrc)}">`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Save your sign-in details | ${safeCompany}</title>
${faviconTag}
${renderCardSharedStyles(resolvedBrand)}
</head>
<body>
<main class="card">
  ${renderBrandHeaderHtml(resolvedBrand)}
  <div class="badge">
    <svg class="badge-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4.5 7V5a3.5 3.5 0 1 1 7 0v2M3.5 7h9a1 1 0 0 1 1 1v5a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 2.5 13V8a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
    <span>Private &amp; Encrypted</span>
  </div>
  <h1>Save your sign-in details</h1>
  <p class="subtitle">Your details are encrypted in your private ${safeCompany} vault. Your assistant never sees your password in chat.</p>
  ${safeReason}
  ${safeError}
  <form method="POST" autocomplete="off">
    <div class="field">
      <label for="site">Website</label>
      <input id="site" name="site" type="text" required value="${safeSite}" placeholder="example.com" autocomplete="url" inputmode="url" autocapitalize="none" spellcheck="false">
    </div>

    <div class="field">
      <label for="username">Email or username</label>
      <input id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" value="${safeUser}" placeholder="you@example.com">
    </div>

    <div class="field">
      <label for="password">Password</label>
      <div class="password-wrap">
        <input id="password" name="password" type="password" autocomplete="current-password" required placeholder="Enter password">
        <button id="toggle-password" type="button" class="toggle-btn" aria-label="Show password" aria-pressed="false" hidden>Show</button>
      </div>
    </div>

    <details class="more-options">
      <summary>More options (two-step sign-in &amp; permissions)</summary>
      <div class="more-body">
        <div class="field">
          <label for="totpSecret">Authenticator setup key (optional)</label>
          <input id="totpSecret" name="totpSecret" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="Paste setup key if this site uses an authenticator app">
          <p class="hint">Optional. Only needed if this website asks for 6-digit authenticator codes.</p>
        </div>

        <div class="field">
          <label for="policy">When your assistant uses this sign-in</label>
          <select id="policy" name="policy">
            <option value="require_approval"${reqSelected}>Ask me before signing in</option>
            <option value="auto_fill_exact_domain"${autoSelected}>Sign in automatically when needed</option>
          </select>
        </div>
      </div>
    </details>

    <button type="submit" class="btn-primary">Save sign-in details</button>
  </form>
  <footer class="card-footer">
    <svg class="footer-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4.5 7V5a3.5 3.5 0 1 1 7 0v2M3.5 7h9a1 1 0 0 1 1 1v5a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 2.5 13V8a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
    <span>Protected by ${safeCompany} &middot; Single-use encrypted link</span>
  </footer>
</main>
<script>${PASSWORD_TOGGLE_SCRIPT}</script>
</body>
</html>`;
}

export function renderCardResultHtml({
  title,
  message,
  status = "success",
  branding = null,
  returnUrl = "/",
  credentialId = "",
  site = "",
} = {}) {
  const resolvedBrand = branding || buildEnvBrandingFallback({});
  const safeCompany = escapeHtml(resolvedBrand.companyName);
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const safeReturnUrl = escapeHtml(returnUrl || "/");
  const faviconTag = resolvedBrand.faviconSrc
    ? `<link rel="icon" href="${escapeHtml(resolvedBrand.faviconSrc)}">`
    : "";
  const isSuccess = status === "success";
  const statusIconMarkup = isSuccess
    ? `<div class="status-icon success" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none">
          <path d="M5 13l4 4L19 7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </div>`
    : `<div class="status-icon muted" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.9"/>
          <path d="M12 7.5v5l3 1.8" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </div>`;
  const dataAttrs = [
    credentialId ? ` data-credential-id="${escapeHtml(credentialId)}"` : "",
    site ? ` data-site="${escapeHtml(site)}"` : "",
  ].join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${safeTitle} | ${safeCompany}</title>
${faviconTag}
${renderCardSharedStyles(resolvedBrand)}
</head>
<body>
<main class="card card-result"${dataAttrs}>
  ${renderBrandHeaderHtml(resolvedBrand)}
  <div class="result-body">
    ${statusIconMarkup}
    <h1>${safeTitle}</h1>
    <p class="subtitle">${safeMessage}</p>
    <a class="btn-primary" href="${safeReturnUrl}">Return to ${safeCompany}</a>
  </div>
  <footer class="card-footer">
    <svg class="footer-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4.5 7V5a3.5 3.5 0 1 1 7 0v2M3.5 7h9a1 1 0 0 1 1 1v5a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 2.5 13V8a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
    <span>Protected by ${safeCompany} &middot; Single-use encrypted link</span>
  </footer>
</main>
</body>
</html>`;
}

/**
 * Create the Zero-Exposure Vault Broker HTTP request handler and server wrapper.
 */
export function createVaultBroker({
  backend,
  smsFilter,
  neoAutofill,
  brokerToken,
  publicOrigin = null,
  notifyUrl = null,
  gatewayUrl = null,
  brandingEnv = process.env,
  brandingCacheTtlMs = DEFAULT_BRANDING_CACHE_TTL_MS,
  brandingTimeoutMs = DEFAULT_BRANDING_TIMEOUT_MS,
  brandingFetchImpl = null,
  fetchImpl = globalThis.fetch,
  notifyTimeoutMs = DEFAULT_NOTIFY_TIMEOUT_MS,
  highRiskSites = DEFAULT_HIGH_RISK_SITES,
  allowAutoFill = true,
  loginRequestTtlMs = DEFAULT_LOGIN_REQUEST_TTL_MS,
  cardTtlMs = DEFAULT_CARD_TTL_MS,
  authorizeCompanyScope = null,
  now = () => Date.now(),
  logger = null,
} = {}) {
  if (!backend) throw httpError(500, "Vault broker requires a backend");
  if (!brokerToken || typeof brokerToken !== "string") {
    throw httpError(500, "Vault broker requires a non-empty brokerToken");
  }

  const normalizedOrigin = publicOrigin ? String(publicOrigin).replace(/\/+$/, "") : null;
  const normalizedNotifyUrl = notifyUrl ? String(notifyUrl).trim() : null;
  const returnUrl = normalizedOrigin ? `${normalizedOrigin}/` : "/";
  const highRiskSet = new Set(
    (highRiskSites || []).map((s) => String(s).trim().toLowerCase()).filter(Boolean),
  );

  /** @type {Map<string, any>} */
  const loginRequests = new Map();
  /** @type {Map<string, any>} */
  const cards = new Map();

  function logSafe(event, fields = {}) {
    if (typeof logger === "function") {
      logger({ ts: new Date(now()).toISOString(), event, ...fields });
    }
  }

  const brandingResolver = createBrandingResolver({
    gatewayUrl,
    env: brandingEnv,
    fetchImpl: brandingFetchImpl || fetchImpl,
    cacheTtlMs: brandingCacheTtlMs,
    timeoutMs: brandingTimeoutMs,
    now,
    logger: logSafe,
  });

  function extractCallerActorId(req) {
    const raw = req?.headers?.["x-omos-actor-id"];
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    return validateCanonicalId(trimmed, "actorId");
  }

  function extractCompanyScopeHeader(req) {
    const raw = req?.headers?.["x-omos-company-scopes"];
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    const scopes = new Set();
    if (!trimmed) return scopes;
    for (const part of trimmed.split(",")) {
      const token = part.trim();
      if (!token) continue;
      if (token === "*" || token === "company/*") {
        scopes.add("*");
        continue;
      }
      const normalized = token.startsWith("company/")
        ? validateNamespace(token, "companyScope")
        : validateNamespace(`company/${token}`, "companyScope");
      scopes.add(normalized);
    }
    return scopes;
  }

  function isCompanyScopeAuthorized(actorId, targetNamespace, req) {
    const parsed = parseNamespace(targetNamespace);
    if (parsed.kind !== "company") return false;
    const headerScopes = extractCompanyScopeHeader(req);
    if (headerScopes !== null) {
      if (!headerScopes.has("*") && !headerScopes.has(parsed.namespace)) {
        return false;
      }
    }
    if (typeof authorizeCompanyScope === "function") {
      return Boolean(
        authorizeCompanyScope({
          actorId,
          namespace: parsed.namespace,
          scope: parsed.scope,
        }),
      );
    }
    return true;
  }

  function assertNamespaceAccess({ callerActorId, targetNamespace, req, operation }) {
    const validTarget = validateNamespace(targetNamespace);
    if (!callerActorId) {
      return parseNamespace(validTarget);
    }
    const parsed = parseNamespace(validTarget);
    if (parsed.kind === "personal") {
      if (parsed.scope !== callerActorId) {
        throw httpError(
          403,
          `NamespaceForbidden: actor "${callerActorId}" cannot access namespace "${validTarget}"`,
          "NamespaceForbidden",
        );
      }
      return parsed;
    }

    // company/* namespace accessed by a scoped actor
    if (!isCompanyScopeAuthorized(callerActorId, validTarget, req)) {
      throw httpError(
        403,
        `NamespaceForbidden: actor "${callerActorId}" is not authorized for namespace "${validTarget}"`,
        "NamespaceForbidden",
      );
    }

    const allowedCompanyActorOps = new Set(["list_handles", "create_login_request", "read_login_request"]);
    if (!allowedCompanyActorOps.has(operation)) {
      throw httpError(
        403,
        `NamespaceForbidden: actor "${callerActorId}" has read-only access to company namespace "${validTarget}"`,
        "NamespaceForbidden",
      );
    }
    return parsed;
  }

  function resolveRequestNamespace(req, { queryNamespace = null, bodyNamespace = null } = {}) {
    const callerActorId = extractCallerActorId(req);
    const hasQueryNs = queryNamespace !== undefined && queryNamespace !== null && queryNamespace !== "";
    const hasBodyNs = bodyNamespace !== undefined && bodyNamespace !== null && bodyNamespace !== "";
    if (hasQueryNs && hasBodyNs) {
      const qNs = validateNamespace(queryNamespace);
      const bNs = validateNamespace(bodyNamespace);
      if (qNs !== bNs) {
        throw httpError(400, "Conflicting namespace values in query and body", "INVALID_NAMESPACE");
      }
    }
    const rawExplicit = hasBodyNs ? bodyNamespace : hasQueryNs ? queryNamespace : null;
    const hasExplicitNamespaceParam = rawExplicit !== null;
    const namespace = hasExplicitNamespaceParam
      ? validateNamespace(rawExplicit)
      : callerActorId
        ? validateNamespace(`personal/${callerActorId}`)
        : DEFAULT_NAMESPACE;
    const hasExplicitTenantContext = Boolean(
      callerActorId || hasExplicitNamespaceParam || namespace !== DEFAULT_NAMESPACE,
    );
    return {
      callerActorId,
      namespace,
      hasExplicitTenantContext,
      parsed: parseNamespace(namespace),
    };
  }

  function assertNeoServiceAllowedForNamespace(rawServiceName, namespace) {
    const validService = validateNeoServiceName(rawServiceName);
    if (!validService) return null;
    const parsed = parseNamespace(namespace);
    const slug = parsed.scope.replace(/[._]/g, "-");
    if (parsed.kind === "personal") {
      const allowed = new Set([`neo-${slug}`]);
      if (parsed.scope === "owner") allowed.add("neo");
      if (!allowed.has(validService)) {
        throw httpError(
          403,
          `NamespaceForbidden: neoServiceName "${validService}" is not permitted for namespace "${parsed.namespace}"`,
          "NamespaceForbidden",
        );
      }
      return validService;
    }
    const allowedCompany = new Set([`neo-company-${slug}`, `neo-${slug}`, "neo"]);
    if (!allowedCompany.has(validService)) {
      throw httpError(
        403,
        `NamespaceForbidden: neoServiceName "${validService}" is not permitted for namespace "${parsed.namespace}"`,
        "NamespaceForbidden",
      );
    }
    return validService;
  }

  async function notifyVaultEvent(event) {
    if (!normalizedNotifyUrl || typeof fetchImpl !== "function") return;
    const parsedNs = parseNamespace(event.namespace || DEFAULT_NAMESPACE);
    // Strict allowlist: ZERO passwords, TOTP seeds, or broker/card raw tokens in payload.
    const payload = {
      type: event.type === "vault_card" ? "vault_card" : "login_request",
      requestId: event.requestId || null,
      site: event.site || "",
      handleId: event.handleId || null,
      username: event.username || "",
      hasSavedCredential: Boolean(event.hasSavedCredential),
      hasTotp: Boolean(event.hasTotp),
      cardUrl: event.cardUrl || null,
      reason: event.reason || "",
      surface: event.surface === "android" ? "android" : "web",
    };
    if (event.includeTenantFields || parsedNs.namespace !== DEFAULT_NAMESPACE) {
      payload.namespace = parsedNs.namespace;
      payload.ownerActorId =
        event.ownerActorId !== undefined ? event.ownerActorId : parsedNs.ownerActorId;
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer =
      controller && Number.isFinite(notifyTimeoutMs) && notifyTimeoutMs > 0
        ? setTimeout(() => controller.abort(), notifyTimeoutMs)
        : null;
    if (timer && typeof timer.unref === "function") timer.unref();
    try {
      const resp = await fetchImpl(normalizedNotifyUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${brokerToken}`,
        },
        body: JSON.stringify(payload),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!resp?.ok) {
        logSafe("vault_notify_failed", {
          type: payload.type,
          site: payload.site,
          namespace: parsedNs.namespace,
          status: resp?.status || 0,
        });
      }
    } catch (err) {
      logSafe("vault_notify_error", {
        type: payload.type,
        site: payload.site,
        namespace: parsedNs.namespace,
        code: err?.name || "NOTIFY_ERROR",
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function isHighRiskSite(normalizedSite) {
    if (highRiskSet.has(normalizedSite)) return true;
    for (const domain of highRiskSet) {
      if (normalizedSite.endsWith(`.${domain}`)) return true;
    }
    return false;
  }

  function requireBearerAuth(req) {
    const provided = extractBearerToken(req);
    if (!provided || !timingSafeEqualSecret(provided, brokerToken)) {
      throw httpError(401, "Unauthorized: invalid or missing Bearer token", "UNAUTHORIZED");
    }
  }

  function refreshRequestExpiry(loginReq) {
    if (loginReq.status === "pending_approval" && now() >= loginReq.expiresAtMs) {
      loginReq.status = "expired";
      loginReq.resolvedAt = new Date(now()).toISOString();
    }
    return loginReq;
  }

  function formatLoginRequestPublic(loginReq) {
    refreshRequestExpiry(loginReq);
    const out = {
      requestId: loginReq.requestId,
      status: loginReq.status,
      handleId: loginReq.handleId,
      site: loginReq.site,
      namespace: loginReq.namespace || DEFAULT_NAMESPACE,
      hasSavedCredential: loginReq.hasSavedCredential,
      policy: loginReq.policy,
      createdAt: loginReq.createdAt,
      expiresAt: loginReq.expiresAt,
    };
    if (loginReq.neoServiceName) out.neoServiceName = loginReq.neoServiceName;
    if (loginReq.surface) out.surface = loginReq.surface;
    if (loginReq.cardPath) out.cardPath = loginReq.cardPath;
    if (loginReq.cardUrl) out.cardUrl = loginReq.cardUrl;
    if (loginReq.filledFields) out.filledFields = loginReq.filledFields;
    if (loginReq.usedTotp !== undefined) out.usedTotp = loginReq.usedTotp;
    if (loginReq.usedSmsOtp !== undefined) out.usedSmsOtp = loginReq.usedSmsOtp;
    if (loginReq.resolvedAt) out.resolvedAt = loginReq.resolvedAt;
    return out;
  }

  function mintCardRecord({
    site = "",
    handleId = null,
    loginRequestId = null,
    suggestedUsername = "",
    policy = "require_approval",
    reason = "",
    namespace = DEFAULT_NAMESPACE,
  } = {}) {
    const normSite = site ? normalizeSite(site) : "";
    const validHandleId = handleId ? validateCanonicalId(handleId, "handleId") : null;
    const validPolicy = validatePolicy(policy);
    const validNamespace = validateNamespace(namespace);
    const rawToken = randomBytes(32).toString("base64url");
    const tokenHash = hashToken(rawToken);
    const expiresAtMs = now() + cardTtlMs;
    const expiresAt = new Date(expiresAtMs).toISOString();

    cards.set(tokenHash, {
      tokenHash,
      site: normSite,
      handleId: validHandleId,
      loginRequestId: loginRequestId ? String(loginRequestId) : null,
      suggestedUsername: String(suggestedUsername || ""),
      policy: validPolicy,
      reason: String(reason || "").trim().slice(0, 256),
      namespace: validNamespace,
      createdAt: new Date(now()).toISOString(),
      expiresAtMs,
      expiresAt,
      consumed: false,
    });

    const cardPath = `/vault/card/${rawToken}`;
    const cardUrl = normalizedOrigin ? `${normalizedOrigin}${cardPath}` : undefined;
    return { cardToken: rawToken, cardPath, cardUrl, namespace: validNamespace, expiresAt };
  }

  async function executeAutofillForRequest(loginReq, overrides = {}) {
    if (overrides.neoMcpUrl !== undefined) {
      throw httpError(
        400,
        "Arbitrary neoMcpUrl is forbidden; specify validated neoServiceName instead",
        "INVALID_NEO_SERVICE_NAME",
      );
    }
    const targetHandleId = overrides.handleId
      ? validateCanonicalId(overrides.handleId, "handleId")
      : loginReq.handleId;
    if (!targetHandleId) {
      throw httpError(409, "No saved credential handle associated with this login request", "NO_CREDENTIAL");
    }

    const page = overrides.page !== undefined ? Number(overrides.page) : loginReq.page;
    if (!Number.isInteger(page) || page < 1) {
      throw httpError(400, "A valid positive integer BrowserOS Neo page id is required to autofill", "INVALID_PAGE");
    }

    const reqNamespace = validateNamespace(loginReq.namespace || DEFAULT_NAMESPACE);
    const targetNeoServiceName =
      overrides.neoServiceName !== undefined
        ? assertNeoServiceAllowedForNamespace(overrides.neoServiceName, reqNamespace)
        : loginReq.neoServiceName || null;

    const otpRef = overrides.otpRef !== undefined ? overrides.otpRef : loginReq.otpRef;
    const useSmsOtp = Boolean(overrides.useSmsOtp ?? loginReq.useSmsOtp);
    const smsSenderHint = overrides.smsSenderHint ?? loginReq.smsSenderHint ?? "";
    const useTotp = overrides.useTotp !== false;

    const secret = await backend.getDecrypted(targetHandleId);
    if (!secret) {
      throw httpError(404, "Saved credential handle not found", "HANDLE_NOT_FOUND");
    }

    try {
      const secretNamespace = validateNamespace(secret.namespace || DEFAULT_NAMESPACE);
      if (secretNamespace !== reqNamespace) {
        throw httpError(
          403,
          `NamespaceForbidden: credential handle belongs to "${secretNamespace}", not "${reqNamespace}"`,
          "NamespaceForbidden",
        );
      }

      if (secret.site !== loginReq.site) {
        throw httpError(
          403,
          "Credential site does not match login request site (exact domain required)",
          "SITE_MISMATCH",
        );
      }

      let otpCode = null;
      let usedTotp = false;
      let usedSmsOtp = false;

      if (useSmsOtp) {
        if (!smsFilter) {
          throw httpError(503, "SMS OTP filter is not configured", "SMS_FILTER_UNAVAILABLE");
        }
        const matched = smsFilter.consumeMatchedOtp({
          site: loginReq.site,
          senderHint: smsSenderHint,
          namespace: reqNamespace,
        });
        if (!matched) {
          throw httpError(409, "No matching unexpired SMS OTP code available", "NO_MATCHED_SMS_OTP");
        }
        otpCode = matched.code;
        usedSmsOtp = Boolean(otpRef);
      } else if (useTotp && secret.totpBuf && secret.totpBuf.length > 0) {
        const totp = generateTotpFromBuffer(secret.totpBuf, now());
        if (totp?.code) {
          otpCode = totp.code;
          usedTotp = Boolean(otpRef);
        }
      }

      if (!neoAutofill) {
        throw httpError(503, "BrowserOS Neo autofill client is not configured", "NEO_UNAVAILABLE");
      }

      const fillOutcome = await neoAutofill.fillLogin({
        page,
        username: secret.username,
        password: secret.password,
        otpRef: otpRef || null,
        otpCode: otpRef ? otpCode : null,
        session: overrides.session ?? loginReq.session ?? null,
        neoServiceName: targetNeoServiceName,
      });

      loginReq.handleId = targetHandleId;
      loginReq.hasSavedCredential = true;
      loginReq.status = "filled";
      loginReq.filledFields = fillOutcome.filledFields;
      loginReq.usedTotp = usedTotp;
      loginReq.usedSmsOtp = usedSmsOtp;
      loginReq.resolvedAt = new Date(now()).toISOString();

      logSafe("login_request_filled", {
        requestId: loginReq.requestId,
        handleId: targetHandleId,
        site: loginReq.site,
        namespace: reqNamespace,
        neoServiceName: targetNeoServiceName,
        filledFields: fillOutcome.filledFields,
        usedTotp,
        usedSmsOtp,
      });

      return {
        requestId: loginReq.requestId,
        status: "filled",
        filledFields: fillOutcome.filledFields,
        usedTotp,
        usedSmsOtp,
      };
    } finally {
      secret.wipe();
    }
  }

  async function handle(req, res, url = new URL(req.url, "http://127.0.0.1")) {
    const method = String(req.method || "GET").toUpperCase();
    const pathname = url.pathname;

    try {
      // 1. Health endpoint (no secrets!)
      if (method === "GET" && pathname === "/health") {
        const st = await backend.status();
        sendJson(res, 200, {
          ok: true,
          backend: st.backend,
          sealed: Boolean(st.sealed),
          handleCount: Number(st.handleCount || 0),
        });
        return true;
      }

      // 2. Public Single-Use HTTPS Vault Card (GET / POST /vault/card/:token)
      const cardMatch = /^\/vault\/card\/([A-Za-z0-9_-]{16,128})$/.exec(pathname);
      if (cardMatch && (method === "GET" || method === "POST")) {
        const tokenHash = hashToken(cardMatch[1]);
        const card = cards.get(tokenHash);
        const wantsJson =
          String(req.headers.accept || "").toLowerCase().includes("application/json") ||
          String(req.headers["content-type"] || "").toLowerCase().includes("application/json");
        const branding = wantsJson ? null : await brandingResolver.getBranding();
        const externalImg = branding ? hasExternalBrandingImage(branding) : false;

        if (!card) {
          if (wantsJson) {
            sendJson(res, 404, { error: "Vault Card not found" });
          } else {
            sendHtml(
              res,
              404,
              renderCardResultHtml({
                title: "Link not found",
                message:
                  "This secure link is invalid or has expired. Ask your assistant for a fresh link.",
                status: "error",
                branding,
                returnUrl,
              }),
              { hasExternalImage: externalImg },
            );
          }
          return true;
        }

        if (card.consumed || now() >= card.expiresAtMs) {
          card.consumed = true;
          if (wantsJson) {
            sendJson(res, 410, { error: "Vault Card has already been used or expired" });
          } else {
            sendHtml(
              res,
              410,
              renderCardResultHtml({
                title: "This link is no longer active",
                message:
                  "This secure link has expired or has already been used. Ask your assistant for a fresh link.",
                status: "expired",
                branding,
                returnUrl,
              }),
              { hasExternalImage: externalImg },
            );
          }
          return true;
        }

        if (method === "GET") {
          sendHtml(
            res,
            200,
            renderVaultCardHtml({
              site: card.site,
              suggestedUsername: card.suggestedUsername,
              policy: card.policy,
              reason: card.reason || "",
              branding,
            }),
            { hasExternalImage: externalImg, includeToggleScript: true },
          );
          return true;
        }

        // Atomically consume the single-use token BEFORE awaiting I/O to eliminate TOCTOU replay.
        card.consumed = true;

        const rawBuf = await readRawBody(req);
        try {
          const submission = parseCardSubmission(rawBuf, req.headers["content-type"]);
          const normSite = normalizeSite(submission.site || card.site);
          if (card.site && normSite !== card.site) {
            throw httpError(400, "Submitted site does not match the Vault Card site", "SITE_MISMATCH");
          }
          if (!submission.password) {
            throw httpError(400, "Password is required", "INVALID_INPUT");
          }
          const validPolicy = validatePolicy(submission.policy || card.policy);
          if (submission.totpSecret) {
            normalizeTotpConfig(submission.totpSecret);
          }

          const cardNamespace = validateNamespace(card.namespace || DEFAULT_NAMESPACE);
          const handleId = submission.id
            ? validateCanonicalId(submission.id, "id")
            : card.handleId || deriveCanonicalId(normSite, submission.username, cardNamespace);

          const savedMeta = await backend.putSecret({
            id: handleId,
            site: normSite,
            username: submission.username,
            password: submission.password,
            totp: submission.totpSecret || null,
            policy: validPolicy,
            namespace: cardNamespace,
          });

          let autoFilled = false;
          if (card.loginRequestId) {
            const linked = loginRequests.get(card.loginRequestId);
            if (
              linked &&
              validateNamespace(linked.namespace || DEFAULT_NAMESPACE) === cardNamespace &&
              refreshRequestExpiry(linked).status === "pending_approval"
            ) {
              linked.handleId = savedMeta.id;
              linked.hasSavedCredential = true;
              linked.policy = savedMeta.policy;
              if (Number.isInteger(linked.page) && linked.page >= 1 && neoAutofill) {
                await executeAutofillForRequest(linked, { handleId: savedMeta.id });
                autoFilled = true;
              }
            }
          }

          logSafe("vault_card_sealed", {
            handleId: savedMeta.id,
            site: savedMeta.site,
            namespace: cardNamespace,
            hasTotp: savedMeta.hasTotp,
            policy: savedMeta.policy,
            autoFilled,
          });

          if (wantsJson) {
            sendJson(res, 200, {
              ok: true,
              id: savedMeta.id,
              site: savedMeta.site,
              namespace: savedMeta.namespace,
              username: savedMeta.username,
              hasTotp: savedMeta.hasTotp,
              policy: savedMeta.policy,
              autoFilled,
            });
          } else {
            const companyLabel = branding?.companyName || "OmniSeed";
            sendHtml(
              res,
              200,
              renderCardResultHtml({
                title: autoFilled ? "Signed in and saved" : "Sign-in details saved",
                message: autoFilled
                  ? `Your sign-in for ${savedMeta.site} has been entered and safely encrypted in your private ${companyLabel} vault. You can close this page and return to your assistant.`
                  : `Your sign-in for ${savedMeta.site} is safely encrypted in your private ${companyLabel} vault. You can close this page and return to your assistant.`,
                status: "success",
                branding,
                returnUrl,
                credentialId: savedMeta.id,
                site: savedMeta.site,
              }),
              { hasExternalImage: externalImg },
            );
          }
          return true;
        } catch (cardErr) {
          if (wantsJson) throw cardErr;
          const errStatus = Number.isInteger(cardErr?.status) ? cardErr.status : 400;
          logSafe("vault_card_submit_error", {
            site: card.site,
            status: errStatus,
            code: cardErr?.code || null,
          });
          sendHtml(
            res,
            errStatus,
            renderCardResultHtml({
              title: "Could not save sign-in details",
              message:
                "Something in the details could not be verified, so this single-use link was closed for your protection. Ask your assistant for a fresh link and try again.",
              status: "error",
              branding,
              returnUrl,
            }),
            { hasExternalImage: externalImg },
          );
          return true;
        } finally {
          wipeBuffer(rawBuf);
        }
      }

      // 3. HMAC-Signed Matched-OTP SMS Webhook (POST /v1/sms/webhook)
      if (method === "POST" && pathname === "/v1/sms/webhook") {
        if (!smsFilter) {
          throw httpError(503, "SMS OTP filter is not configured", "SMS_FILTER_UNAVAILABLE");
        }
        const queryNs = url.searchParams.get("namespace");
        const headerNs = req.headers["x-omos-namespace"] ? String(req.headers["x-omos-namespace"]).trim() : null;
        const callerActorId = extractCallerActorId(req);
        const explicitWebhookNs = queryNs || headerNs || (callerActorId ? `personal/${callerActorId}` : null);
        const validatedWebhookNs = explicitWebhookNs ? validateNamespace(explicitWebhookNs) : null;
        const rawBuf = await readRawBody(req);
        try {
          const outcome = smsFilter.ingestWebhook({
            rawBody: rawBuf,
            contentType: req.headers["content-type"] || "application/json",
            signatureHeader: String(req.headers["x-vault-signature"] || ""),
            namespace: validatedWebhookNs,
          });
          logSafe("sms_webhook_ingested", {
            hasOtp: outcome.hasOtp,
            sender: outcome.sender,
            namespace: outcome.namespace,
          });
          sendJson(res, 200, outcome);
          return true;
        } finally {
          wipeBuffer(rawBuf);
        }
      }

      // 4. Internal Authenticated Broker API (/v1/*)
      if (pathname.startsWith("/v1/")) {
        requireBearerAuth(req);

        // GET /v1/handles?site=...&namespace=... (and read-only metadata alias GET /v1/credentials)
        if (method === "GET" && (pathname === "/v1/handles" || pathname === "/v1/credentials")) {
          const siteParam = url.searchParams.get("site");
          const nsParam = url.searchParams.get("namespace");
          const allParam = url.searchParams.get("all") === "1";
          const scope = resolveRequestNamespace(req, { queryNamespace: nsParam });

          if (!scope.callerActorId && allParam && !nsParam) {
            const handles = await backend.listHandles(siteParam ? { site: siteParam } : {});
            sendJson(res, 200, { handles });
            return true;
          }

          assertNamespaceAccess({
            callerActorId: scope.callerActorId,
            targetNamespace: scope.namespace,
            req,
            operation: "list_handles",
          });

          const rawHandles = await backend.listHandles({
            ...(siteParam ? { site: siteParam } : {}),
            namespace: scope.namespace,
          });
          const handles =
            !scope.hasExplicitTenantContext && scope.namespace === DEFAULT_NAMESPACE
              ? rawHandles.map(({ namespace: _ns, ...legacy }) => legacy)
              : rawHandles;
          sendJson(res, 200, { handles });
          return true;
        }

        // DELETE /v1/handles/:id
        const delHandleMatch = /^\/v1\/handles\/([^/]+)$/.exec(pathname);
        if (method === "DELETE" && delHandleMatch) {
          const id = validateCanonicalId(decodeURIComponent(delHandleMatch[1]), "id");
          const nsParam = url.searchParams.get("namespace");
          const callerActorId = extractCallerActorId(req);
          if (nsParam) {
            assertNamespaceAccess({
              callerActorId,
              targetNamespace: validateNamespace(nsParam),
              req,
              operation: "delete_handle",
            });
          }
          const existing = await backend.getHandle(id);
          if (!existing) {
            throw httpError(404, "Credential handle not found", "HANDLE_NOT_FOUND");
          }
          const handleNamespace = validateNamespace(existing.namespace || DEFAULT_NAMESPACE);
          assertNamespaceAccess({
            callerActorId,
            targetNamespace: handleNamespace,
            req,
            operation: "delete_handle",
          });
          if (nsParam && validateNamespace(nsParam) !== handleNamespace) {
            throw httpError(
              403,
              `NamespaceForbidden: credential handle belongs to "${handleNamespace}"`,
              "NamespaceForbidden",
            );
          }
          const result = await backend.deleteSecret(id);
          if (!result.deleted) {
            throw httpError(404, "Credential handle not found", "HANDLE_NOT_FOUND");
          }
          sendJson(res, 200, result);
          return true;
        }

        // POST /v1/cards
        if (method === "POST" && pathname === "/v1/cards") {
          const body = await readJsonBody(req);
          const scope = resolveRequestNamespace(req, {
            queryNamespace: url.searchParams.get("namespace"),
            bodyNamespace: body.namespace,
          });
          assertNamespaceAccess({
            callerActorId: scope.callerActorId,
            targetNamespace: scope.namespace,
            req,
            operation: "mint_card",
          });

          const normSite = body.site ? normalizeSite(body.site) : "";
          let handleMeta = null;
          if (body.handleId) {
            const validHandleId = validateCanonicalId(body.handleId, "handleId");
            handleMeta = await backend.getHandle(validHandleId);
            if (handleMeta && validateNamespace(handleMeta.namespace || DEFAULT_NAMESPACE) !== scope.namespace) {
              throw httpError(
                403,
                `NamespaceForbidden: credential handle belongs to "${handleMeta.namespace}"`,
                "NamespaceForbidden",
              );
            }
          }

          const card = mintCardRecord({
            site: normSite,
            handleId: body.handleId || null,
            loginRequestId: body.loginRequestId || null,
            suggestedUsername: body.suggestedUsername || "",
            policy: body.policy || "require_approval",
            reason: body.reason ? String(body.reason).slice(0, 256) : "",
            namespace: scope.namespace,
          });
          logSafe("vault_card_minted", {
            site: normSite,
            namespace: scope.namespace,
            loginRequestId: body.loginRequestId || null,
          });
          if (body.notify !== false) {
            if (!handleMeta && normSite) {
              const matches = await backend.listHandles({ site: normSite, namespace: scope.namespace });
              if (matches.length > 0) handleMeta = matches[0];
            }
            const surface = detectSurface({
              surface: body.surface,
              site: normSite,
              reason: body.reason,
            });
            await notifyVaultEvent({
              type: "vault_card",
              requestId: body.loginRequestId ? String(body.loginRequestId) : null,
              site: normSite,
              handleId: handleMeta?.id || (body.handleId ? String(body.handleId) : null),
              username: handleMeta?.username || (body.suggestedUsername ? String(body.suggestedUsername) : ""),
              hasSavedCredential: Boolean(handleMeta),
              hasTotp: Boolean(handleMeta?.hasTotp),
              cardUrl: card.cardUrl || null,
              reason: body.reason ? String(body.reason).slice(0, 256) : "",
              surface,
              namespace: scope.namespace,
              ownerActorId: scope.parsed.ownerActorId,
              includeTenantFields: scope.hasExplicitTenantContext,
            });
          }
          sendJson(res, 201, card);
          return true;
        }

        // POST /v1/login-requests
        if (method === "POST" && pathname === "/v1/login-requests") {
          const body = await readJsonBody(req);
          if (body.neoMcpUrl !== undefined) {
            throw httpError(
              400,
              "Arbitrary neoMcpUrl is forbidden; specify validated neoServiceName instead",
              "INVALID_NEO_SERVICE_NAME",
            );
          }

          const scope = resolveRequestNamespace(req, {
            queryNamespace: url.searchParams.get("namespace"),
            bodyNamespace: body.namespace,
          });
          assertNamespaceAccess({
            callerActorId: scope.callerActorId,
            targetNamespace: scope.namespace,
            req,
            operation: "create_login_request",
          });

          const neoServiceName = assertNeoServiceAllowedForNamespace(body.neoServiceName, scope.namespace);
          const normSite = normalizeSite(body.site);
          let handle = null;
          if (body.handleId) {
            const validHandleId = validateCanonicalId(body.handleId, "handleId");
            handle = await backend.getHandle(validHandleId);
            if (!handle) {
              throw httpError(404, "Specified credential handle not found", "HANDLE_NOT_FOUND");
            }
            const handleNamespace = validateNamespace(handle.namespace || DEFAULT_NAMESPACE);
            if (handleNamespace !== scope.namespace) {
              throw httpError(
                403,
                `NamespaceForbidden: credential handle belongs to "${handleNamespace}", not "${scope.namespace}"`,
                "NamespaceForbidden",
              );
            }
            if (handle.site !== normSite) {
              throw httpError(
                403,
                "Specified handle site does not match login request site",
                "SITE_MISMATCH",
              );
            }
          } else {
            const matches = await backend.listHandles({ site: normSite, namespace: scope.namespace });
            if (matches.length > 0) {
              handle = matches[0];
            }
          }

          const requestId = `req_${randomBytes(12).toString("hex")}`;
          const createdAtMs = now();
          const expiresAtMs = createdAtMs + loginRequestTtlMs;
          const page = body.page !== undefined && body.page !== null ? Number(body.page) : null;
          if (page !== null && (!Number.isInteger(page) || page < 1)) {
            throw httpError(400, "page must be a positive integer when provided", "INVALID_PAGE");
          }

          const reason = body.reason ? String(body.reason).slice(0, 256) : "";
          const surface = detectSurface({
            surface: body.surface,
            site: normSite,
            reason,
          });

          const loginReq = {
            requestId,
            status: "pending_approval",
            handleId: handle ? handle.id : null,
            site: normSite,
            namespace: scope.namespace,
            ownerActorId: scope.parsed.ownerActorId,
            neoServiceName,
            hasSavedCredential: Boolean(handle),
            policy: handle ? handle.policy : "require_approval",
            page,
            otpRef: body.otpRef ? String(body.otpRef) : null,
            reason,
            surface,
            requestedBy: body.requestedBy ? String(body.requestedBy).slice(0, 128) : "",
            useSmsOtp: Boolean(body.useSmsOtp),
            smsSenderHint: body.smsSenderHint ? String(body.smsSenderHint).slice(0, 64) : "",
            session: body.session ? String(body.session) : null,
            createdAt: new Date(createdAtMs).toISOString(),
            expiresAtMs,
            expiresAt: new Date(expiresAtMs).toISOString(),
            cardPath: null,
            cardUrl: null,
          };

          loginRequests.set(requestId, loginReq);

          // Optional immediate auto-fill ONLY when explicitly allowed, policy is exact-domain auto-fill,
          // exact domain matches, site is NOT high-risk, a valid Neo page id is supplied,
          // and not a non-admin actor requesting a company/* credential.
          const isCompanyActorRequest = Boolean(scope.callerActorId && scope.parsed.kind === "company");
          const canAutoFill =
            allowAutoFill &&
            !isCompanyActorRequest &&
            handle &&
            handle.policy === "auto_fill_exact_domain" &&
            handle.site === normSite &&
            !isHighRiskSite(normSite) &&
            Number.isInteger(page) &&
            page >= 1 &&
            Boolean(neoAutofill);

          if (canAutoFill) {
            await executeAutofillForRequest(loginReq);
            sendJson(res, 200, formatLoginRequestPublic(loginReq));
            return true;
          }

          // When no credential is saved yet, mint a linked single-use Vault Card for the owner/admin.
          if (!handle || body.mintCard) {
            const minted = mintCardRecord({
              site: normSite,
              loginRequestId: requestId,
              suggestedUsername: body.suggestedUsername || "",
              policy: "require_approval",
              reason,
              namespace: scope.namespace,
            });
            loginReq.cardPath = minted.cardPath;
            loginReq.cardUrl = minted.cardUrl || null;
          }

          logSafe("login_request_created", {
            requestId,
            site: normSite,
            namespace: scope.namespace,
            neoServiceName,
            handleId: loginReq.handleId,
            hasSavedCredential: loginReq.hasSavedCredential,
            policy: loginReq.policy,
            surface: loginReq.surface,
          });

          if (body.notify !== false) {
            await notifyVaultEvent({
              type: "login_request",
              requestId,
              site: normSite,
              handleId: loginReq.handleId,
              username: handle?.username || (body.suggestedUsername ? String(body.suggestedUsername) : ""),
              hasSavedCredential: loginReq.hasSavedCredential,
              hasTotp: Boolean(handle?.hasTotp),
              cardUrl: loginReq.cardUrl || null,
              reason: loginReq.reason,
              surface: loginReq.surface,
              namespace: scope.namespace,
              ownerActorId: scope.parsed.ownerActorId,
              includeTenantFields: scope.hasExplicitTenantContext,
            });
          }

          sendJson(res, 201, formatLoginRequestPublic(loginReq));
          return true;
        }

        // GET /v1/login-requests/:id
        const getReqMatch = /^\/v1\/login-requests\/(req_[a-f0-9]{24})$/.exec(pathname);
        if (method === "GET" && getReqMatch) {
          const loginReq = loginRequests.get(getReqMatch[1]);
          if (!loginReq) {
            throw httpError(404, "Login request not found", "REQUEST_NOT_FOUND");
          }
          const callerActorId = extractCallerActorId(req);
          const nsParam = url.searchParams.get("namespace");
          assertNamespaceAccess({
            callerActorId,
            targetNamespace: loginReq.namespace,
            req,
            operation: "read_login_request",
          });
          if (nsParam && validateNamespace(nsParam) !== loginReq.namespace) {
            throw httpError(
              403,
              `NamespaceForbidden: login request belongs to "${loginReq.namespace}"`,
              "NamespaceForbidden",
            );
          }
          sendJson(res, 200, formatLoginRequestPublic(loginReq));
          return true;
        }

        // POST /v1/login-requests/:id/approve
        const approveMatch = /^\/v1\/login-requests\/(req_[a-f0-9]{24})\/approve$/.exec(pathname);
        if (method === "POST" && approveMatch) {
          const loginReq = loginRequests.get(approveMatch[1]);
          if (!loginReq) {
            throw httpError(404, "Login request not found", "REQUEST_NOT_FOUND");
          }
          const callerActorId = extractCallerActorId(req);
          const nsParam = url.searchParams.get("namespace");
          assertNamespaceAccess({
            callerActorId,
            targetNamespace: loginReq.namespace,
            req,
            operation: "decide_login_request",
          });
          if (nsParam && validateNamespace(nsParam) !== loginReq.namespace) {
            throw httpError(
              403,
              `NamespaceForbidden: login request belongs to "${loginReq.namespace}"`,
              "NamespaceForbidden",
            );
          }
          refreshRequestExpiry(loginReq);
          if (loginReq.status === "expired") {
            throw httpError(410, "Login request has expired", "REQUEST_EXPIRED");
          }
          if (loginReq.status !== "pending_approval") {
            throw httpError(
              409,
              `Login request is already ${loginReq.status}`,
              "REQUEST_ALREADY_RESOLVED",
            );
          }

          const body = await readJsonBody(req);
          if (body.namespace && validateNamespace(body.namespace) !== loginReq.namespace) {
            throw httpError(
              403,
              `NamespaceForbidden: login request belongs to "${loginReq.namespace}"`,
              "NamespaceForbidden",
            );
          }
          const result = await executeAutofillForRequest(loginReq, body);
          sendJson(res, 200, result);
          return true;
        }

        // POST /v1/login-requests/:id/reject
        const rejectMatch = /^\/v1\/login-requests\/(req_[a-f0-9]{24})\/reject$/.exec(pathname);
        if (method === "POST" && rejectMatch) {
          const loginReq = loginRequests.get(rejectMatch[1]);
          if (!loginReq) {
            throw httpError(404, "Login request not found", "REQUEST_NOT_FOUND");
          }
          const callerActorId = extractCallerActorId(req);
          const nsParam = url.searchParams.get("namespace");
          assertNamespaceAccess({
            callerActorId,
            targetNamespace: loginReq.namespace,
            req,
            operation: "decide_login_request",
          });
          if (nsParam && validateNamespace(nsParam) !== loginReq.namespace) {
            throw httpError(
              403,
              `NamespaceForbidden: login request belongs to "${loginReq.namespace}"`,
              "NamespaceForbidden",
            );
          }
          refreshRequestExpiry(loginReq);
          if (loginReq.status === "expired") {
            throw httpError(410, "Login request has expired", "REQUEST_EXPIRED");
          }
          if (loginReq.status !== "pending_approval") {
            throw httpError(
              409,
              `Login request is already ${loginReq.status}`,
              "REQUEST_ALREADY_RESOLVED",
            );
          }
          loginReq.status = "rejected";
          loginReq.resolvedAt = new Date(now()).toISOString();
          logSafe("login_request_rejected", {
            requestId: loginReq.requestId,
            site: loginReq.site,
            namespace: loginReq.namespace,
          });
          sendJson(res, 200, {
            requestId: loginReq.requestId,
            status: "rejected",
            resolvedAt: loginReq.resolvedAt,
          });
          return true;
        }
      }

      sendJson(res, 404, { error: "Unknown vault broker route" });
      return false;
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      const message = status >= 500 && !err?.status ? "Internal vault broker error" : err.message;
      logSafe("request_error", { method, pathname, status, code: err?.code || null });
      sendJson(res, status, { error: message, ...(err?.code ? { code: err.code } : {}) });
      return true;
    }
  }

  function createHttpServer() {
    return http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      void handle(req, res, url);
    });
  }

  return {
    handle,
    createHttpServer,
    isHighRiskSite,
    async close() {
      loginRequests.clear();
      cards.clear();
      if (typeof backend.close === "function") {
        await backend.close();
      }
    },
  };
}
