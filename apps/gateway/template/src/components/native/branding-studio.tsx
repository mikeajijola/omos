import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  Check,
  Leaf,
  MessageCircle,
  Palette,
  RotateCcw,
  Save,
  Sparkles,
  Terminal,
  Upload,
} from "lucide-react";
import { hostFetch } from "../../bridge/client";
import {
  BRAND_ACCENT_PRESETS,
  applyLiveBranding,
  computeClientBrandCssVars,
  resolveBrandLogoSrc,
  resolveBrandLogoUrl,
  resolveChannelGreetingText,
  resolveWelcomeHeadlineText,
  resolveWelcomeSubtextText,
  useBranding,
  type BrandConfig,
} from "../../lib/ui/branding";

const MAX_LOGO_BYTES = 262144; // 256 KB
const ALLOWED_LOGO_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

const ADMIN_OMNICHANNEL_COMMANDS: ReadonlyArray<{
  command: string;
  description: string;
}> = [
  { command: "/fleet status", description: "Live fleet summary, sandboxes, browsers, and monthly spend" },
  { command: "/fleet people [query]", description: "List minted employees, channels, and spend caps" },
  { command: "/fleet mint Name | Role | member", description: "Mint an employee and generate a 24h single-use invite link" },
  { command: "/fleet invite <actorId>", description: "Generate a fresh 24h invite link for an active employee" },
  { command: "/fleet offboard <actorId>", description: "Instant revocation, session cancel, and browser teardown" },
  { command: "/fleet cap <actorId> <amount|off>", description: "Set or clear monthly USD AI spend cap" },
  { command: "/fleet spend", description: "Monthly AI spend total and per-employee breakdown" },
  { command: "/fleet wake <actorId> / sleep <actorId>", description: "Wake or hibernate an employee browser surface" },
  { command: "/fleet approvals", description: "List pending governance proposals" },
  { command: "/fleet approve <id> / reject <id>", description: "Approve or reject a pending proposal" },
  { command: "/brand", description: "Inspect current company branding settings" },
  { command: "/brand set company <Name>", description: "Update company name, assistant, accent, greeting, or tagline live" },
  { command: "/brand set accent #1d3557", description: "Apply a new hex accent color across web and invites" },
  { command: "/brand reset", description: "Reset company branding back to defaults" },
];

