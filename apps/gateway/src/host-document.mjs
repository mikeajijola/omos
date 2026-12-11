// Trusted shell shared by personal and scoped company projections.
import {
  computeBrandCssVars,
  resolveFaviconUrl,
  resolveWelcomeHeadline,
  resolveWelcomeSubtext,
} from "./gateway/branding-store.mjs";

const escapeJson = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");

const escapeHtml = (value) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export function renderBrandVarsCss(cssVars = {}) {
  const vars = cssVars && typeof cssVars === "object" ? cssVars : {};
  const entries = [
    ["--brand-accent", vars["--brand-accent"] || "#1e4d3a"],
    ["--brand-accent-hover", vars["--brand-accent-hover"] || "#194131"],
    ["--brand-accent-soft", vars["--brand-accent-soft"] || "rgba(30, 77, 58, 0.10)"],
    ["--brand-accent-fg", vars["--brand-accent-fg"] || "#ffffff"],
    ["--brand-surface", vars["--brand-surface"] || "#f8f7f4"],
  ];
  return `:root{${entries.map(([k, v]) => `${k}:${String(v).replace(/[;<>{}]/g, "")}`).join(";")};}`;
}

export function hostDocument({
  nonce,
  csrf,
  basePath = null,
  recoveryOnly = false,
  startupError = "",
  browserAvailable = true,
  source,
  branding = null,
  cssVars = null,
}) {
  const resolvedCssVars = cssVars || computeBrandCssVars(branding || {});
  const companyName =
    typeof branding?.companyName === "string" && branding.companyName.trim()
      ? branding.companyName.trim()
      : "OmniSeed";
  const pageTitle =
    companyName !== "OmniSeed" ? companyName : "omniseedos";
  const rawFaviconHref = resolveFaviconUrl(branding || {});
  const basePrefix =
    typeof basePath === "string" && basePath && basePath !== "/"
      ? basePath.replace(/\/+$/, "")
      : "";
  const faviconHref =
    rawFaviconHref && rawFaviconHref.startsWith("/api/branding/logo")
      ? `${basePrefix}${rawFaviconHref}`
      : rawFaviconHref;
  const faviconTag = faviconHref
    ? `<link id="omos-brand-favicon" rel="icon" href="${escapeHtml(faviconHref)}">`
    : "";
  const brandVarsStyle = `<style id="omos-brand-vars">${renderBrandVarsCss(resolvedCssVars)}</style>`;
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta charset="utf-8"><title>${escapeHtml(pageTitle)}</title>${faviconTag}${brandVarsStyle}<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:var(--brand-surface,#fafbf8);color:#252c28;font:14px system-ui}iframe{border:0;width:100%;height:100%;display:block}#host-status{position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:10000;background:#fff;border:1px solid #e5e9e2;border-radius:10px;padding:8px 12px;box-shadow:0 3px 12px #0001;max-width:90%;display:none}#recovery{position:fixed;right:16px;bottom:16px;z-index:10001;border:1px solid #e5e9e2;border-radius:8px;background:#fff;color:var(--brand-accent,#244e40);padding:8px 12px;cursor:pointer}#recovery[hidden]{display:none}#recovery-panel header{display:flex;align-items:center;justify-content:space-between;gap:12px}#recovery-panel{display:none;position:fixed;right:12px;bottom:52px;background:white;border:1px solid #e5e9e2;padding:16px;border-radius:12px;z-index:10002;max-width:340px}button{font:inherit;cursor:pointer}#host-status button,#recovery-panel button{padding:6px 10px;background:#eef2ed;color:var(--brand-accent,#244e40);border:1px solid #e5e9e2;border-radius:6px;margin:4px}</style></head><body><div id="host-status" role="status"></div><div id="frames" style="height:100%"></div><button id="recovery" aria-label="Interface recovery" title="Interface recovery" hidden>Interface recovery</button><section id="recovery-panel"><header><h2>Interface recovery</h2><button id="close-recovery" aria-label="Close interface recovery">Close</button></header><p>The agent runs independently of this interface.</p><button id="saved-interface">Return to saved interface</button><button id="retry-interface">Retry loading interface</button><details id="recovery-chat"><summary>Continue with your agent</summary><p>The native agent is available even if this interface breaks.</p><pre id="recovery-transcript" role="log" style="max-height:260px;overflow:auto;white-space:pre-wrap"></pre><form id="recovery-form"><label for="recovery-message">Message your agent</label><textarea id="recovery-message" required style="display:block;width:95%;min-height:80px"></textarea><button type="submit">Send message</button><button type="button" id="recovery-stop">Stop turn</button></form><p id="recovery-message-status" role="status"></p></details><a id="return-interface" href="/">Return to interface</a><details><summary>Agent connection</summary><pre id="host-diagnostics"></pre></details></section><script nonce="${nonce}">window.__OMOS_HOST__=${escapeJson({ csrf, nonce, basePath, recoveryOnly, error: startupError, browserAvailable, branding, cssVars: resolvedCssVars })};\n${source}</script></body></html>`;
}

export function welcomeDocument({
  branding = {},
  cssVars = null,
  invite = null,
  inviteToken = "",
} = {}) {
  const resolvedCssVars = cssVars || computeBrandCssVars(branding || {});
  const companyName =
    typeof branding?.companyName === "string" && branding.companyName.trim()
      ? branding.companyName.trim()
      : "OmniSeed";
  const assistantName =
    typeof branding?.assistantName === "string" && branding.assistantName.trim()
      ? branding.assistantName.trim()
      : "OmniSeed";
  const tagline =
    typeof branding?.tagline === "string" ? branding.tagline.trim() : "";
  const headline = resolveWelcomeHeadline(branding);
  const subtext = resolveWelcomeSubtext(branding);
  const supportEmail =
    typeof branding?.supportEmail === "string"
      ? branding.supportEmail.trim()
      : "";
  const logoUrl =
    typeof branding?.logoUrl === "string" ? branding.logoUrl.trim() : "";
  const faviconHref = resolveFaviconUrl(branding || {});
  const monogram = companyName.slice(0, 1).toUpperCase() || "O";

  const logoMarkup = logoUrl
    ? `<img class="welcome-logo-img" src="${escapeHtml(logoUrl)}" alt="${escapeHtml(companyName)} logo">`
    : `<span class="welcome-logo-mark" aria-hidden="true">${escapeHtml(monogram)}</span>`;

  let inviteSection = "";
  if (inviteToken) {
    if (invite?.valid) {
      const targetHref = `/auth/invite?token=${encodeURIComponent(inviteToken)}`;
      inviteSection = `<div class="invite-card">
        <div class="invite-badge">Personal Invite Ready</div>
        <div class="invite-person"><strong>${escapeHtml(invite.name || invite.actorId || "Team member")}</strong>${invite.role ? `<span>${escapeHtml(invite.role)}</span>` : ""}</div>
        <a class="welcome-cta" href="${escapeHtml(targetHref)}">Activate My Workspace</a>
        <p class="invite-meta">Powered by ${escapeHtml(assistantName)}. Your workspace, personal memory, and dedicated browser stay private to you.</p>
      </div>`;
    } else {
      inviteSection = `<div class="invite-card invite-error" role="alert">
        <div class="invite-badge error">Invite Unavailable</div>
        <p>This invite link is invalid, expired, or has already been used. Ask your company administrator to send a fresh invite link.</p>
      </div>`;
    }
  } else {
    inviteSection = `<div class="invite-card">
      <a class="welcome-cta" href="/">Open Workspace</a>
      <p class="invite-meta">Assistant: ${escapeHtml(assistantName)}</p>
    </div>`;
  }

  const supportMarkup = supportEmail
    ? `<footer class="welcome-footer">Need help? Contact <a href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(supportEmail)}</a></footer>`
    : "";

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${escapeHtml(headline)} | ${escapeHtml(companyName)}</title>${faviconHref ? `<link rel="icon" href="${escapeHtml(faviconHref)}">` : ""}<style id="omos-brand-vars">${renderBrandVarsCss(resolvedCssVars)}</style><style>*{box-sizing:border-box}html,body{margin:0;min-height:100%;background:var(--brand-surface,#f8f7f4);color:#1f2924;font:15px/1.6 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}body{display:grid;place-items:center;padding:32px 16px}.welcome-shell{width:100%;max-width:480px;background:#ffffff;border:1px solid rgba(31,41,36,0.10);border-radius:18px;padding:36px 32px;box-shadow:0 18px 48px rgba(17,24,39,0.06);text-align:center}.welcome-brand{display:inline-flex;align-items:center;justify-content:center;gap:12px;margin-bottom:18px}.welcome-logo-img{width:40px;height:40px;object-fit:cover;border-radius:9px;display:block;flex-shrink:0}.welcome-logo-mark{width:40px;height:40px;border-radius:11px;background:var(--brand-accent,#1e4d3a);color:var(--brand-accent-fg,#ffffff);display:inline-grid;place-items:center;font-weight:700;font-size:18px}.welcome-company{text-align:left}.welcome-company strong{display:block;font-size:15px;font-weight:600;color:#111827;line-height:1.25}.welcome-company small{display:block;font-size:12px;color:#64746b}h1{margin:6px 0 10px;font-size:26px;line-height:1.2;letter-spacing:-0.02em;color:#111827}.welcome-subtext{margin:0 0 24px;font-size:14px;color:#526159}.invite-card{background:var(--brand-accent-soft,rgba(30,77,58,0.10));border:1px solid rgba(31,41,36,0.08);border-radius:14px;padding:20px}.invite-card.invite-error{background:#fef2f2;border-color:#fecaca;color:#991b1b}.invite-badge{display:inline-block;font-size:11px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:var(--brand-accent,#1e4d3a);margin-bottom:8px}.invite-badge.error{color:#b91c1c}.invite-person{margin-bottom:16px}.invite-person strong{display:block;font-size:17px;color:#111827}.invite-person span{display:block;font-size:13px;color:#526159}.welcome-cta{display:inline-flex;align-items:center;justify-content:center;width:100%;padding:12px 18px;border-radius:10px;background:var(--brand-accent,#1e4d3a);color:var(--brand-accent-fg,#ffffff);font-weight:600;font-size:14px;text-decoration:none;transition:background .15s}.welcome-cta:hover{background:var(--brand-accent-hover,#194131)}.invite-meta{margin:12px 0 0;font-size:12px;color:#526159}.welcome-footer{margin-top:20px;font-size:12px;color:#64746b}.welcome-footer a{color:var(--brand-accent,#1e4d3a);text-decoration:underline}</style></head><body><main class="welcome-shell" data-company-name="${escapeHtml(companyName)}" data-assistant-name="${escapeHtml(assistantName)}"><div class="welcome-brand">${logoMarkup}<div class="welcome-company"><strong>${escapeHtml(companyName)}</strong>${tagline ? `<small>${escapeHtml(tagline)}</small>` : ""}</div></div><h1>${escapeHtml(headline)}</h1><p class="welcome-subtext">${escapeHtml(subtext)}</p>${inviteSection}${supportMarkup}</main></body></html>`;
}
