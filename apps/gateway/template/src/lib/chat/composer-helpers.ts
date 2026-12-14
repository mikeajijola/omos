export const COMPOSER_TEXTAREA_MAX_HEIGHT_PX = 160;
export const COMPOSER_TEXTAREA_DEFAULT_MIN_HEIGHT_PX = 65;

export interface AutoResizeTextareaLike {
  value: string;
  scrollHeight: number;
  style: {
    height: string;
    overflowY: string;
  };
}

export interface ResizeComposerTextareaResult {
  heightPx: number;
  overflowY: "auto" | "hidden";
  reset: boolean;
}

/**
 * Auto-grow the chat composer textarea smoothly up to maxHeight (160px),
 * resetting back to CSS min-height when cleared and enabling internal vertical
 * scroll only once content exceeds maxHeight.
 */
export function resizeComposerTextarea(
  el: AutoResizeTextareaLike | null | undefined,
  {
    minHeight = COMPOSER_TEXTAREA_DEFAULT_MIN_HEIGHT_PX,
    maxHeight = COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
  }: { minHeight?: number; maxHeight?: number } = {},
): ResizeComposerTextareaResult | null {
  if (!el) return null;
  const safeMin =
    Number.isFinite(minHeight) && minHeight > 0
      ? minHeight
      : COMPOSER_TEXTAREA_DEFAULT_MIN_HEIGHT_PX;
  const safeMax =
    Number.isFinite(maxHeight) && maxHeight >= safeMin
      ? maxHeight
      : Math.max(COMPOSER_TEXTAREA_MAX_HEIGHT_PX, safeMin);

  if (!el.value) {
    el.style.height = "";
    el.style.overflowY = "hidden";
    return { heightPx: safeMin, overflowY: "hidden", reset: true };
  }

  el.style.height = "auto";
  const measured = Number.isFinite(el.scrollHeight) ? el.scrollHeight : safeMin;
  const clamped = Math.min(Math.max(measured, safeMin), safeMax);
  const overflowY: "auto" | "hidden" = measured > safeMax ? "auto" : "hidden";
  el.style.height = `${clamped}px`;
  el.style.overflowY = overflowY;
  return { heightPx: clamped, overflowY, reset: false };
}

export interface OptimisticTurnHandle {
  epoch: number;
  controller: AbortController;
  turnId: string | null;
}

export interface OptimisticAbortOutcome {
  nextEpoch: number;
  abortedTurnId: string | null;
  wasAborted: boolean;
}

/**
 * Tracks active chat stream generation and aborted turn IDs so clicking Stop
 * can abort the client SSE fetch and re-enable the composer synchronously while
 * dropping any late stray events from the cancelled turn.
 */
export function createOptimisticTurnGuard(maxAbortedIds = 32) {
  let epoch = 0;
  let activeTurnId: string | null = null;
  let controller: AbortController | null = null;
  const abortedTurnIds = new Set<string>();

  function rememberAborted(turnId: string | null) {
    if (!turnId) return;
    abortedTurnIds.add(turnId);
    while (abortedTurnIds.size > maxAbortedIds) {
      const oldest = abortedTurnIds.values().next().value;
      if (oldest === undefined) break;
      abortedTurnIds.delete(oldest);
    }
  }

  return {
    beginTurn(turnId: string | null = null): OptimisticTurnHandle {
      epoch += 1;
      activeTurnId = turnId && turnId.trim() ? turnId.trim() : null;
      const nextController = new AbortController();
      controller = nextController;
      return {
        epoch,
        controller: nextController,
        turnId: activeTurnId,
      };
    },
    bindTurnId(turnEpoch: number, turnId: string | null | undefined) {
      if (turnEpoch !== epoch) return;
      if (typeof turnId === "string" && turnId.trim()) {
        activeTurnId = turnId.trim();
      }
    },
    isCurrent(turnEpoch: number, eventTurnId?: string | null): boolean {
      if (turnEpoch !== epoch) return false;
      if (eventTurnId && abortedTurnIds.has(String(eventTurnId))) return false;
      return true;
    },
    abortOptimistically(): OptimisticAbortOutcome {
      const abortedTurnId = activeTurnId;
      const prevController = controller;
      epoch += 1;
      rememberAborted(abortedTurnId);
      activeTurnId = null;
      controller = null;
      try {
        prevController?.abort();
      } catch {}
      return {
        nextEpoch: epoch,
        abortedTurnId,
        wasAborted: Boolean(prevController?.signal.aborted),
      };
    },
    finishTurn(turnEpoch: number, turnController?: AbortController | null) {
      if (turnController && controller === turnController) {
        controller = null;
      }
      if (turnEpoch === epoch) {
        activeTurnId = null;
      }
    },
    reset() {
      const prevController = controller;
      epoch += 1;
      activeTurnId = null;
      controller = null;
      try {
        prevController?.abort();
      } catch {}
    },
    getEpoch(): number {
      return epoch;
    },
    getActiveTurnId(): string | null {
      return activeTurnId;
    },
    isAbortedTurn(turnId: string | null | undefined): boolean {
      return Boolean(turnId && abortedTurnIds.has(String(turnId)));
    },
  };
}

export type OptimisticTurnGuard = ReturnType<typeof createOptimisticTurnGuard>;

/**
 * Synchronously detaches the active turn epoch and invokes flushUnlock in the
 * same call stack so the composer textarea and Send button unlock immediately
 * (<50ms), then runs background stream/server teardown on a microtask.
 */
export function executeOptimisticStop({
  turnGuard,
  abort,
  flushUnlock,
  onBackgroundCancel,
  scheduleBackground = (fn: () => void) => queueMicrotask(fn),
}: {
  turnGuard?: OptimisticTurnGuard;
  abort?: () => OptimisticAbortOutcome;
  flushUnlock: (outcome: OptimisticAbortOutcome) => void;
  onBackgroundCancel?: (outcome: OptimisticAbortOutcome) => void;
  scheduleBackground?: (fn: () => void) => void;
}): OptimisticAbortOutcome {
  const outcome =
    typeof abort === "function"
      ? abort()
      : turnGuard
        ? turnGuard.abortOptimistically()
        : { nextEpoch: 0, abortedTurnId: null, wasAborted: false };
  flushUnlock(outcome);
  if (typeof onBackgroundCancel === "function") {
    scheduleBackground(() => {
      onBackgroundCancel(outcome);
    });
  }
  return outcome;
}

export const STREAMING_COMPOSER_HINT =
  "Response streaming. Click Stop to interrupt or wait a moment to send.";

export interface ComposerSubmitDecision {
  action: "send" | "defer_streaming" | "noop";
  hint: string | null;
  preserveDraft: boolean;
}

/**
 * Decide how the chat composer should handle Enter or form submit.
 * While a response is actively streaming, preserve the user's draft intact
 * and show a non-intrusive inline cue instead of firing a colliding request.
 */
export function resolveComposerSubmitAction({
  busy,
  draftText,
  hasAttachments = false,
}: {
  busy: boolean;
  draftText: string;
  hasAttachments?: boolean;
}): ComposerSubmitDecision {
  if (busy) {
    return {
      action: "defer_streaming",
      hint: STREAMING_COMPOSER_HINT,
      preserveDraft: true,
    };
  }
  if (!String(draftText || "").trim() && !hasAttachments) {
    return {
      action: "noop",
      hint: null,
      preserveDraft: true,
    };
  }
  return {
    action: "send",
    hint: null,
    preserveDraft: false,
  };
}
