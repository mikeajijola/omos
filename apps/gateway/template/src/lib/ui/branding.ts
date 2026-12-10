import { useSyncExternalStore } from "react";
import { bootstrap, notify } from "../../bridge/client";

export interface BrandConfig {
  companyName: string;
  assistantName: string;
  tagline: string;
  logoUrl: string;
  faviconUrl: string;
  accentColor: string;
  surfaceColor: string;
  welcomeHeadline: string;
  welcomeSubtext: string;
  channelGreeting: string;
  supportEmail: string;
  logoHash?: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface BrandCssVars {
  "--brand-accent": string;
  "--brand-accent-hover": string;
  "--brand-accent-soft": string;
  "--brand-accent-fg": string;
  "--brand-surface": string;
}

export interface BrandSnapshot {
  branding: BrandConfig;
  cssVars: BrandCssVars;
  logoDataUrl: string | null;
}

export const DEFAULT_BRANDING: BrandConfig = {
  companyName: "OmniSeed",
  assistantName: "OmniSeed",
  tagline: "Private AI Workspace",
  logoUrl: "",
  faviconUrl: "",
  accentColor: "#1e4d3a",
  surfaceColor: "#f8f7f4",
  welcomeHeadline: "",
  welcomeSubtext: "",
  channelGreeting: "",
  supportEmail: "",
  logoHash: "",
  updatedAt: "",
  updatedBy: "system",
};

export const BRAND_ACCENT_PRESETS: ReadonlyArray<{
  label: string;
  hex: string;
}> = [
  { label: "Deep Forest", hex: "#023225" },
  { label: "Forest", hex: "#1e4d3a" },
  { label: "Navy", hex: "#1d3557" },
  { label: "Indigo", hex: "#3730a3" },
  { label: "Burgundy", hex: "#7c2d3a" },
  { label: "Charcoal", hex: "#1f2937" },
];

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function parseRgb(hex: string): { r: number; g: number; b: number } {
  const clean = HEX_RE.test(hex) ? hex.slice(1) : "1e4d3a";
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    "#" +
    [clamp(r), clamp(g), clamp(b)]
      .map((c) => c.toString(16).padStart(2, "0"))
      .join("")
  );
}

function relativeLuminance(r: number, g: number, b: number): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

const DARK_LUM = relativeLuminance(0x11, 0x18, 0x27);

export function computeClientBrandCssVars(
  accentColor?: string | null,
  surfaceColor?: string | null,
): BrandCssVars {
  const accent = HEX_RE.test(String(accentColor || ""))
    ? String(accentColor).toLowerCase()
    : "#1e4d3a";
  const surface = HEX_RE.test(String(surfaceColor || ""))
    ? String(surfaceColor).toLowerCase()
    : "#f8f7f4";
  const { r, g, b } = parseRgb(accent);
  const hover = rgbToHex(r * 0.85, g * 0.85, b * 0.85);
  const soft = `rgba(${r}, ${g}, ${b}, 0.10)`;
  const lum = relativeLuminance(r, g, b);
  const whiteContrast = (1.0 + 0.05) / (lum + 0.05);
  const darkContrast = (lum + 0.05) / (DARK_LUM + 0.05);
  const accentFg = whiteContrast >= darkContrast ? "#ffffff" : "#111827";
  return {
    "--brand-accent": accent,
    "--brand-accent-hover": hover,
    "--brand-accent-soft": soft,
    "--brand-accent-fg": accentFg,
    "--brand-surface": surface,
  };
}

export function resolveWelcomeHeadlineText(
  branding: Partial<BrandConfig>,
): string {
  const custom = (branding.welcomeHeadline || "").trim();
  if (custom) return custom;
  const company = (branding.companyName || "").trim() || "OmniSeed";
  return `Welcome to ${company}`;
}

export function resolveWelcomeSubtextText(
  branding: Partial<BrandConfig>,
): string {
  const custom = (branding.welcomeSubtext || "").trim();
  if (custom) return custom;
  return "Activate your private AI workspace and dedicated browser.";
}

export function resolveChannelGreetingText(
  branding: Partial<BrandConfig>,
): string {
  const custom = (branding.channelGreeting || "").trim();
  if (custom) return custom;
  const assistant = (branding.assistantName || "").trim() || "OmniSeed";
  const company = (branding.companyName || "").trim() || "OmniSeed";
  return `Hi! I am ${assistant} for ${company}. Send a message anytime or type /help for commands.`;
}

function normalizeBranding(raw?: Partial<BrandConfig> | null): BrandConfig {
  const b = (bootstrap as any) || {};
  return {
    ...DEFAULT_BRANDING,
    ...(typeof b.assistantName === "string" && b.assistantName.trim()
      ? { assistantName: b.assistantName.trim() }
      : {}),
    ...(typeof b.companyName === "string" && b.companyName.trim()
      ? { companyName: b.companyName.trim() }
      : {}),
    ...(raw && typeof raw === "object" ? raw : {}),
  };
}

