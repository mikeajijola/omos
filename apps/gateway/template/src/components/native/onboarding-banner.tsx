"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileUp,
  Globe,
  Lock,
  MessageCircle,
  Sparkles,
  X,
} from "lucide-react";
import {
  Link,
  bootstrap,
  hostFetch,
  navigate,
  usePathname,
} from "../../bridge/client";
import { companyFetch } from "@/lib/ui/company-fetch";
import { useSessionIdentity } from "../layout/app-shell";
import type { SessionIdentity } from "@/lib/contracts";

type StepKey = "browser" | "documents" | "calendar" | "channels";

type CompletionMap = Record<StepKey, boolean>;

const INITIAL_COMPLETION: CompletionMap = {
  browser: false,
  documents: false,
  calendar: false,
  channels: false,
};

export const ONBOARDING_PROBE_COOLDOWN_MS = 30_000;

export type ProbeTriggerOptions = {
  force?: boolean;
  now?: number;
};

export function createOnboardingProbeThrottle(
  cooldownMs: number = ONBOARDING_PROBE_COOLDOWN_MS,
) {
  let lastProbeAt = 0;
  let inFlight = false;

  return {
    shouldRun({
      force = false,
      now = Date.now(),
    }: ProbeTriggerOptions = {}): boolean {
      if (inFlight && !force) return false;
      if (force || lastProbeAt === 0) return true;
      return now - lastProbeAt >= cooldownMs;
    },
    markStarted(now: number = Date.now()): void {
      inFlight = true;
      lastProbeAt = now;
    },
    markFinished(): void {
      inFlight = false;
    },
    reset(): void {
      lastProbeAt = 0;
      inFlight = false;
    },
    getLastProbeAt(): number {
      return lastProbeAt;
    },
  };
}

function normalizeUserId(userId?: string | null): string {
  return (userId || "local-owner").trim() || "local-owner";
}

function storageKeyFor(userId?: string | null): string {
  return `omos.onboardingDismissed.${normalizeUserId(userId)}`;
}

function stepsStorageKeyFor(userId?: string | null): string {
  return `omos.onboardingSteps.${normalizeUserId(userId)}`;
}

function readDismissedFromStorage(userId?: string | null): boolean {
  try {
    return localStorage.getItem(storageKeyFor(userId)) === "1";
  } catch {
    return false;
  }
}

function writeDismissedToStorage(userId?: string | null): void {
  try {
    localStorage.setItem(storageKeyFor(userId), "1");
  } catch {
    // Sandboxed iframe shimmed storage may ignore unknown keys; in-memory state still hides it.
  }
}

function readStepsFromStorage(userId?: string | null): CompletionMap {
  try {
    const raw = localStorage.getItem(stepsStorageKeyFor(userId));
    if (!raw) return { ...INITIAL_COMPLETION };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { ...INITIAL_COMPLETION };
    return {
      browser: parsed.browser === true,
      documents: parsed.documents === true,
      calendar: parsed.calendar === true,
      channels: parsed.channels === true,
    };
  } catch {
    return { ...INITIAL_COMPLETION };
  }
}

function writeStepsToStorage(
  userId: string | null | undefined,
  steps: CompletionMap,
): void {
  try {
    localStorage.setItem(stepsStorageKeyFor(userId), JSON.stringify(steps));
  } catch {
    // Sandboxed iframe shimmed storage may ignore unknown keys; in-memory state still tracks progress.
  }
}

function stepForRoute(cleanPath: string): StepKey | null {
  if (cleanPath === "/browser" || cleanPath.startsWith("/browser/")) {
    return "browser";
  }
  if (cleanPath === "/documents" || cleanPath.startsWith("/documents/")) {
    return "documents";
  }
  if (cleanPath === "/calendar" || cleanPath.startsWith("/calendar/")) {
    return "calendar";
  }
  if (
    cleanPath === "/settings/channels" ||
    cleanPath.startsWith("/settings/channels/")
  ) {
    return "channels";
  }
  return null;
}

function detectExplicitOnboarding(pathname: string): boolean {
  try {
    const search =
      typeof window !== "undefined" ? window.location?.search : "";
    if (search) {
      const params = new URLSearchParams(search);
      if (params.get("onboarding") === "1") return true;
    }
  } catch {
    // Ignore inaccessible location in opaque frames.
  }

  const qIndex = pathname.indexOf("?");
  if (qIndex >= 0) {
    try {
      const params = new URLSearchParams(pathname.slice(qIndex + 1));
      if (params.get("onboarding") === "1") return true;
    } catch {
      // Ignore malformed query string.
    }
  }

  const initial = (globalThis as any).__OMOS_INITIAL__;
  if (
    (bootstrap as any)?.onboarding === true ||
    initial?.onboarding === true ||
    initial?.state?.onboarding === true
  ) {
    return true;
  }

  return false;
}

