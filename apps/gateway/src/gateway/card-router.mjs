import { compactSingleLine, normalizeTrustTier } from "./thread-repo.mjs";

export const INTERACTIVE_CARD_TYPES = Object.freeze([
  "vault_login",
  "browser_help",
  "none",
]);

export const DEFAULT_CARD_CLASSIFIER_TIMEOUT_MS = 1500;

const VALID_CARD_SET = new Set(INTERACTIVE_CARD_TYPES);

const TRIVIAL_CHAT_RE =
  /^(?:hi|hello|hey|yo|hiya|howdy|good\s+(?:morning|afternoon|evening)|thanks|thank\s+you|thx|ty|ok|okay|k|kk|yes|yep|yeah|no|nope|sure|cool|got\s+it|nice|great|awesome|perfect|sounds\s+good|ping|done|alright|fine)[!.?\s]*$/i;

const EXPLICIT_LOGIN_RE =
  /\b(?:log\s*in|login|log\s*into|sign\s*in|signin|sign\s*into|signed\s*out|logged\s*out|password|passcode|credentials?|2fa|two-factor|mfa|otp|totp|authenticate|authentication|sso|okta|vault\s+card)\b/i;

const CAPTCHA_HELP_RE =
  /\b(?:captcha|recaptcha|hcaptcha|turnstile|cloudflare\s+challenge|verify\s+you(?:'re|\s+are)\s+human|robot\s+check|anti-bot|puzzle\s+verification|visual\s+verification)\b/i;

const PORTAL_ACCOUNT_RE =
  /\b(?:my\s+(?:account|inbox|email|emails|mail|gmail|outlook|portal|dashboard|profile|applications?|messages|linkedin|github|calendar|billing|invoices?|job\s+applications?)|job\s*boards?|jobserve|reed\.co\.uk|totaljobs|indeed|cv-library|cwjobs|linkedin|workday|greenhouse|lever|apply\s+(?:for|to)\s+(?:jobs?|roles?|positions?|contracts?)|submit\s+(?:my\s+|the\s+)?(?:job\s+)?applications?|check\s+(?:my\s+)?(?:email|inbox|gmail|outlook|linkedin|portal|account|applications?|messages))\b/i;

const BROWSER_SIGNAL_RE =
  /(?:https?:\/\/|\bin\s+(?:my\s+|the\s+)?browser\b|\bbrowseros(?:-neo)?\b|\bopen\s+[a-z0-9-]+\.[a-z]{2,}\b)/i;

const PORTAL_ACTION_RE =
  /\b(?:apply|application|applications|submit|account|portal|inbox|email|dashboard|messages|profile|jobs?|careers?|register|member|client\s+portal|timesheet|expenses?|payroll)\b/i;

const RECENT_VAULT_CARD_RE =
  /\/vault\/card\/[A-Za-z0-9._-]+|\bvault\s+(?:credential\s+)?card\b|\bsign-?in\s+(?:card|link)\b/i;

const VAULT_RESEND_FOLLOWUP_RE =
  /\b(?:expired?|expiring|timed?\s*out|resend|re-?send|send\s+(?:it|that|the\s+(?:link|card)|another|a\s+new\s+one)\s+again|new\s+(?:link|card)|fresh\s+(?:link|card)|another\s+(?:link|card)|didn't\s+work|did\s+not\s+work|not\s+working|invalid\s+(?:link|card))\b/i;

function isSystemOneModel(model) {
  const clean = String(model || "").trim().toLowerCase();
  return (
    clean.startsWith("winnow:") ||
    clean.startsWith("laya:") ||
    clean === "winnow" ||
    clean === "laya"
  );
}

export function resolveCardClassifierTransport(api, endpoint, model) {
  const cleanApi = String(api || "").trim().toLowerCase();
  if (
    cleanApi === "openai" ||
    cleanApi === "openai_chat" ||
    cleanApi === "chat_completions"
  ) {
    return "openai_chat";
  }
  if (cleanApi === "systemone" || cleanApi === "ollaya") {
    return "systemone";
  }
  const cleanEndpoint = String(endpoint || "").trim().toLowerCase();
  if (cleanEndpoint.includes("/chat/completions")) return "openai_chat";
  const cleanModel = String(model || "").trim();
  if (cleanModel && !isSystemOneModel(cleanModel)) return "openai_chat";
  return "systemone";
}

export function resolveCardClassifierUrl(endpoint, transport) {
  const trimmed = String(endpoint || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (transport === "openai_chat") {
    if (trimmed.includes("/chat/completions")) return trimmed;
    if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
    return `${trimmed}/v1/chat/completions`;
  }
  if (trimmed.endsWith("/v1/systemone")) return trimmed;
  return `${trimmed}/v1/systemone`;
}

export function deterministicCardFallback({
  text = "",
  hasBrowserSurface = false,
} = {}) {
  const raw = String(text || "").trim();
  if (!raw || (raw.length <= 56 && TRIVIAL_CHAT_RE.test(raw))) {
    return {
      card: "none",
      confidence: 1,
      reason: "fallback_trivial",
      source: "fallback",
    };
  }
  if (EXPLICIT_LOGIN_RE.test(raw)) {
    return {
      card: "vault_login",
      confidence: 0.95,
      reason: "fallback_explicit_login",
      source: "fallback",
    };
  }
  if (CAPTCHA_HELP_RE.test(raw)) {
    return {
      card: "browser_help",
      confidence: 0.9,
      reason: "fallback_captcha_help",
      source: "fallback",
    };
  }
  if (PORTAL_ACCOUNT_RE.test(raw)) {
    return {
      card: "vault_login",
      confidence: 0.85,
      reason: "fallback_portal_account",
      source: "fallback",
    };
  }
  if (
    hasBrowserSurface &&
    BROWSER_SIGNAL_RE.test(raw) &&
    PORTAL_ACTION_RE.test(raw)
  ) {
    return {
      card: "vault_login",
      confidence: 0.8,
      reason: "fallback_browser_portal",
      source: "fallback",
    };
  }
  return {
    card: "none",
    confidence: 0.9,
    reason: "fallback_none",
    source: "fallback",
  };
}

function parseOpenAiCardChoice(parsed) {
  const content = parsed?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) return null;
  const trimmed = content.trim();
  if (VALID_CARD_SET.has(trimmed)) {
    return { card: trimmed, confidence: 0.85 };
  }
  const stripped = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    const obj = JSON.parse(stripped);
    const candidate =
      obj?.card ??
      obj?.choice ??
      obj?.interactive_card ??
      obj?.answers?.interactive_card?.choice ??
      null;
    if (typeof candidate === "string" && VALID_CARD_SET.has(candidate.trim())) {
      const conf = Number(
        obj?.confidence ?? obj?.answers?.interactive_card?.confidence ?? 0.85,
      );
      return {
        card: candidate.trim(),
        confidence:
          Number.isFinite(conf) && conf >= 0 && conf <= 1 ? conf : 0.85,
      };
    }
  } catch {
    // Ignore non-JSON output and try exact token scan below.
  }
  const tokenMatch = /\b(vault_login|browser_help|none)\b/.exec(stripped);
  if (tokenMatch) {
    return { card: tokenMatch[1], confidence: 0.75 };
  }
  return null;
}

/**
 * Classify which interactive card capability (vault_login, browser_help, or none)
 * should be surfaced for a user's private turn using the configured `ollaya`
 * (`winnow:e4b`) classifier, with a fast deterministic fallback on timeout or
 * when `OMOS_CLASSIFIER_URL` is unset.
 *
 * Strictly returns `none` with zero network calls on `shared`/`untrusted` turns.
 */
export async function classifyInteractiveCardIntent({
  text = "",
  trustTier = "private",
  hasBrowserSurface = false,
  sourceChannel = null,
  recentAssistantText = "",
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = undefined,
} = {}) {
  const tier = normalizeTrustTier(trustTier, "private");
  if (tier !== "private") {
    return {
      card: "none",
      confidence: 1,
      reason: "non_private_tier",
      source: "gate",
    };
  }

  const rawText = String(text || "").trim();
  if (!rawText || (rawText.length <= 56 && TRIVIAL_CHAT_RE.test(rawText))) {
    return {
      card: "none",
      confidence: 1,
      reason: "trivial_chat",
      source: "fast_path",
    };
  }

  const priorAssistant = String(recentAssistantText || "").trim();
  if (
    priorAssistant &&
    RECENT_VAULT_CARD_RE.test(priorAssistant) &&
    VAULT_RESEND_FOLLOWUP_RE.test(rawText)
  ) {
    return {
      card: "vault_login",
      confidence: 0.98,
      reason: "vault_card_resend_followup",
      source: "fast_path",
    };
  }

  const rawEndpoint =
    typeof env?.OMOS_CLASSIFIER_URL === "string"
      ? env.OMOS_CLASSIFIER_URL.trim()
      : "";
  if (!rawEndpoint || typeof fetchImpl !== "function") {
    return deterministicCardFallback({ text: rawText, hasBrowserSurface });
  }

  const model =
    typeof env?.OMOS_CLASSIFIER_MODEL === "string" &&
    env.OMOS_CLASSIFIER_MODEL.trim()
      ? env.OMOS_CLASSIFIER_MODEL.trim()
      : "winnow:e4b";
  const api =
    typeof env?.OMOS_CLASSIFIER_API === "string"
      ? env.OMOS_CLASSIFIER_API.trim()
      : "";
  const token =
    typeof env?.OMOS_CLASSIFIER_TOKEN === "string"
      ? env.OMOS_CLASSIFIER_TOKEN.trim()
      : "";
  const transport = resolveCardClassifierTransport(api, rawEndpoint, model);
  const url = resolveCardClassifierUrl(rawEndpoint, transport);
  if (!url) {
    return deterministicCardFallback({ text: rawText, hasBrowserSurface });
  }

  const rawTimeout =
    timeoutMs !== undefined
      ? Number(timeoutMs)
      : Number(
          env?.OMOS_CARD_CLASSIFIER_TIMEOUT_MS ||
            DEFAULT_CARD_CLASSIFIER_TIMEOUT_MS,
        );
  const effectiveTimeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= 50
      ? Math.min(rawTimeout, 5000)
      : DEFAULT_CARD_CLASSIFIER_TIMEOUT_MS;

  const cleanChannel =
    typeof sourceChannel === "string" && sourceChannel.trim()
      ? sourceChannel.trim().toLowerCase()
      : "";
  const stateText = [
    `Latest user message:\n${compactSingleLine(rawText, 700)}`,
    `Context: active_browser_surface=${Boolean(hasBrowserSurface)}${cleanChannel ? `, channel=${cleanChannel}` : ""}`,
  ].join("\n");

  const instructions =
    "Classify which interactive card capability should be equipped for this private user turn. Choose `vault_login` if the request involves logging in, signing in, passwords, 2FA/OTP, or accessing an authenticated account, portal, job board, inbox, email, dashboard, billing site, or submitting applications/forms that may hit a login wall. Choose `browser_help` if the request specifically asks to handle a CAPTCHA, robot check, or human visual verification without login credentials. Choose `none` for general chat, coding, local file editing, writing, or public unauthenticated lookups.";

  const criteria = {
    vault_login:
      "Sign-in, login, password, 2FA/OTP, SSO, or accessing an authenticated portal, job board, inbox, email, account, dashboard, or submitting applications/forms on a website.",
    browser_help:
      "Solving a CAPTCHA, anti-bot challenge, or visual human verification in the browser without login credentials.",
    none: "General conversation, coding, local files, writing, or public unauthenticated lookups that do not need a login card or CAPTCHA takeover card.",
  };

  const payload =
    transport === "openai_chat"
      ? {
          model,
          temperature: 0,
          max_tokens: 64,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content:
                'You are a deterministic interactive-card classifier. Return ONLY compact JSON: {"card":"vault_login|browser_help|none","confidence":0.0}',
            },
            {
              role: "user",
              content: `${stateText}\n\n${instructions}\nChoices:\n- vault_login: ${criteria.vault_login}\n- browser_help: ${criteria.browser_help}\n- none: ${criteria.none}`,
            },
          ],
        }
      : {
          model,
          state: stateText,
          questions: {
            interactive_card: {
              type: "choice",
              instructions,
              criteria,
            },
          },
        };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  timer.unref?.();

  try {
    const headers = { "content-type": "application/json" };
    if (token && !/[\r\n]/.test(token)) {
      headers.authorization = `Bearer ${token}`;
    }
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res?.ok) {
      return deterministicCardFallback({ text: rawText, hasBrowserSurface });
    }
    const parsed = await res.json();
    if (transport === "openai_chat") {
      const choice = parseOpenAiCardChoice(parsed);
      if (!choice) {
        return deterministicCardFallback({ text: rawText, hasBrowserSurface });
      }
      return {
        card: choice.card,
        confidence: choice.confidence,
        reason: "ollaya_openai_chat",
        source: "ollaya",
        model,
      };
    }

    if (parsed?.state_truncated === true) {
      return deterministicCardFallback({ text: rawText, hasBrowserSurface });
    }
    const answer = parsed?.answers?.interactive_card;
    if (
      !answer ||
      answer.type !== "choice" ||
      typeof answer.choice !== "string" ||
      !VALID_CARD_SET.has(answer.choice)
    ) {
      return deterministicCardFallback({ text: rawText, hasBrowserSurface });
    }
    const confidence = Number(answer.confidence ?? 0.85);
    return {
      card: answer.choice,
      confidence:
        Number.isFinite(confidence) && confidence >= 0 && confidence <= 1
          ? confidence
          : 0.85,
      reason: "ollaya_systemone",
      source: "ollaya",
      model: parsed?.model || model,
    };
  } catch {
    return deterministicCardFallback({ text: rawText, hasBrowserSurface });
  } finally {
    clearTimeout(timer);
  }
}