function buildInitialSnapshot(): BrandSnapshot {
  const b = (bootstrap as any) || {};
  const branding = normalizeBranding(b.branding || null);
  const cssVars: BrandCssVars =
    b.cssVars && typeof b.cssVars === "object"
      ? {
          ...computeClientBrandCssVars(
            branding.accentColor,
            branding.surfaceColor,
          ),
          ...b.cssVars,
        }
      : computeClientBrandCssVars(branding.accentColor, branding.surfaceColor);
  const logoDataUrl =
    typeof b.brandingLogoDataUrl === "string" && b.brandingLogoDataUrl
      ? b.brandingLogoDataUrl
      : null;
  return { branding, cssVars, logoDataUrl };
}

let currentSnapshot: BrandSnapshot = buildInitialSnapshot();
const listeners = new Set<() => void>();

function applyCssVarsToDocument(cssVars: BrandCssVars) {
  if (typeof document === "undefined" || !document.documentElement) return;
  const rootStyle = document.documentElement.style;
  for (const [key, value] of Object.entries(cssVars)) {
    rootStyle.setProperty(key, value);
  }
}

export function resolveBrandLogoUrl(
  rawLogoUrl?: string | null,
  snapshot: Pick<BrandSnapshot, "branding" | "logoDataUrl"> = currentSnapshot,
): string | null {
  const url = (rawLogoUrl ?? snapshot?.branding?.logoUrl ?? "").trim();
  if (!url) return null;
  if (url.startsWith("https://")) {
    return url;
  }
  if (url.startsWith("/api/branding/logo")) {
    if (
      snapshot?.logoDataUrl &&
      (!rawLogoUrl || snapshot.branding?.logoUrl === url)
    ) {
      return snapshot.logoDataUrl;
    }
    const b = (bootstrap as any) || {};
    const hostOrigin =
      typeof b.hostOrigin === "string" &&
      b.hostOrigin &&
      b.hostOrigin !== "null"
        ? b.hostOrigin.replace(/\/+$/, "")
        : typeof window !== "undefined" &&
            window.location?.origin &&
            window.location.origin !== "null"
          ? window.location.origin.replace(/\/+$/, "")
          : "";
    const basePath =
      typeof b.basePath === "string" && b.basePath.startsWith("/")
        ? b.basePath.replace(/\/+$/, "")
        : "";
    if (hostOrigin) {
      return `${hostOrigin}${basePath}${url}`;
    }
    return url;
  }
  return null;
}

export function resolveBrandLogoSrc(snapshot: BrandSnapshot): string | null {
  return resolveBrandLogoUrl(snapshot.branding.logoUrl, snapshot);
}

export function applyLiveBranding(
  nextBranding: Partial<BrandConfig>,
  nextCssVars?: Partial<BrandCssVars> | null,
  {
    notifyHost = true,
    logoDataUrl = undefined,
  }: { notifyHost?: boolean; logoDataUrl?: string | null | undefined } = {},
): BrandSnapshot {
  const merged = normalizeBranding({
    ...currentSnapshot.branding,
    ...nextBranding,
  });
  const computed = computeClientBrandCssVars(
    merged.accentColor,
    merged.surfaceColor,
  );
  const cssVars: BrandCssVars = nextCssVars
    ? { ...computed, ...nextCssVars }
    : computed;

  let resolvedLogoData =
    logoDataUrl !== undefined ? logoDataUrl : currentSnapshot.logoDataUrl;
  if (!merged.logoUrl || !merged.logoUrl.startsWith("/api/branding/logo")) {
    resolvedLogoData = null;
  }

  currentSnapshot = {
    branding: merged,
    cssVars,
    logoDataUrl: resolvedLogoData,
  };

  applyCssVarsToDocument(cssVars);

  const b = bootstrap as any;
  if (b && typeof b === "object") {
    b.branding = merged;
    b.cssVars = cssVars;
    b.assistantName = merged.assistantName;
    b.companyName = merged.companyName;
    if (b.session && typeof b.session === "object") {
      b.session.assistantName = merged.assistantName;
      b.session.companyName = merged.companyName;
    }
  }

  if (typeof document !== "undefined" && merged.companyName) {
    document.title =
      merged.companyName !== "OmniSeed" ? merged.companyName : "omniseedos";
  }

  if (notifyHost) {
    try {
      notify("branding.updated", { branding: merged, cssVars });
    } catch {
      // Ignore in SSR or test environments without parent window.
    }
  }

  for (const listener of listeners) {
    listener();
  }
  return currentSnapshot;
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("omos:host-event", (event: Event) => {
    const detail = (event as CustomEvent)?.detail;
    if (detail?.type === "branding.updated" && detail.branding) {
      const b = bootstrap as any;
      if (b && typeof b === "object") {
        if (typeof detail.hostOrigin === "string" && detail.hostOrigin) {
          b.hostOrigin = detail.hostOrigin;
        }
        if (typeof detail.basePath === "string" && detail.basePath) {
          b.basePath = detail.basePath;
        }
      }
      applyLiveBranding(detail.branding, detail.cssVars || null, {
        notifyHost: false,
        logoDataUrl:
          typeof detail.logoDataUrl === "string"
            ? detail.logoDataUrl
            : detail.logoDataUrl === null
              ? null
              : detail.branding.logoUrl?.startsWith("/api/branding/logo")
                ? currentSnapshot.logoDataUrl
                : null,
      });
    }
  });
}

export function useBranding(): BrandSnapshot {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => currentSnapshot,
    () => currentSnapshot,
  );
}