function stripOnboardingQueryParam(pathname: string): void {
  try {
    if (typeof window !== "undefined" && window.location?.search) {
      const url = new URL(window.location.href);
      if (url.searchParams.get("onboarding") === "1") {
        url.searchParams.delete("onboarding");
        const nextUrl = `${url.pathname}${url.search}${url.hash}`;
        window.history.replaceState(window.history.state, "", nextUrl);
      }
    }
  } catch {
    // Opaque srcdoc frames disallow history.replaceState; safe to ignore.
  }

  const qIndex = pathname.indexOf("?");
  if (qIndex >= 0) {
    try {
      const base = pathname.slice(0, qIndex) || "/";
      const params = new URLSearchParams(pathname.slice(qIndex + 1));
      if (params.has("onboarding")) {
        params.delete("onboarding");
        const qs = params.toString();
        navigate(qs ? `${base}?${qs}` : base);
      }
    } catch {
      // Ignore malformed route query.
    }
  }
}

function normalizeRoutePath(pathname: string): string {
  const clean = (pathname || "/").split("?")[0] || "/";
  return clean.length > 1 ? clean.replace(/\/+$/, "") : clean;
}

const QUICK_START_STEPS: ReadonlyArray<{
  key: StepKey;
  href: string;
  title: string;
  description: string;
  cta: string;
  doneCta: string;
  Icon: typeof Globe;
}> = [
  {
    key: "browser",
    href: "/browser",
    title: "Private Browser",
    description:
      "Sign into Gmail or work portals once with cookies isolated to you.",
    cta: "Open Browser",
    doneCta: "Open Browser",
    Icon: Globe,
  },
  {
    key: "documents",
    href: "/documents",
    title: "Upload starter files",
    description:
      "Drop templates or briefs into My Uploads for reuse across chats.",
    cta: "My Uploads",
    doneCta: "Manage files",
    Icon: FileUp,
  },
  {
    key: "calendar",
    href: "/calendar",
    title: "Quiet Hours & Check-Ins",
    description: "Set when your agent checks in and when to stay quiet.",
    cta: "Set Schedule",
    doneCta: "Edit Schedule",
    Icon: CalendarClock,
  },
  {
    key: "channels",
    href: "/settings/channels",
    title: "Telegram & WhatsApp",
    description: "Pair messaging apps privately to your personal workspace.",
    cta: "Connect Channels",
    doneCta: "Manage Channels",
    Icon: MessageCircle,
  },
];

const LAYOUT_GUARD_CSS = `
.app-main:has(> [data-onboarding-banner="true"]) {
  display: flex;
  flex-direction: column;
}
.app-main:has(> [data-onboarding-banner="true"]) > [data-onboarding-banner="true"] {
  flex-shrink: 0;
}
.app-main:has(> [data-onboarding-banner="true"]) > :not(.global-chat-surface):not(.workspace-browser-page) {
  flex-shrink: 0;
}
.app-main:has(> [data-onboarding-banner="true"]) > .global-chat-surface.is-full-page,
.app-main:has(> [data-onboarding-banner="true"]) > .workspace-browser-page {
  flex: 1 1 0;
  min-height: 0;
  height: auto;
}
.app-main:has(> [data-onboarding-banner="true"]) > .global-chat-surface.is-full-page .chat-layout,
.app-main:has(> [data-onboarding-banner="true"]) > .global-chat-surface.is-full-page .conversation-pane {
  height: 100%;
}
.onboarding-collapsed-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
@media (max-width: 700px) {
  [data-onboarding-banner="true"] button {
    min-height: 36px;
    padding-top: 7px;
    padding-bottom: 7px;
  }
}
`;