interface BrandingStudioProps {
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

export function BrandingStudio({ onNotice, onError }: BrandingStudioProps) {
  const brandSnapshot = useBranding();
  const [draft, setDraft] = useState<BrandConfig>(() => ({
    ...brandSnapshot.branding,
  }));
  const [logoPreviewDataUrl, setLogoPreviewDataUrl] = useState<string | null>(
    () => resolveBrandLogoSrc(brandSnapshot),
  );
  const [saving, setSaving] = useState(false);
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [localError, setLocalError] = useState("");
  const [localSuccess, setLocalSuccess] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    hostFetch("/api/host/branding", { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return null;
        return res.json();
      })
      .then((data) => {
        if (!active || !data?.branding) return;
        setDraft({ ...data.branding });
        const snap = applyLiveBranding(data.branding, data.cssVars || null, {
          notifyHost: false,
        });
        setLogoPreviewDataUrl(resolveBrandLogoSrc(snap));
      })
      .catch(() => {});
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  useEffect(() => {
    if (brandSnapshot.logoDataUrl) {
      setLogoPreviewDataUrl(brandSnapshot.logoDataUrl);
    }
  }, [brandSnapshot.logoDataUrl]);

  const previewCss = computeClientBrandCssVars(
    draft.accentColor,
    draft.surfaceColor,
  );
  const previewAccent = previewCss["--brand-accent"];
  const previewAccentFg = previewCss["--brand-accent-fg"];
  const previewAccentSoft = previewCss["--brand-accent-soft"];
  const previewSurface = previewCss["--brand-surface"];

  const previewLogoUrl =
    draft.logoUrl &&
    draft.logoUrl.startsWith("/api/branding/logo") &&
    logoPreviewDataUrl
      ? logoPreviewDataUrl
      : resolveBrandLogoUrl(draft.logoUrl, brandSnapshot);

  const previewHeadline = resolveWelcomeHeadlineText(draft);
  const previewSubtext = resolveWelcomeSubtextText(draft);
  const previewGreeting = resolveChannelGreetingText(draft);
  const previewCompany = draft.companyName.trim() || "OmniSeed";
  const previewAssistant = draft.assistantName.trim() || "OmniSeed";

  function updateField<K extends keyof BrandConfig>(
    key: K,
    value: BrandConfig[K],
  ) {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setLocalError("");
    setLocalSuccess("");
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setLocalError("");
    setLocalSuccess("");
    try {
      const response = await hostFetch("/api/host/branding", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          companyName: draft.companyName,
          assistantName: draft.assistantName,
          tagline: draft.tagline,
          logoUrl: draft.logoUrl,
          faviconUrl: draft.faviconUrl,
          accentColor: draft.accentColor,
          surfaceColor: draft.surfaceColor,
          welcomeHeadline: draft.welcomeHeadline,
          welcomeSubtext: draft.welcomeSubtext,
          channelGreeting: draft.channelGreeting,
          supportEmail: draft.supportEmail,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const msg = payload?.error || `Save failed (${response.status})`;
        setLocalError(msg);
        onError?.(msg);
        return;
      }
      if (payload?.branding) {
        setDraft({ ...payload.branding });
        const snap = applyLiveBranding(payload.branding, payload.cssVars || null, {
          notifyHost: true,
          ...(payload.branding.logoUrl?.startsWith("/api/branding/logo")
            ? { logoDataUrl: logoPreviewDataUrl }
            : { logoDataUrl: null }),
        });
        setLogoPreviewDataUrl(resolveBrandLogoSrc(snap));
      }
      const msg = "Company branding saved and applied live.";
      setLocalSuccess(msg);
      onNotice?.(msg);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to save branding.";
      setLocalError(msg);
      onError?.(msg);
    } finally {
      setSaving(false);
    }
  }

  async function handleLogoFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setLocalError("");
    setLocalSuccess("");

    if (!ALLOWED_LOGO_TYPES.has(file.type)) {
      setLocalError("Upload a PNG, JPEG, or WebP logo image (SVG is blocked for security).");
      event.target.value = "";
      return;
    }
    if (file.size > MAX_LOGO_BYTES) {
      setLocalError("Logo file exceeds the 256 KB size limit.");
      event.target.value = "";
      return;
    }

    setUploadingLogo(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () =>
          typeof reader.result === "string"
            ? resolve(reader.result)
            : reject(new Error("Could not read image file."));
        reader.onerror = () => reject(new Error("Could not read image file."));
        reader.readAsDataURL(file);
      });

