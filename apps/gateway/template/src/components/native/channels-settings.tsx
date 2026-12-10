import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  Globe,
  Lock,
  MessageCircle,
  RefreshCw,
  Send,
  Unlink,
} from "lucide-react";
import { hostFetch } from "../../bridge/client";

type ChannelKind = "telegram" | "whatsapp" | "slack";

type ChannelBinding = {
  channel: string;
  externalId: string;
  displayName?: string;
  boundAt?: string;
};

type ChannelsState = {
  actorId: string | null;
  actorName: string;
  fleetMode?: boolean;
  message?: string;
  companyChannels: {
    telegram: { configured: boolean; botUsername: string };
    whatsapp: { configured: boolean; number: string };
    slack: { configured: boolean };
  };
  bindings: ChannelBinding[];
  web: { connected: boolean; origin?: string };
};

type ActivePairing = {
  code: string;
  channel: ChannelKind;
  actorId: string;
  actorName: string;
  expiresAt: string;
  ttlSeconds: number;
  deepLink: string | null;
  fallbackCommand: string;
  initialIds: string[];
};

function formatBoundDate(raw?: string): string {
  if (!raw) return "";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return "";
  try {
    return new Date(ms).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  } catch {
    return "";
  }
}

function formatRemainingTime(expiresAt: string, nowMs: number): {
  expired: boolean;
  label: string;
} {
  const target = Date.parse(expiresAt);
  if (!Number.isFinite(target)) {
    return { expired: false, label: "Expires in 10 minutes · Single-use" };
  }
  const diffSec = Math.max(0, Math.ceil((target - nowMs) / 1000));
  if (diffSec <= 0) {
    return { expired: true, label: "Code expired · Generate a fresh code" };
  }
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins >= 10 && secs === 0) {
    return { expired: false, label: "Expires in 10 minutes · Single-use" };
  }
  if (mins > 0) {
    return {
      expired: false,
      label: `Expires in ${mins}m ${String(secs).padStart(2, "0")}s · Single-use`,
    };
  }
  return { expired: false, label: `Expires in ${secs}s · Single-use` };
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below inside sandboxed iframes.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-9999px";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function ChannelsSettings() {
  const [state, setState] = useState<ChannelsState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [pairingBusy, setPairingBusy] = useState<ChannelKind | null>(null);
  const [disconnectingKey, setDisconnectingKey] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [activePair, setActivePair] = useState<ActivePairing | null>(null);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [copyFallbackHint, setCopyFallbackHint] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const copyTimerRef = useRef<number | null>(null);

  const loadChannels = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}): Promise<ChannelsState | null> => {
      if (!silent) setError("");
      try {
        const res = await hostFetch("/api/channels", { cache: "no-store" });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(payload?.error || "Could not load channel connections.");
        }
        const normalized: ChannelsState = {
          actorId:
            typeof payload?.actorId === "string" && payload.actorId.trim()
              ? payload.actorId.trim()
              : null,
          actorName: String(payload?.actorName || ""),
          fleetMode: payload?.fleetMode !== false,
          message: typeof payload?.message === "string" ? payload.message : undefined,
          companyChannels: {
            telegram: {
              configured: Boolean(payload?.companyChannels?.telegram?.configured),
              botUsername: String(payload?.companyChannels?.telegram?.botUsername || "").replace(
                /^@+/,
                "",
              ),
            },
            whatsapp: {
              configured: Boolean(payload?.companyChannels?.whatsapp?.configured),
              number: String(payload?.companyChannels?.whatsapp?.number || ""),
            },
            slack: {
              configured: Boolean(payload?.companyChannels?.slack?.configured),
            },
          },
          bindings: Array.isArray(payload?.bindings) ? payload.bindings : [],
          web: {
            connected: payload?.web?.connected !== false,
            origin: typeof payload?.web?.origin === "string" ? payload.web.origin : undefined,
          },
        };
        setState(normalized);
        return normalized;
      } catch (err) {
        if (!silent) {
          setError(
            err instanceof Error ? err.message : "Could not load channel connections.",
          );
        }
        return null;
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadChannels();
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [loadChannels]);

  // Live 1s countdown ticker while a pairing box is active.
  useEffect(() => {
    if (!activePair) return;
    setNowMs(Date.now());
    const tick = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(tick);
  }, [activePair]);

  // Gentle 5s auto-poll while pairing box is open until the new binding appears.
  useEffect(() => {
    if (!activePair) return;
    let cancelled = false;
    const targetChannel = activePair.channel;
    const initialSet = new Set(activePair.initialIds);
    const expiresMs = Date.parse(activePair.expiresAt);

    const poll = async () => {
      if (cancelled) return;
      if (Number.isFinite(expiresMs) && Date.now() >= expiresMs) return;
      const latest = await loadChannels({ silent: true });
      if (cancelled || !latest) return;
      const currentForChannel = latest.bindings.filter((b) => b.channel === targetChannel);
      const hasNew =
        currentForChannel.length > initialSet.size ||
        currentForChannel.some((b) => !initialSet.has(b.externalId));
      if (hasNew) {
        setActivePair(null);
        setStatusMessage(
          targetChannel === "telegram"
            ? "Telegram connected. Every message now routes privately to your workspace."
            : targetChannel === "whatsapp"
              ? "WhatsApp connected. Every message now routes privately to your workspace."
              : "Channel connected.",
        );
      }
    };

    const timer = window.setInterval(() => {
      void poll();
    }, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activePair, loadChannels]);

  async function startPairing(channel: ChannelKind) {
    if (pairingBusy) return;
    setPairingBusy(channel);
    setError("");
    setStatusMessage("");
    setCopiedCommand(false);
    setCopyFallbackHint(false);
    try {
      const res = await hostFetch("/api/channels/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(payload?.error || `Could not start ${channel} pairing.`);
      }
      const existingIds = (state?.bindings || [])
        .filter((b) => b.channel === channel)
        .map((b) => b.externalId);
      setActivePair({
        code: String(payload.code || ""),
        channel,
        actorId: String(payload.actorId || state?.actorId || ""),
        actorName: String(payload.actorName || state?.actorName || ""),
        expiresAt: String(payload.expiresAt || ""),
        ttlSeconds: Number(payload.ttlSeconds || 600),
        deepLink: typeof payload.deepLink === "string" && payload.deepLink ? payload.deepLink : null,
        fallbackCommand: String(
          payload.fallbackCommand ||
            (channel === "telegram" ? `/pair ${payload.code}` : `PAIR ${payload.code}`),
        ),
        initialIds: existingIds,
      });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not generate a pairing code.",
      );
    } finally {
      setPairingBusy(null);
    }
  }

  async function disconnectBinding(binding: ChannelBinding) {
    const key = `${binding.channel}:${binding.externalId}`;
    if (disconnectingKey) return;
    setDisconnectingKey(key);
    setError("");
    setStatusMessage("");
    try {
      const res = await hostFetch("/api/channels", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channel: binding.channel,
          externalId: binding.externalId,
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(payload?.error || "Could not disconnect this channel.");
      }
      setState((prev) =>
        prev
          ? {
              ...prev,
              bindings: Array.isArray(payload?.bindings)
                ? payload.bindings
                : prev.bindings.filter(
                    (b) =>
                      !(
                        b.channel === binding.channel &&
                        b.externalId === binding.externalId
                      ),
                  ),
            }
          : prev,
      );
      setStatusMessage(
        `Disconnected ${binding.displayName || binding.externalId} from ${binding.channel}.`,
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not disconnect this channel.",
      );
    } finally {
      setDisconnectingKey(null);
    }
  }

  async function handleManualRefresh() {
    if (refreshing) return;
    setRefreshing(true);
    setError("");
    try {
      const latest = await loadChannels();
      if (latest && activePair) {
        const initialSet = new Set(activePair.initialIds);
        const currentForChannel = latest.bindings.filter(
          (b) => b.channel === activePair.channel,
        );
        const hasNew =
          currentForChannel.length > initialSet.size ||
          currentForChannel.some((b) => !initialSet.has(b.externalId));
        if (hasNew) {
          const ch = activePair.channel;
          setActivePair(null);
          setStatusMessage(
            ch === "telegram"
              ? "Telegram connected. Every message now routes privately to your workspace."
              : ch === "whatsapp"
                ? "WhatsApp connected. Every message now routes privately to your workspace."
                : "Channel connected.",
          );
        } else {
          setStatusMessage(
            "Still waiting for confirmation. Tap Start in the messaging app and refresh again.",
          );
        }
      }
    } finally {
      setRefreshing(false);
    }
  }

  async function handleCopyCommand(command: string) {
    const ok = await copyTextWithFallback(command);
    if (ok) {
      setCopiedCommand(true);
      setCopyFallbackHint(false);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedCommand(false);
      }, 2500);
    } else {
      setCopyFallbackHint(true);
    }
  }

  const telegramBindings = (state?.bindings || []).filter(
    (b) => b.channel === "telegram",
  );
  const whatsappBindings = (state?.bindings || []).filter(
    (b) => b.channel === "whatsapp",
  );
  const tgConfig = state?.companyChannels.telegram;
  const waConfig = state?.companyChannels.whatsapp;

  const renderPairingBox = (channel: "telegram" | "whatsapp") => {
    if (!activePair || activePair.channel !== channel) return null;
    const expiry = formatRemainingTime(activePair.expiresAt, nowMs);
    const isTelegram = channel === "telegram";

    return (
      <div
        role="region"
        aria-label={isTelegram ? "Telegram pairing instructions" : "WhatsApp pairing instructions"}
        style={{
          marginTop: "14px",
          padding: "16px",
          borderRadius: "12px",
          background: "var(--surface)",
          border: "1px solid var(--border)",
        }}
      >
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            marginBottom: "12px",
          }}
        >
          <div>
            <strong style={{ fontSize: "13px", display: "block" }}>
              {isTelegram ? "Pair your Telegram account" : "Pair your WhatsApp account"}
            </strong>
            <small style={{ color: "var(--muted-foreground)", fontSize: "12px" }}>
              {expiry.label}
            </small>
          </div>
          <button
            type="button"
            className="workspace-button"
            onClick={() => setActivePair(null)}
            style={{ padding: "5px 10px" }}
          >
            Dismiss
          </button>
        </div>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "10px",
            marginBottom: "12px",
          }}
        >
          {activePair.deepLink && !expiry.expired && (
            <a
              href={activePair.deepLink}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                padding: "9px 14px",
                borderRadius: "8px",
                background: "var(--primary)",
                color: "var(--primary-foreground, #ffffff)",
                fontSize: "12px",
                fontWeight: 500,
                textDecoration: "none",
              }}
            >
              <span>
                {isTelegram ? "Open in Telegram (1-tap)" : "Open in WhatsApp (1-tap)"}
              </span>
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          )}
          {expiry.expired ? (
            <button
              type="button"
              className="workspace-button"
              disabled={pairingBusy === channel}
              onClick={() => void startPairing(channel)}
            >
              Generate fresh code
            </button>
          ) : (
            <button
              type="button"
              className="workspace-button"
              disabled={refreshing}
              onClick={() => void handleManualRefresh()}
              style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}
            >
              <RefreshCw size={12} aria-hidden="true" />
              <span>
                {refreshing
                  ? "Checking…"
                  : isTelegram
                    ? "I've tapped Start - Refresh"
                    : "I've sent the code - Refresh"}
              </span>
            </button>
          )}
        </div>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            padding: "10px 12px",
            borderRadius: "8px",
            background: "var(--soft, var(--secondary))",
            border: "1px solid var(--border)",
          }}
        >
          <div style={{ minWidth: 0, flex: "1 1 200px" }}>
            <small
              style={{
                display: "block",
                fontSize: "11px",
                color: "var(--muted-foreground)",
                marginBottom: "3px",
              }}
            >
              Or send this command directly to the company {isTelegram ? "bot" : "number"}:
            </small>
            <code
              style={{
                fontSize: "13px",
                fontWeight: 600,
                letterSpacing: "0.02em",
                userSelect: "all",
              }}
            >
              {activePair.fallbackCommand}
            </code>
          </div>
          <button
            type="button"
            className="workspace-button"
            onClick={() => void handleCopyCommand(activePair.fallbackCommand)}
            style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}
          >
            {copiedCommand ? (
              <>
                <Check size={12} aria-hidden="true" />
                <span>Copied!</span>
              </>
            ) : (
              <>
                <Copy size={12} aria-hidden="true" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>

        {copyFallbackHint && (
          <p
            role="status"
            style={{
              margin: "8px 0 0",
              fontSize: "12px",
              color: "var(--muted-foreground)",
            }}
          >
            Select the command above and copy it with Ctrl+C / Cmd+C.
          </p>
        )}
      </div>
    );
  };

  const renderBindingsList = (bindings: ChannelBinding[]) => {
    if (!bindings.length) return null;
    return (
      <div
        style={{
          marginTop: "12px",
          display: "grid",
          gap: "8px",
        }}
      >
        {bindings.map((binding) => {
          const key = `${binding.channel}:${binding.externalId}`;
          const boundDate = formatBoundDate(binding.boundAt);
          const isDisconnecting = disconnectingKey === key;
          return (
            <div
              key={key}
              className="admin-health-row"
              style={{
                padding: "10px 12px",
                borderRadius: "10px",
                background: "var(--surface)",
                border: "1px solid var(--border)",
                gap: "12px",
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    flexWrap: "wrap",
                  }}
                >
                  <strong style={{ fontSize: "13px" }}>
                    {binding.displayName || binding.externalId}
                  </strong>
                  <span className="admin-console-pill is-active">
                    <i aria-hidden="true" />
                    Connected
                  </span>
                </div>
                <small style={{ color: "var(--muted-foreground)", fontSize: "12px" }}>
                  ID: {binding.externalId}
                  {boundDate ? ` · Connected ${boundDate}` : ""}
                </small>
              </div>
              <button
                type="button"
                className="workspace-button"
                disabled={Boolean(disconnectingKey)}
                onClick={() => void disconnectBinding(binding)}
                style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}
              >
                <Unlink size={12} aria-hidden="true" />
                <span>{isDisconnecting ? "Disconnecting…" : "Disconnect"}</span>
              </button>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <section className="admin-panel" aria-labelledby="channels-heading">
      <div style={{ marginBottom: "18px" }}>
        <h2 id="channels-heading">Your Channels</h2>
        <p style={{ marginTop: "4px" }}>
          One company entry point per channel. Pair once and every message routes
          privately into your own workspace.
        </p>
      </div>

      {error && (
        <p
          role="alert"
          style={{
            marginBottom: "14px",
            padding: "10px 12px",
            borderRadius: "8px",
            border: "1px solid var(--border)",
            background: "var(--soft, var(--secondary))",
          }}
        >
          {error}
        </p>
      )}

      {statusMessage && (
        <p
          role="status"
          aria-live="polite"
          style={{
            marginBottom: "14px",
            padding: "10px 12px",
            borderRadius: "8px",
            border: "1px solid var(--border)",
            background: "var(--soft, var(--secondary))",
            color: "var(--foreground)",
          }}
        >
          {statusMessage}
        </p>
      )}

      {state?.message && !state.actorId && (
        <p
          role="status"
          style={{
            marginBottom: "14px",
            padding: "10px 12px",
            borderRadius: "8px",
            border: "1px solid var(--border)",
            background: "var(--surface)",
            color: "var(--muted-foreground)",
            fontSize: "12px",
            lineHeight: 1.55,
          }}
        >
          {state.message}
        </p>
      )}

      {loading && !state ? (
        <p role="status">Loading channels…</p>
      ) : (
        <div style={{ display: "grid", gap: "14px" }}>
          {/* Web Workspace Card */}
          <article
            style={{
              padding: "16px",
              borderRadius: "12px",
              border: "1px solid var(--border)",
              background: "var(--soft, var(--secondary))",
            }}
          >
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
              }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", gap: "12px" }}>
                <span
                  aria-hidden="true"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    width: "34px",
                    height: "34px",
                    borderRadius: "9px",
                    background: "var(--surface)",
                    border: "1px solid var(--border)",
                    color: "var(--primary)",
                    flexShrink: 0,
                  }}
                >
                  <Globe size={16} />
                </span>
                <div>
                  <strong style={{ fontSize: "14px", display: "block" }}>
                    Web Workspace
                  </strong>
                  <small style={{ color: "var(--muted-foreground)", fontSize: "12px" }}>
                    This browser session · Strictly isolated to your account
                    {state?.web?.origin ? ` · ${state.web.origin}` : ""}
                  </small>
                </div>
              </div>
              <span className="admin-console-pill is-active">
                <i aria-hidden="true" />
                Connected
              </span>
            </div>
          </article>

          {/* Telegram Card */}
          <article
            style={{
              padding: "16px",
              borderRadius: "12px",
              border: "1px solid var(--border)",
              background: "var(--soft, var(--secondary))",
            }}
          >
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
              }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", gap: "12px" }}>
                <span
                  aria-hidden="true"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    width: "34px",
                    height: "34px",
                    borderRadius: "9px",
                    background: "var(--surface)",
                    border: "1px solid var(--border)",
                    color: "var(--primary)",
                    flexShrink: 0,
                  }}
                >
                  <Send size={16} />
                </span>
                <div>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      flexWrap: "wrap",
                    }}
                  >
                    <strong style={{ fontSize: "14px" }}>Telegram</strong>
                    {telegramBindings.length > 0 ? (
                      <span className="admin-console-pill is-active">
                        <i aria-hidden="true" />
                        Connected
                      </span>
                    ) : (
                      <span className="admin-console-pill is-sleeping">
                        <i aria-hidden="true" />
                        {tgConfig?.configured ? "Ready to pair" : "Not configured"}
                      </span>
                    )}
                  </div>
                  <small style={{ color: "var(--muted-foreground)", fontSize: "12px" }}>
                    {tgConfig?.configured && tgConfig.botUsername
                      ? `Company bot @${tgConfig.botUsername} · Messages route privately to your workspace.`
                      : "Message your personal agent directly from Telegram on phone or desktop."}
                  </small>
                </div>
              </div>

              {tgConfig?.configured && (
                <button
                  type="button"
                  className="workspace-button"
                  disabled={pairingBusy !== null}
                  onClick={() => void startPairing("telegram")}
                >
                  {pairingBusy === "telegram" ? "Creating code…" : "Connect Telegram"}
                </button>
              )}
            </div>

            {renderBindingsList(telegramBindings)}

            {!tgConfig?.configured && (
              <p
                style={{
                  margin: "12px 0 0",
                  padding: "10px 12px",
                  borderRadius: "8px",
                  background: "var(--surface)",
                  border: "1px solid var(--border)",
                  color: "var(--muted-foreground)",
                  fontSize: "12px",
                  lineHeight: 1.55,
                }}
              >
                Your company admin hasn't connected a Telegram bot yet. Once they add
                one, click Connect Telegram here to pair in one tap.
              </p>
            )}

            {renderPairingBox("telegram")}
          </article>

          {/* WhatsApp Card */}
          <article
            style={{
              padding: "16px",
              borderRadius: "12px",
              border: "1px solid var(--border)",
              background: "var(--soft, var(--secondary))",
            }}
          >
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
              }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", gap: "12px" }}>
                <span
                  aria-hidden="true"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    width: "34px",
                    height: "34px",
                    borderRadius: "9px",
                    background: "var(--surface)",
                    border: "1px solid var(--border)",
                    color: "var(--primary)",
                    flexShrink: 0,
                  }}
                >
                  <MessageCircle size={16} />
                </span>
                <div>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      flexWrap: "wrap",
                    }}
                  >
                    <strong style={{ fontSize: "14px" }}>WhatsApp</strong>
                    {whatsappBindings.length > 0 ? (
                      <span className="admin-console-pill is-active">
                        <i aria-hidden="true" />
                        Connected
                      </span>
                    ) : (
                      <span className="admin-console-pill is-sleeping">
                        <i aria-hidden="true" />
                        {waConfig?.configured ? "Ready to pair" : "Gateway ready"}
                      </span>
                    )}
                  </div>
                  <small style={{ color: "var(--muted-foreground)", fontSize: "12px" }}>
                    {waConfig?.configured && waConfig.number
                      ? `Company WhatsApp ${waConfig.number} · Pair once for private routing.`
                      : "Message your personal agent over your company's WhatsApp Business line."}
                  </small>
                </div>
              </div>

              {waConfig?.configured && (
                <button
                  type="button"
                  className="workspace-button"
                  disabled={pairingBusy !== null}
                  onClick={() => void startPairing("whatsapp")}
                >
                  {pairingBusy === "whatsapp" ? "Creating code…" : "Connect WhatsApp"}
                </button>
              )}
            </div>

            {renderBindingsList(whatsappBindings)}

            {!waConfig?.configured && (
              <p
                style={{
                  margin: "12px 0 0",
                  padding: "10px 12px",
                  borderRadius: "8px",
                  background: "var(--surface)",
                  border: "1px solid var(--border)",
                  color: "var(--muted-foreground)",
                  fontSize: "12px",
                  lineHeight: 1.55,
                }}
              >
                Ready on the shared gateway: once your admin connects a company
                WhatsApp Business number, pair here in one tap.
              </p>
            )}

            {renderPairingBox("whatsapp")}
          </article>
        </div>
      )}

      <div
        role="note"
        style={{
          marginTop: "18px",
          padding: "12px 14px",
          borderRadius: "10px",
          border: "1px solid var(--border)",
          background: "var(--surface)",
          display: "flex",
          alignItems: "center",
          gap: "10px",
          fontSize: "12px",
          color: "var(--muted-foreground)",
          lineHeight: 1.5,
        }}
      >
        <Lock size={14} aria-hidden="true" style={{ color: "var(--green)", flexShrink: 0 }} />
        <span>
          Offboarding immediately disconnects all channels. Admins never see your
          private chats, uploads, or browser sessions.
        </span>
      </div>
    </section>
  );
}