export function OnboardingBanner() {
  const contextSession = useSessionIdentity();
  const pathname = usePathname();
  const cleanPath = normalizeRoutePath(pathname);
  const isChatHome = cleanPath === "/" || cleanPath === "/chat";

  const [fetchedSession, setFetchedSession] = useState<SessionIdentity | null>(
    null,
  );
  const [explicitForced, setExplicitForced] = useState<boolean>(() =>
    detectExplicitOnboarding(pathname),
  );
  const [dismissed, setDismissed] = useState<boolean>(false);
  const [hasActiveChat, setHasActiveChat] = useState<boolean>(() =>
    cleanPath.startsWith("/chat/"),
  );
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const [probedCompleted, setProbedCompleted] =
    useState<CompletionMap>(INITIAL_COMPLETION);
  const initialUserId =
    contextSession?.userId || (bootstrap as any)?.session?.userId || "";
  const [userCompleted, setUserCompleted] = useState<CompletionMap>(() =>
    readStepsFromStorage(initialUserId),
  );
  const prevUserIdRef = useRef<string>(initialUserId);

  const session =
    contextSession ?? fetchedSession ?? ((bootstrap as any)?.session ?? null);
  const userId = session?.userId || "";

  useEffect(() => {
    if (!userId) return;
    const stored = readStepsFromStorage(userId);
    const prevUserId = prevUserIdRef.current;
    prevUserIdRef.current = userId;
    setUserCompleted((prev) => {
      const next: CompletionMap =
        prevUserId && prevUserId !== userId
          ? stored
          : {
              browser: prev.browser || stored.browser,
              documents: prev.documents || stored.documents,
              calendar: prev.calendar || stored.calendar,
              channels: prev.channels || stored.channels,
            };
      if (
        !prevUserId &&
        (next.browser !== stored.browser ||
          next.documents !== stored.documents ||
          next.calendar !== stored.calendar ||
          next.channels !== stored.channels)
      ) {
        writeStepsToStorage(userId, next);
      }
      if (
        next.browser === prev.browser &&
        next.documents === prev.documents &&
        next.calendar === prev.calendar &&
        next.channels === prev.channels
      ) {
        return prev;
      }
      return next;
    });
  }, [userId]);

  const markStepDone = useCallback(
    (step: StepKey) => {
      const targetUserId = userId || (bootstrap as any)?.session?.userId || "";
      const stored = readStepsFromStorage(targetUserId);
      if (!stored[step]) {
        writeStepsToStorage(targetUserId, { ...stored, [step]: true });
      }
      setUserCompleted((prev) => {
        if (prev[step]) return prev;
        const next: CompletionMap = { ...prev, [step]: true };
        writeStepsToStorage(targetUserId, next);
        return next;
      });
    },
    [userId],
  );

  // Mark step done immediately when navigating directly to its route
  useEffect(() => {
    const routeStep = stepForRoute(cleanPath);
    if (routeStep) {
      markStepDone(routeStep);
    }
  }, [cleanPath, markStepDone]);

  useEffect(() => {
    if (contextSession) return;
    let active = true;
    companyFetch("/api/session")
      .then((res) => (res.ok ? res.json() : null))
      .then((value) => {
        if (active && value) setFetchedSession(value);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [contextSession]);

  useEffect(() => {
    const isExplicit = detectExplicitOnboarding(pathname);
    if (isExplicit) {
      setExplicitForced(true);
      setDismissed(false);
      stripOnboardingQueryParam(pathname);
    }
  }, [pathname]);

  // Auto-collapse when navigating away from /chat home or into an active thread
  useEffect(() => {
    setUserExpanded(null);
    if (cleanPath.startsWith("/chat/")) {
      setHasActiveChat(true);
    } else if (cleanPath === "/" || cleanPath === "/chat") {
      setHasActiveChat(false);
    }
  }, [cleanPath]);

  // Auto-collapse as soon as the user sends a message on /chat; reopen on fresh chat
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onConversationUpdated = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          conversationId?: string;
          active?: boolean;
          title?: string;
        }>
      )?.detail;
      if (detail?.active || detail?.conversationId || detail?.title) {
        setHasActiveChat(true);
        setUserExpanded(null);
      }
    };
    const onNewConversation = () => {
      setHasActiveChat(false);
    };
    window.addEventListener(
      "omniseed:conversations-updated",
      onConversationUpdated,
    );
    window.addEventListener(
      "omniseed:new-global-conversation",
      onNewConversation,
    );
    return () => {
      window.removeEventListener(
        "omniseed:conversations-updated",
        onConversationUpdated,
      );
      window.removeEventListener(
        "omniseed:new-global-conversation",
        onNewConversation,
      );
    };
  }, []);

  const isInvitedEmployee = Boolean(
    userId &&
      userId !== "local-owner" &&
      String(session?.role || "").toLowerCase() !== "owner",
  );
  const storedDismissed = userId ? readDismissedFromStorage(userId) : false;

  const shouldShow =
    !dismissed && (explicitForced || (isInvitedEmployee && !storedDismissed));

  const completed: CompletionMap = {
    browser: probedCompleted.browser || userCompleted.browser,
    documents: probedCompleted.documents || userCompleted.documents,
    calendar: probedCompleted.calendar || userCompleted.calendar,
    channels: probedCompleted.channels || userCompleted.channels,
  };

  const probeThrottleRef = useRef(
    createOnboardingProbeThrottle(ONBOARDING_PROBE_COOLDOWN_MS),
  );
  const allDoneRef = useRef<boolean>(false);
  allDoneRef.current =
    completed.browser &&
    completed.documents &&
    completed.calendar &&
    completed.channels;

  // Reset probe throttle only when switching between two distinct signed-in users.
  const probeUserIdRef = useRef<string>(initialUserId);
  useEffect(() => {
    if (userId && probeUserIdRef.current && probeUserIdRef.current !== userId) {
      probeThrottleRef.current.reset();
    }
    if (userId) {
      probeUserIdRef.current = userId;
    }
  }, [userId]);

  // Background probe for live step completion across all 4 setup surfaces,
  // throttled by a 30s cooldown so route transitions and host events do not
  // spam /api/bridge.
  const probeSteps = useCallback(
    async ({
      signal,
      force = false,
    }: {
      signal?: AbortSignal;
      force?: boolean;
    } = {}): Promise<boolean> => {
      if (!force && allDoneRef.current) return false;
      if (!probeThrottleRef.current.shouldRun({ force })) return false;
      probeThrottleRef.current.markStarted();

      const fetchJson = async (
        fetcher: typeof companyFetch,
        url: string,
      ): Promise<{ ok: boolean; data: any }> => {
        try {
          const res = await fetcher(url, { cache: "no-store", signal });
          const data = await res.json().catch(() => null);
          return { ok: res.ok, data };
        } catch {
          return { ok: false, data: null };
        }
      };

      try {
        const [docsRes, checkinsRes, channelsRes, browserRes] =
          await Promise.allSettled([
            fetchJson(companyFetch, "/api/documents/uploads"),
            fetchJson(companyFetch, "/api/checkins"),
            fetchJson(hostFetch, "/api/channels"),
            fetchJson(hostFetch, "/api/native/browser"),
          ]);

        if (signal?.aborted) return false;

        setProbedCompleted((prev) => {
          const next: CompletionMap = { ...prev };

          if (docsRes.status === "fulfilled" && docsRes.value.ok) {
            const d = docsRes.value.data;
            const totalFiles = Number(d?.summary?.totalFiles);
            next.documents =
              (Number.isFinite(totalFiles) && totalFiles >= 1) ||
              (Array.isArray(d?.files) && d.files.length >= 1);
          }

          if (checkinsRes.status === "fulfilled" && checkinsRes.value.ok) {
            const d = checkinsRes.value.data;
            const prefs = d?.preferences;
            const hasSavedQuietHours = Boolean(
              prefs?.updatedAt ||
                (prefs?.personalQuietHours &&
                  (prefs.personalQuietHours.start !== "22:00" ||
                    prefs.personalQuietHours.end !== "07:30" ||
                    prefs.personalQuietHours.enabled === false)),
            );
            next.calendar =
              (Array.isArray(d?.checkins) && d.checkins.length >= 1) ||
              (Array.isArray(d?.occurrences) && d.occurrences.length >= 1) ||
              hasSavedQuietHours;
          }

          if (channelsRes.status === "fulfilled" && channelsRes.value.ok) {
            const d = channelsRes.value.data;
            next.channels =
              (Array.isArray(d?.bindings) && d.bindings.length >= 1) ||
              Boolean(
                d?.pendingPairCode ||
                  d?.pairingCode ||
                  (Array.isArray(d?.pendingPairings) &&
                    d.pendingPairings.length >= 1) ||
                  (Array.isArray(d?.pairCodes) && d.pairCodes.length >= 1),
              );
          }

          if (browserRes.status === "fulfilled" && browserRes.value.ok) {
            const d = browserRes.value.data;
            next.browser = d?.available === true || d?.connected === true;
          }

          if (
            next.browser === prev.browser &&
            next.documents === prev.documents &&
            next.calendar === prev.calendar &&
            next.channels === prev.channels
          ) {
            return prev;
          }
          return next;
        });
        return true;
      } finally {
        probeThrottleRef.current.markFinished();
      }
    },
    [],
  );

  useEffect(() => {
    if (!shouldShow) return;
    const controller = new AbortController();
    void probeSteps({ signal: controller.signal });

    const onFocus = () => {
      void probeSteps();
    };
    const onCompanyChanged = () => {
      void probeSteps({ force: true });
    };
    const onHostEvent = (event: Event) => {
      // Consume live browser.status events in-memory without re-probing all 4 APIs.
      const detail = (
        event as CustomEvent<{
          type?: string;
          name?: string;
          available?: boolean;
          connected?: boolean;
          payload?: { available?: boolean; connected?: boolean };
        }>
      )?.detail;
      const eventType = detail?.type || detail?.name || "";
      if (eventType === "browser.status") {
        const ready =
          detail?.available === true ||
          detail?.connected === true ||
          detail?.payload?.available === true ||
          detail?.payload?.connected === true;
        if (ready) {
          setProbedCompleted((prev) =>
            prev.browser ? prev : { ...prev, browser: true },
          );
        }
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
      window.addEventListener("omos:host-event", onHostEvent);
      window.addEventListener("omniseed:company-changed", onCompanyChanged);
    }
    return () => {
      controller.abort();
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("omos:host-event", onHostEvent);
        window.removeEventListener("omniseed:company-changed", onCompanyChanged);
      }
    };
  }, [shouldShow, userId, probeSteps]);

  if (!shouldShow) return null;

  const completedCount = QUICK_START_STEPS.filter(
    (step) => completed[step.key],
  ).length;
  const totalSteps = QUICK_START_STEPS.length;
  const allDone = completedCount === totalSteps;
  const displayName = session?.name?.trim() || "there";

  // Default expanded ONLY on fresh /chat home with no active conversation and steps remaining.
  // Always auto-collapsed on /browser, /documents, /calendar, /settings/*, /work, /contracts, /context, or active chat.
  const defaultExpanded = isChatHome && !hasActiveChat && !allDone;
  const isExpanded = userExpanded !== null ? userExpanded : defaultExpanded;

  function handleDismiss() {
    setDismissed(true);
    setExplicitForced(false);
    writeDismissedToStorage(userId || (bootstrap as any)?.session?.userId);
    stripOnboardingQueryParam(pathname);
  }

  return (
    <section
      aria-label="Workspace onboarding checklist"
      data-onboarding-banner="true"
      data-onboarding-state={isExpanded ? "expanded" : "collapsed"}
      className="w-full"
    >
      <style>{LAYOUT_GUARD_CSS}</style>

      {!isExpanded ? (
        <div
          data-onboarding-collapsed-bar="true"
          className="onboarding-collapsed-bar flex flex-wrap items-center justify-between gap-2 border-b px-3 sm:gap-3 sm:px-6"
          style={{
            minHeight: "38px",
            paddingTop: "6px",
            paddingBottom: "6px",
            background: "var(--surface)",
            borderColor: "var(--border)",
            color: "var(--foreground)",
          }}
        >
          <div className="flex min-w-0 items-center gap-2 text-xs sm:gap-2.5">
            <span
              className="inline-flex items-center gap-1.5 font-medium whitespace-nowrap"
              style={{ color: allDone ? "var(--green)" : "var(--primary)" }}
            >
              {allDone ? (
                <CheckCircle2 size={14} className="shrink-0" />
              ) : (
                <Sparkles size={13} className="shrink-0" />
              )}
              <span className="sm:hidden" data-onboarding-label-mobile="true">
                Setup: {completedCount}/{totalSteps} complete
              </span>
              <span className="hidden sm:inline" data-onboarding-label-desktop="true">
                Setup progress: {completedCount}/{totalSteps} complete
              </span>
            </span>
            <span
              className="hidden items-center gap-1 sm:inline-flex"
              aria-hidden="true"
            >
              {QUICK_START_STEPS.map((step) => (
                <span
                  key={step.key}
                  style={{
                    width: "16px",
                    height: "4px",
                    borderRadius: "999px",
                    background: completed[step.key]
                      ? "var(--green)"
                      : "var(--border)",
                  }}
                />
              ))}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setUserExpanded(true);
                void probeSteps({ force: true });
              }}
              aria-label="Expand onboarding checklist"
              className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors"
              style={{
                background: "var(--soft)",
                borderColor: "var(--border)",
                color: "var(--foreground)",
              }}
            >
              <span>Expand</span>
              <span className="hidden sm:inline">checklist</span>
              <ChevronDown size={12} className="shrink-0" />
            </button>
            <button
              type="button"
              onClick={handleDismiss}
              aria-label="Hide onboarding checklist"
              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium whitespace-nowrap transition-colors"
              style={{
                background: "transparent",
                borderColor: "var(--border)",
                color: "var(--muted-foreground)",
              }}
            >
              Hide
              <X size={12} className="shrink-0" />
            </button>
          </div>
        </div>
      ) : (
        <div
          className="border-b px-4 py-3 sm:px-6"
          style={{
            background: "var(--surface)",
            borderColor: "var(--border)",
            color: "var(--foreground)",
          }}
        >
          <div className="mx-auto w-full max-w-[1180px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium tracking-wide uppercase"
                  style={{
                    background: "var(--accent)",
                    borderColor: "var(--border)",
                    color: "var(--accent-foreground)",
                  }}
                >
                  <Sparkles size={10} />
                  First-Run Setup
                </span>
                <h2
                  className="text-sm font-medium tracking-tight"
                  style={{ color: "var(--foreground)" }}
                >
                  Welcome to your personal workspace, {displayName}
                </h2>
                <span
                  className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium"
                  style={{
                    background: "var(--soft)",
                    borderColor: "var(--border)",
                    color: allDone ? "var(--green)" : "var(--muted-foreground)",
                  }}
                >
                  {completedCount}/{totalSteps} complete
                </span>
                <span
                  className="hidden items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium lg:inline-flex"
                  style={{
                    background: "var(--soft)",
                    borderColor: "var(--border)",
                    color: "var(--muted-foreground)",
                  }}
                >
                  <Lock size={10} style={{ color: "var(--green)" }} />
                  Private to you · Admins cannot read your chats, files, or
                  browser sessions
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setUserExpanded(false)}
                  className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors"
                  style={{
                    background: "var(--soft)",
                    borderColor: "var(--border)",
                    color: "var(--foreground)",
                  }}
                >
                  Collapse
                  <ChevronUp size={12} />
                </button>
                <button
                  type="button"
                  onClick={handleDismiss}
                  className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors"
                  style={{
                    background: "transparent",
                    borderColor: "var(--border)",
                    color: "var(--muted-foreground)",
                  }}
                >
                  Hide
                  <X size={12} />
                </button>
              </div>
            </div>

            <div
              className="mt-2.5 grid gap-2"
              style={{
                gridTemplateColumns: "repeat(auto-fit, minmax(205px, 1fr))",
              }}
            >
              {QUICK_START_STEPS.map(
                ({ key, href, title, description, cta, doneCta, Icon }) => {
                  const isDone = completed[key];
                  return (
                    <Link
                      key={href}
                      href={href}
                      onClick={() => markStepDone(key)}
                      data-onboarding-step={key}
                      data-step-done={isDone ? "true" : "false"}
                      className="group flex flex-col justify-between rounded-xl border p-3 transition-colors"
                      style={{
                        background: "var(--soft)",
                        borderColor: isDone
                          ? "color-mix(in srgb, var(--green) 42%, var(--border))"
                          : "var(--border)",
                      }}
                    >
                      <div>
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border"
                              style={{
                                background: "var(--surface)",
                                borderColor: "var(--border)",
                                color: isDone
                                  ? "var(--green)"
                                  : "var(--primary)",
                              }}
                            >
                              {isDone ? (
                                <CheckCircle2 size={13} />
                              ) : (
                                <Icon size={13} />
                              )}
                            </span>
                            <h3
                              className="truncate text-xs font-medium leading-snug"
                              style={{ color: "var(--foreground)" }}
                            >
                              {title}
                            </h3>
                          </div>
                          {isDone && (
                            <span
                              className="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                              style={{
                                background: "var(--accent)",
                                color: "var(--green)",
                              }}
                            >
                              Done
                            </span>
                          )}
                        </div>
                        <p
                          className="text-[11px] leading-snug"
                          style={{ color: "var(--muted-foreground)" }}
                        >
                          {description}
                        </p>
                      </div>
                      <div
                        className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium"
                        style={{
                          color: isDone ? "var(--green)" : "var(--primary)",
                        }}
                      >
                        <span>{isDone ? doneCta : cta}</span>
                        <ArrowRight
                          size={12}
                          className="transition-transform group-hover:translate-x-0.5"
                        />
                      </div>
                    </Link>
                  );
                },
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