      const response = await hostFetch("/api/host/branding/logo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          dataBase64: dataUrl,
          mimeType: file.type,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const msg = payload?.error || `Logo upload failed (${response.status})`;
        setLocalError(msg);
        onError?.(msg);
        return;
      }
      if (payload?.branding) {
        setDraft({ ...payload.branding });
        setLogoPreviewDataUrl(dataUrl);
        applyLiveBranding(payload.branding, payload.cssVars || null, {
          notifyHost: true,
          logoDataUrl: dataUrl,
        });
      }
      const msg = "Company logo uploaded and applied live.";
      setLocalSuccess(msg);
      onNotice?.(msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Logo upload failed.";
      setLocalError(msg);
      onError?.(msg);
    } finally {
      setUploadingLogo(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function handleReset() {
    setResetting(true);
    setLocalError("");
    setLocalSuccess("");
    try {
      const response = await hostFetch("/api/host/branding/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const msg = payload?.error || `Reset failed (${response.status})`;
        setLocalError(msg);
        onError?.(msg);
        return;
      }
      if (payload?.branding) {
        setDraft({ ...payload.branding });
        setLogoPreviewDataUrl(null);
        applyLiveBranding(payload.branding, payload.cssVars || null, {
          notifyHost: true,
          logoDataUrl: null,
        });
      }
      const msg = "Company branding reset to defaults.";
      setLocalSuccess(msg);
      onNotice?.(msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Reset failed.";
      setLocalError(msg);
      onError?.(msg);
    } finally {
      setResetting(false);
    }
  }

  return (
    <div className="branding-studio-root">
      <div className="branding-studio-layout">
        {/* Left column: Editable Branding Form */}
        <section className="admin-panel branding-form-panel">
          <div className="admin-panel-heading">
            <div>
              <h2>Company Branding Studio</h2>
              <p>
                Customise your company identity across Employee Workspaces,
                Invite Pages, Fleet Admin, Telegram, and WhatsApp.
              </p>
              <p className="branding-config-note">
                Branding can be configured via Terraform, Pulumi, Fleet Admin,
                Telegram (/brand), or WhatsApp (/brand).
              </p>
            </div>
            <Palette size={18} />
          </div>

          {localError && (
            <div className="admin-alert" role="alert">
              <span>{localError}</span>
            </div>
          )}
          {localSuccess && (
            <div className="admin-notice" role="status">
              <span>{localSuccess}</span>
            </div>
          )}

          <form className="branding-form" onSubmit={handleSave}>
            <div className="branding-field-row">
              <label className="branding-field">
                <span>Company Name</span>
                <input
                  type="text"
                  required
                  maxLength={80}
                  value={draft.companyName}
                  onChange={(e) => updateField("companyName", e.target.value)}
                  placeholder="Acme Legal"
                />
              </label>
              <label className="branding-field">
                <span>Assistant Name</span>
                <input
                  type="text"
                  required
                  maxLength={80}
                  value={draft.assistantName}
                  onChange={(e) => updateField("assistantName", e.target.value)}
                  placeholder="Acme AI"
                />
              </label>
            </div>

            <div className="branding-field-row">
              <label className="branding-field">
                <span>Tagline</span>
                <input
                  type="text"
                  maxLength={140}
                  value={draft.tagline}
                  onChange={(e) => updateField("tagline", e.target.value)}
                  placeholder="Private AI Workspace"
                />
              </label>
              <label className="branding-field">
                <span>Support Email</span>
                <input
                  type="email"
                  maxLength={120}
                  value={draft.supportEmail}
                  onChange={(e) => updateField("supportEmail", e.target.value)}
                  placeholder="it-support@company.com"
                />
              </label>
            </div>

            <div className="branding-field-row">
              <div className="branding-field">
                <span>Accent Colour</span>
                <div className="branding-color-input-row">
                  <input
                    type="color"
                    aria-label="Accent colour picker"
                    value={
                      /^#[0-9a-fA-F]{6}$/.test(draft.accentColor)
                        ? draft.accentColor
                        : "#1e4d3a"
                    }
                    onChange={(e) => updateField("accentColor", e.target.value)}
                  />
                  <input
                    type="text"
                    aria-label="Accent colour hex"
                    maxLength={7}
                    value={draft.accentColor}
                    onChange={(e) => updateField("accentColor", e.target.value)}
                    placeholder="#1e4d3a"
                  />
                </div>
                <div className="branding-swatches" role="group" aria-label="Accent colour presets">
                  {BRAND_ACCENT_PRESETS.map((preset) => (
                    <button
                      key={preset.hex}
                      type="button"
                      className={`branding-swatch ${
                        draft.accentColor.toLowerCase() === preset.hex
                          ? "is-selected"
                          : ""
                      }`}
                      style={{ background: preset.hex }}
                      title={`${preset.label} (${preset.hex})`}
                      aria-label={`Use ${preset.label} accent ${preset.hex}`}
                      onClick={() => updateField("accentColor", preset.hex)}
                    >
                      {draft.accentColor.toLowerCase() === preset.hex && (
                        <Check size={12} color="#ffffff" />
                      )}
                    </button>
                  ))}
                </div>
              </div>

              <div className="branding-field">
                <span>Surface Colour</span>
                <div className="branding-color-input-row">
                  <input
                    type="color"
                    aria-label="Surface colour picker"
                    value={
                      /^#[0-9a-fA-F]{6}$/.test(draft.surfaceColor)
                        ? draft.surfaceColor
                        : "#f8f7f4"
                    }
                    onChange={(e) => updateField("surfaceColor", e.target.value)}
                  />
                  <input
                    type="text"
                    aria-label="Surface colour hex"
                    maxLength={7}
                    value={draft.surfaceColor}
                    onChange={(e) => updateField("surfaceColor", e.target.value)}
                    placeholder="#f8f7f4"
                  />
                </div>
              </div>
            </div>

            <div className="branding-field">
              <span>Company Logo (PNG, JPEG, or WebP up to 256 KB)</span>
              <div className="branding-logo-controls">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleLogoFileChange}
                  disabled={uploadingLogo}
                  aria-label="Upload company logo"
                />
                <button
                  type="button"
                  className="admin-secondary"
                  disabled={uploadingLogo}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={14} />
                  {uploadingLogo ? "Uploading..." : "Upload Logo"}
                </button>
                {draft.logoUrl && (
                  <button
                    type="button"
                    className="admin-secondary"
                    onClick={() => {
                      updateField("logoUrl", "");
                      setLogoPreviewDataUrl(null);
                    }}
                  >
                    Clear Logo
                  </button>
                )}
              </div>
              <input
                type="text"
                maxLength={512}
                value={draft.logoUrl}
                onChange={(e) => updateField("logoUrl", e.target.value)}
                placeholder="https://cdn.company.com/logo.png or upload above"
                aria-label="Logo URL"
              />
            </div>

            <label className="branding-field">
              <span>Welcome Headline</span>
              <input
                type="text"
                maxLength={120}
                value={draft.welcomeHeadline}
                onChange={(e) => updateField("welcomeHeadline", e.target.value)}
                placeholder={`Welcome to ${previewCompany}`}
              />
            </label>

            <label className="branding-field">
              <span>Welcome Subtext</span>
              <textarea
                rows={2}
                maxLength={280}
                value={draft.welcomeSubtext}
                onChange={(e) => updateField("welcomeSubtext", e.target.value)}
                placeholder="Activate your private AI workspace and dedicated browser."
              />
            </label>

            <label className="branding-field">
              <span>Telegram / WhatsApp Channel Greeting</span>
              <textarea
                rows={2}
                maxLength={280}
                value={draft.channelGreeting}
                onChange={(e) => updateField("channelGreeting", e.target.value)}
                placeholder={`Hi! I am ${previewAssistant} for ${previewCompany}. Send a message anytime or type /help for commands.`}
              />
            </label>

            <div className="branding-form-actions">
              <button
                type="submit"
                className="admin-primary"
                disabled={saving || resetting}
              >
                <Save size={14} />
                {saving ? "Saving..." : "Save Branding"}
              </button>
              <button
                type="button"
                className="admin-secondary"
                disabled={saving || resetting}
                onClick={handleReset}
              >
                <RotateCcw size={14} />
                {resetting ? "Resetting..." : "Reset to Defaults"}
              </button>
            </div>
          </form>
        </section>

        {/* Right column: Live Omnichannel Preview */}
        <section className="admin-panel branding-preview-panel" aria-label="Live Omnichannel Preview">
          <div className="admin-panel-heading">
            <div>
              <h2>Live Omnichannel Preview</h2>
              <p>Updates immediately as you type.</p>
            </div>
            <Sparkles size={18} />
          </div>

          <div className="branding-preview-stack">
            {/* (a) Employee Web Header preview */}
            <div className="branding-preview-block">
              <span className="branding-preview-label">Employee Web Header</span>
              <div
                className="branding-preview-web-header"
                style={{ background: previewSurface }}
              >
                <div className="branding-preview-brand-row">
                  {previewLogoUrl ? (
                    <img
                      src={previewLogoUrl}
                      alt={`${previewCompany} preview logo`}
                      className="branding-preview-logo-img"
                    />
                  ) : (
                    <span
                      className="branding-preview-logo-badge"
                      style={{
                        background: previewAccent,
                        color: previewAccentFg,
                      }}
                    >
                      <Leaf size={14} />
                    </span>
                  )}
                  <div>
                    <strong>{previewCompany}</strong>
                    {draft.tagline && <small>{draft.tagline}</small>}
                  </div>
                </div>
                <span
                  className="branding-preview-pill"
                  style={{
                    background: previewAccent,
                    color: previewAccentFg,
                  }}
                >
                  Ask {previewAssistant}
                </span>
              </div>
            </div>

            {/* (b) Welcome / Invite Card preview */}
            <div className="branding-preview-block">
              <span className="branding-preview-label">Welcome &amp; Invite Page</span>
              <div
                className="branding-preview-welcome"
                style={{ background: previewSurface }}
              >
                <div className="branding-preview-welcome-card">
                  <div className="branding-preview-welcome-brand">
                    {previewLogoUrl ? (
                      <img
                        src={previewLogoUrl}
                        alt={`${previewCompany} invite logo`}
                        className="branding-preview-logo-img"
                      />
                    ) : (
                      <span
                        className="branding-preview-logo-badge"
                        style={{
                          background: previewAccent,
                          color: previewAccentFg,
                        }}
                      >
                        {previewCompany.slice(0, 1).toUpperCase()}
                      </span>
                    )}
                    <span>{previewCompany}</span>
                  </div>
                  <h3>{previewHeadline}</h3>
                  <p>{previewSubtext}</p>
                  <div
                    className="branding-preview-invite-box"
                    style={{ background: previewAccentSoft }}
                  >
                    <span
                      className="branding-preview-cta"
                      style={{
                        background: previewAccent,
                        color: previewAccentFg,
                      }}
                    >
                      Activate My Workspace
                    </span>
                  </div>
                  {draft.supportEmail && (
                    <small className="branding-preview-support">
                      Support: {draft.supportEmail}
                    </small>
                  )}
                </div>
              </div>
            </div>

            {/* (c) Telegram / WhatsApp Greeting preview */}
            <div className="branding-preview-block">
              <span className="branding-preview-label">Telegram &amp; WhatsApp Greeting</span>
              <div className="branding-preview-chat">
                <div className="branding-preview-chat-head">
                  <MessageCircle size={14} style={{ color: previewAccent }} />
                  <strong>{previewAssistant}</strong>
                  <span>{previewCompany}</span>
                </div>
                <div
                  className="branding-preview-chat-bubble"
                  style={{ borderLeftColor: previewAccent }}
                >
                  {previewGreeting}
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Read-only Admin Omnichannel Commands Cheat Sheet */}
      <section className="admin-panel branding-commands-panel">
        <div className="admin-panel-heading">
          <div>
            <h2>Admin Omnichannel Commands (Telegram &amp; WhatsApp)</h2>
            <p>
              Verified company owners and admins can run these fleet and
              branding commands directly from Telegram or Vonage WhatsApp.
            </p>
          </div>
          <Terminal size={18} />
        </div>
        <div className="branding-commands-grid">
          {ADMIN_OMNICHANNEL_COMMANDS.map((item) => (
            <div key={item.command} className="branding-command-item">
              <code>{item.command}</code>
              <span>{item.description}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
