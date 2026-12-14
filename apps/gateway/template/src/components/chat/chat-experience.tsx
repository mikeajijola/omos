"use client";
import {
  BackgroundContracts,
  formatElapsedDuration,
  summarizeTaskProgress,
  type ActivityStepLike,
} from "./background-contracts";
import { useUIConfiguration } from "../layout/ui-projection-context";
import { companyFetch } from "@/lib/ui/company-fetch";
import { ProjectedElement } from "@/components/generative-ui/projected-element";

import {
  Link,
  bootstrap,
  draft,
  saveDraft,
  selectedModel,
  saveModel,
} from "../../bridge/client";
import { useBranding } from "../../lib/ui/branding";
import { ContextClassificationBadge } from "@/components/context/classification-badge";
import {
  prepareLocalRecognition,
  speakOnDevice,
  type LocalRecognition,
  type VoiceBrowser,
} from "@/lib/voice/local";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  AlertCircle,
  ArrowUp,
  ArrowUpRight,
  AudioLines,
  Check,
  ChevronDown,
  CircleHelp,
  Copy,
  FileText,
  GitBranch,
  Layers3,
  Loader2,
  MessageSquare,
  Mic,
  Paperclip,
  Download,
  ShieldCheck,
  Sparkles,
  Square,
  TrendingUp,
  Volume2,
  X,
  Zap,
} from "lucide-react";
import { streamTextBatcher } from "@/lib/chat/stream-text";
import {
  COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
  STREAMING_COMPOSER_HINT,
  createOptimisticTurnGuard,
  executeOptimisticStop,
  resizeComposerTextarea,
  resolveComposerSubmitAction,
} from "@/lib/chat/composer-helpers";
import { MessageResponse } from "@/components/ai-elements/message";
import { EveOrb, useSessionIdentity } from "@/components/layout/app-shell";
import { GenerativeUI } from "@/components/generative-ui/registry";
import { useShowToolTraces } from "@/lib/ui/tool-trace-pref";
import { providerCatalog } from "@/lib/models/catalog";
import { runtimeFailureAlertHref } from "@/lib/runtime/failure";
import type { ChatRecord, GeneratedUIComponent } from "@/lib/contracts";
type InputRequest = {
  requestId: string;
  kind: string;
  prompt: string;
  options?: { id: string; label: string }[];
  allowFreeform?: boolean;
  action?: unknown;
  browserControl?: { objectiveId: string; sessionId: string };
};
type Attachment = NonNullable<ChatRecord["attachments"]>[number];
type PendingAttachment = {
  key: string;
  name: string;
  status: "uploading" | "ready" | "error";
  attachment?: Attachment;
  error?: string;
};
const documentAccept = "image/png,image/jpeg,image/webp";
const maxDocumentBytes = 4_000_000;
function documentSize(size: number) {
  return size < 1024 * 1024
    ? `${Math.ceil(size / 1024)} KB`
    : `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
type ChatModel = {
  id: string;
  provider: string;
  model: string;
  purpose: string;
  isDefault: boolean;
};

export function deriveConversationTitle(text: string, maxChars = 72): string {
  const cleaned = String(text || "")
    .replace(/\r?\n+/g, " ")
    .replace(/^[\s#>*\-•]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars - 1);
  const lastSpace = sliced.lastIndexOf(" ");
  const boundary =
    lastSpace > maxChars * 0.5 ? sliced.slice(0, lastSpace) : sliced;
  return boundary.trimEnd() + "…";
}

function matchModelInList(
  candidate: string | null | undefined,
  models: ChatModel[],
): string | null {
  if (!candidate || !models.length) return null;
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  const exact = models.find((m) => m.id === trimmed);
  if (exact) return exact.id;
  const byModelName = models.find((m) => m.model === trimmed);
  if (byModelName) return byModelName.id;
  const lower = trimmed.toLowerCase();
  const caseMatch = models.find(
    (m) => m.id.toLowerCase() === lower || m.model.toLowerCase() === lower,
  );
  if (caseMatch) return caseMatch.id;
  const suffix = lower.includes("/") ? lower.split("/").pop()! : lower;
  const suffixMatches = models.filter((m) => {
    const idTail = m.id.toLowerCase().split("/").pop();
    const modelTail = m.model.toLowerCase().split("/").pop();
    return idTail === suffix || modelTail === suffix;
  });
  if (suffixMatches.length === 1) return suffixMatches[0].id;
  return null;
}

export function resolveModelChoice(
  candidate: string | null | undefined,
  models: ChatModel[],
  defaultModelId?: string | null,
): string | null {
  if (!models.length) return candidate?.trim() || defaultModelId?.trim() || null;
  const matchedCandidate = matchModelInList(candidate, models);
  if (matchedCandidate) return matchedCandidate;
  const matchedDefault = matchModelInList(defaultModelId, models);
  if (matchedDefault) return matchedDefault;
  const markedDefault = models.find((m) => m.isDefault);
  if (markedDefault) return markedDefault.id;
  return models[0]?.id ?? null;
}

function readPersistedModel(): string | undefined {
  try {
    const stored = window.localStorage.getItem("omos.selectedModel");
    if (stored && stored.trim()) return stored.trim();
  } catch {}
  const fromHost = selectedModel();
  return typeof fromHost === "string" && fromHost.trim()
    ? fromHost.trim()
    : undefined;
}

function writePersistedModel(model: string | null | undefined) {
  const clean = typeof model === "string" && model.trim() ? model.trim() : null;
  try {
    if (clean) window.localStorage.setItem("omos.selectedModel", clean);
    else window.localStorage.removeItem("omos.selectedModel");
  } catch {}
  saveModel(clean);
}

export function ChatExperience({
  conversationId,
  onConversationChange,
}: {
  conversationId?: string;
  onConversationChange?: (id: string) => void;
}) {
  const session = useSessionIdentity();
  const brandSnapshot = useBranding();
  const rawAssistantName =
    brandSnapshot.branding.assistantName ||
    (bootstrap as any)?.assistantName ||
    (session as any)?.assistantName ||
    (globalThis as any).__OMOS_INITIAL__?.bootstrap?.assistantName ||
    "";
  const assistantName =
    typeof rawAssistantName === "string" && rawAssistantName.trim()
      ? rawAssistantName.trim()
      : "OmniSeed";
  const [showToolTraces] = useShowToolTraces();
  const config = useUIConfiguration("chat");
  const icons = { Zap, TrendingUp, Layers3, FileText };
  const prompts = (config?.prompts ?? []).map((prompt) => ({
    ...prompt,
    icon: icons[prompt.icon],
  }));
  const [newConversationVersion, setNewConversationVersion] = useState(0);
  const pendingPrefill = useRef<string | null>(null);
  useEffect(() => {
    const reset = () => setNewConversationVersion((version) => version + 1);
    const prefill = (event: Event) => {
      const detail = (
        event as CustomEvent<{ text?: string; newConversation?: boolean }>
      ).detail;
      const text = typeof detail?.text === "string" ? detail.text : "";
      if (!text.trim()) return;
      try {
        window.sessionStorage?.removeItem("omniseed:pending-chat-prefill");
      } catch {}
      if (detail?.newConversation !== false) {
        pendingPrefill.current = text;
        setNewConversationVersion((version) => version + 1);
      } else {
        setInput(text);
      }
      requestAnimationFrame(() => {
        document
          .querySelector<HTMLTextAreaElement>("#global-chat textarea")
          ?.focus();
      });
    };
    window.addEventListener("omniseed:new-global-conversation", reset);
    window.addEventListener("omniseed:prefill-chat", prefill);
    return () => {
      window.removeEventListener("omniseed:new-global-conversation", reset);
      window.removeEventListener("omniseed:prefill-chat", prefill);
    };
  }, []);
  const [classifiedConversation, setClassifiedConversation] =
    useState(conversationId);
  const [walletClassification, setWalletClassification] = useState<{
    enabled: boolean;
    classification: "personal" | "company" | "legacy";
    referenceId?: string;
  }>();
  useEffect(() => {
    setClassifiedConversation(conversationId);
  }, [conversationId, newConversationVersion]);
  useEffect(() => {
    let active = true;
    companyFetch(
      `/api/context/classification${classifiedConversation ? `?conversationId=${encodeURIComponent(classifiedConversation)}` : ""}`,
    )
      .then((response) => (response.ok ? response.json() : null))
      .then((value) => {
        if (active && value) setWalletClassification(value);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [classifiedConversation]);
  const [pendingRequests, setPendingRequests] = useState<InputRequest[]>([]);
  const [answer, setAnswer] = useState("");
  const [messages, setMessages] = useState<ChatRecord[]>([]);
  const [loading, setLoading] = useState(Boolean(conversationId));
  const [input, setInput] = useState(draft);
  useEffect(() => saveDraft(input), [input]);
  const inputHistory = useRef<{
    entries: string[];
    index: number;
    draft: string;
    shown: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [streamingHint, setStreamingHint] = useState(false);
  const busyRef = useRef(false);
  const updateBusy = (next: boolean) => {
    busyRef.current = next;
    setBusy(next);
    if (!next) setStreamingHint(false);
  };
  const safeFlushSync = (fn: () => void) => {
    try {
      flushSync(fn);
    } catch {
      fn();
    }
  };
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const failureAlertHref = runtimeFailureAlertHref(error);
  const [listening, setListening] = useState(false);
  const [voiceChecking, setVoiceChecking] = useState(false);
  const [voiceUnavailable, setVoiceUnavailable] = useState(false);
  const voiceRequest = useRef(0);
  const [speaking, setSpeaking] = useState(false);
  const currentId = useRef(conversationId);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const attachmentRef = useRef<PendingAttachment[]>([]);
  const uploadRequests = useRef(new Map<string, AbortController>());
  const routeEpoch = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const [draggingDocuments, setDraggingDocuments] = useState(false);
  const documentDragDepth = useRef(0);
  const attachmentControlsDisabled =
    busy || loading || !!pendingRequests.length;
  const attachmentLimitReached = attachments.length >= 5;
  useEffect(() => {
    // A file dropped outside the composer must not navigate away from the draft.
    function preventFileNavigation(event: DragEvent) {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      if (event.type === "drop" || event.type === "dragend") {
        documentDragDepth.current = 0;
        setDraggingDocuments(false);
      }
    }
    window.addEventListener("dragover", preventFileNavigation);
    window.addEventListener("drop", preventFileNavigation);
    window.addEventListener("dragend", preventFileNavigation);
    return () => {
      window.removeEventListener("dragover", preventFileNavigation);
      window.removeEventListener("drop", preventFileNavigation);
      window.removeEventListener("dragend", preventFileNavigation);
    };
  }, []);
  const uploading = attachments.some((item) => item.status === "uploading");
  const readyAttachments = attachments.flatMap((item) =>
    item.attachment ? [item.attachment] : [],
  );
  function updateAttachments(
    update: (items: PendingAttachment[]) => PendingAttachment[],
  ) {
    attachmentRef.current = update(attachmentRef.current);
    setAttachments(attachmentRef.current);
  }
  async function uploadDocuments(files: File[]) {
    if (attachmentControlsDisabled || !files.length) return;
    const epoch = routeEpoch.current;
    const available = 5 - attachmentRef.current.length;
    if (files.length > available) {
      setError(
        "Attach up to 5 documents per message. Remove an attachment before adding more.",
      );
      return;
    }
    const pending = files.map((file) => ({
      key: crypto.randomUUID(),
      name: file.name,
      status: "uploading" as const,
    }));
    updateAttachments((items) => [...items, ...pending]);
    for (const [index, file] of files.entries()) {
      if (epoch !== routeEpoch.current) return;
      const key = pending[index].key;
      if (!attachmentRef.current.some((item) => item.key === key)) continue;
      const controller = new AbortController();
      uploadRequests.current.set(key, controller);
      try {
        if (!/\.(png|jpe?g|webp)$/i.test(file.name))
          throw new Error("Use PNG, JPEG or WebP images.");
        if (!file.size || file.size > maxDocumentBytes)
          throw new Error("Choose a non-empty document up to 4 MB.");
        const encoded = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1]);
          reader.onerror = () => reject(new Error("Could not read image"));
          reader.readAsDataURL(file);
        });
        const response = await companyFetch("/api/chat/uploads", {
          method: "POST",
          body: JSON.stringify({ name: file.name, content: encoded }),
          signal: controller.signal,
        });
        const data = await response.json();
        if (!response.ok)
          throw new Error(data.error ?? "Document upload failed. Try again.");
        if (epoch !== routeEpoch.current) return;
        updateAttachments((items) =>
          items.map((item) =>
            item.key === key
              ? { ...item, status: "ready", attachment: data as Attachment }
              : item,
          ),
        );
      } catch (error) {
        if (epoch !== routeEpoch.current || controller.signal.aborted) continue;
        updateAttachments((items) =>
          items.map((item) =>
            item.key === key
              ? {
                  ...item,
                  status: "error",
                  error:
                    error instanceof Error ? error.message : "Upload failed.",
                }
              : item,
          ),
        );
      } finally {
        uploadRequests.current.delete(key);
      }
    }
  }
  const end = useRef<HTMLDivElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const composerTextarea = useRef<HTMLTextAreaElement>(null);
  const following = useRef(true);
  const turnGuard = useRef(createOptimisticTurnGuard());
  const recognition = useRef<LocalRecognition | null>(null);
  const syncComposerHeight = () => {
    const el = composerTextarea.current;
    if (!el) return;
    let minHeight =
      typeof window !== "undefined" && window.innerWidth <= 700 ? 65 : 76;
    try {
      const parsed = Number.parseFloat(window.getComputedStyle(el).minHeight);
      if (Number.isFinite(parsed) && parsed > 0) minHeight = parsed;
    } catch {}
    resizeComposerTextarea(el, {
      minHeight,
      maxHeight: COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
    });
  };
  useLayoutEffect(() => {
    syncComposerHeight();
  }, [input]);
  useEffect(() => {
    const handleResize = () => syncComposerHeight();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);
  const [copied, setCopied] = useState("");
  const lastPromptRef = useRef("");
  const [turnStartedAt, setTurnStartedAt] = useState<number | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [activeWorkId, setActiveWorkId] = useState<string | null>(null);
  useEffect(() => {
    if (!busy) {
      setTurnStartedAt(null);
      setElapsedSeconds(0);
      return;
    }
    const start = turnStartedAt ?? Date.now();
    if (turnStartedAt === null) setTurnStartedAt(start);
    setElapsedSeconds(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    const interval = setInterval(() => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    }, 1000);
    return () => clearInterval(interval);
  }, [busy, turnStartedAt]);

  function notifyConversationsUpdated(detail?: {
    conversationId?: string;
    title?: string;
    active?: boolean;
  }) {
    window.dispatchEvent(
      new CustomEvent("omniseed:conversations-updated", {
        detail: detail || {},
      }),
    );
  }

  const [models, setModels] = useState<ChatModel[]>([]);
  const [modelId, setModelId] = useState<string | null | undefined>(
    readPersistedModel,
  );
  const modelsRef = useRef<ChatModel[]>([]);
  modelsRef.current = models;
  useEffect(() => {
    if (modelId !== undefined) writePersistedModel(modelId);
  }, [modelId]);
  function selectModel(next: string | null) {
    const clean = next && next.trim() ? next.trim() : null;
    const resolved =
      clean && modelsRef.current.length
        ? matchModelInList(clean, modelsRef.current) || clean
        : clean;
    writePersistedModel(resolved);
    setModelId(resolved);
    window.dispatchEvent(
      new CustomEvent("omniseedos:models-changed", {
        detail: { modelId: resolved },
      }),
    );
  }
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState("");
  useEffect(() => {
    let active = true;
    let request = 0;
    async function refreshModels(preferredModel?: string | null) {
      const currentRequest = ++request;
      try {
        const response = await companyFetch("/api/chat/models", {
          cache: "no-store",
        });
        const data = await response.json();
        if (!response.ok)
          throw new Error(data.error ?? "Could not load chat models.");
        if (!active || currentRequest !== request) return;
        const list: ChatModel[] = data.models ?? [];
        setModels(list);
        setModelId((current) => {
          const candidate =
            preferredModel !== undefined
              ? preferredModel
              : readPersistedModel() ?? current;
          const resolved = resolveModelChoice(
            candidate,
            list,
            data.defaultModelId ?? null,
          );
          if (resolved && resolved !== readPersistedModel()) {
            writePersistedModel(resolved);
          }
          return resolved;
        });
        setModelsError("");
      } catch (error) {
        if (active && currentRequest === request)
          setModelsError(
            error instanceof Error
              ? error.message
              : "Could not load chat models.",
          );
      } finally {
        if (active && currentRequest === request) setModelsLoading(false);
      }
    }
    const handleFocus = () => void refreshModels();
    const handleModelsChanged = (event: Event) => {
      const detailModel = (event as CustomEvent<{ modelId?: string | null }>)
        ?.detail?.modelId;
      if (typeof detailModel === "string" && detailModel.trim()) {
        const matched = modelsRef.current.length
          ? matchModelInList(detailModel, modelsRef.current) ||
            detailModel.trim()
          : detailModel.trim();
        setModelId(matched);
        void refreshModels(matched);
      } else {
        void refreshModels();
      }
    };
    void refreshModels();
    window.addEventListener("focus", handleFocus);
    window.addEventListener("omniseedos:models-changed", handleModelsChanged);
    return () => {
      active = false;
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener(
        "omniseedos:models-changed",
        handleModelsChanged,
      );
    };
  }, []);
  const modelUnavailable = Boolean(
    modelId && !modelsLoading && models.length > 0 && !models.some((model) => model.id === modelId),
  );
  const modelReady =
    !modelsLoading &&
    !modelsError &&
    !modelUnavailable &&
    models.length > 0 &&
    !!modelId;

  async function reload(id = currentId.current) {
    if (!id) return;
    const epoch = routeEpoch.current;
    const r = await companyFetch(`/api/conversations/${id}`);
    const d = await r.json();
    if (!r.ok) throw new Error(d.error ?? "Could not load conversation");
    if (epoch !== routeEpoch.current) return;
    setMessages(d.messages ?? []);
    if (
      typeof d.modelId === "string" &&
      d.modelId.trim() &&
      !readPersistedModel()
    ) {
      const resolved = modelsRef.current.length
        ? resolveModelChoice(d.modelId, modelsRef.current, d.modelId)
        : d.modelId.trim();
      setModelId(resolved);
    }
  }
  useEffect(() => {
    documentDragDepth.current = 0;
    setDraggingDocuments(false);
    const epoch = ++routeEpoch.current;
    updateAttachments(() => []);
    inputHistory.current = null;
    if (pendingPrefill.current !== null) {
      setInput(pendingPrefill.current);
      pendingPrefill.current = null;
    } else if (routeEpoch.current === 1) {
      try {
        const stored = window.sessionStorage?.getItem(
          "omniseed:pending-chat-prefill",
        );
        if (stored) {
          window.sessionStorage.removeItem("omniseed:pending-chat-prefill");
          setInput(stored);
        }
      } catch {}
    } else if (routeEpoch.current > 1) {
      setInput("");
    }
    setError("");
    updateBusy(false);
    following.current = true;
    setPendingRequests([]);
    setVoiceChecking(false);
    setListening(false);
    setSpeaking(false);
    currentId.current = conversationId;
    if (conversationId) {
      setLoading(true);
      reload(conversationId)
        .then(() => {
          if (epoch !== routeEpoch.current) return;
          setLoading(false);
          return resume(conversationId);
        })
        .catch((e) => {
          if (epoch === routeEpoch.current) setError(e.message);
        })
        .finally(() => {
          if (epoch === routeEpoch.current) setLoading(false);
        });
    } else {
      setMessages([]);
      setLoading(false);
    }
    return () => {
      routeEpoch.current += 1;
      for (const controller of uploadRequests.current.values())
        controller.abort();
      uploadRequests.current.clear();
      turnGuard.current.reset();
      voiceRequest.current += 1;
      recognition.current?.stop();
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    };
  }, [conversationId, newConversationVersion]);
  useEffect(() => {
    const element = transcript.current;
    if (!element) return;
    let pending = 0;
    const follow = () => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(() => {
        if (following.current) element.scrollTop = element.scrollHeight;
      });
    };
    const observer = new ResizeObserver(follow);
    // Also follow asynchronous code highlighting and table layout changes.
    Array.from(element.children).forEach((child) => observer.observe(child));
    follow();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(pending);
    };
  }, [messages.length]);
  async function steer() {
    if (!input.trim() || !currentId.current) return;
    try {
      const response = await companyFetch("/api/chat/steer", {
        method: "POST",
        body: JSON.stringify({
          conversationId: currentId.current,
          text: input,
        }),
      });
      if (!response.ok) throw Error((await response.json()).error);
      setInput("");
      setStatus("Direction sent to the agent");
    } catch (e: any) {
      setError(e.message);
    }
  }
  async function send(text = input) {
    if (
      (!text.trim() && !readyAttachments.length) ||
      uploading ||
      busy ||
      busyRef.current ||
      pendingRequests.length ||
      !modelReady ||
      loading
    )
      return;
    const epoch = routeEpoch.current;
    const sentAttachments = readyAttachments;
    updateAttachments(() => []);
    inputHistory.current = null;
    setInput("");
    setError("");
    updateBusy(true);
    setTurnStartedAt(Date.now());
    setActiveWorkId(null);
    following.current = true;
    setStatus("Understanding your request");
    const assistantId = crypto.randomUUID();
    const user: ChatRecord = {
      id: crypto.randomUUID(),
      role: "user",
      text: text.trim() || "Please review the attached documents.",
      attachments: sentAttachments,
      components: [],
      createdAt: new Date().toISOString(),
    };
    lastPromptRef.current = user.text;
    notifyConversationsUpdated({
      conversationId: currentId.current,
      title: deriveConversationTitle(user.text),
      active: true,
    });
    setMessages((m) => [
      ...m,
      user,
      {
        id: assistantId,
        role: "assistant",
        text: "",
        components: [],
        createdAt: new Date().toISOString(),
      },
    ]);
    const turn = turnGuard.current.beginTurn(user.id);
    try {
      const response = await companyFetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: currentId.current,
          requestId: user.id,
          text: user.text,
          modelId,
          attachmentIds: sentAttachments.map((item) => item.id),
        }),
        signal: turn.controller.signal,
      });
      await consume(response, assistantId, turn.epoch);
    } catch (e) {
      if (epoch !== routeEpoch.current || !turnGuard.current.isCurrent(turn.epoch))
        return;
      if (e instanceof Error && e.name === "AbortError") setStatus("Stopped");
      else
        setError(
          e instanceof Error ? e.message : `Unable to reach ${assistantName}`,
        );
    } finally {
      turnGuard.current.finishTurn(turn.epoch, turn.controller);
      setMessages((m) =>
        m.filter(
          (message) =>
            message.id !== assistantId ||
            message.text ||
            message.components.length,
        ),
      );
      if (
        epoch === routeEpoch.current &&
        turnGuard.current.isCurrent(turn.epoch)
      ) {
        updateBusy(false);
        notifyConversationsUpdated({
          conversationId: currentId.current,
          active: false,
        });
      }
    }
  }
  useEffect(() => {
    const requested = (event: any) => {
      window.dispatchEvent(new Event("omniseed:open-global-chat"));
      if (!busy) void send(event.detail.text);
      else
        setError(
          "Finish or stop the current turn before restoring an interface.",
        );
    };
    window.addEventListener("omos:send-message", requested);
    return () => window.removeEventListener("omos:send-message", requested);
  }, [busy, modelId, modelReady, loading]);
  async function consume(
    response: Response,
    assistantId: string,
    turnEpoch: number,
  ) {
    const epoch = routeEpoch.current;
    const isStale = (eventTurnId?: string | null) =>
      epoch !== routeEpoch.current ||
      !turnGuard.current.isCurrent(turnEpoch, eventTurnId);
    if (isStale()) return;
    if (!response.ok) {
      const d = await response.json();
      throw new Error(
        d.error ?? `${assistantName} could not complete this request`,
      );
    }
    if (!response.body) throw new Error("The response stream is unavailable");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let currentAssistantId = assistantId;
    let complete = false;
    let waiting = false;
    let activityConversationId = currentId.current;
    const text = streamTextBatcher((id, value) => {
      if (isStale()) return;
      setMessages((messages) =>
        messages.map((message) =>
          message.id === id
            ? { ...message, text: message.text + value }
            : message,
        ),
      );
    });
    const handle = (line: string) => {
      if (isStale()) return;
      if (!line.startsWith("data:")) return;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") return;
      const event = JSON.parse(raw);
      const d = event.data;
      const eventTurnId =
        typeof d?.turnId === "string" ? d.turnId : null;
      if (isStale(eventTurnId)) return;
      if (event.type === "turn_accepted") {
        if (eventTurnId) turnGuard.current.bindTurnId(turnEpoch, eventTurnId);
        if (d?.conversationId && !currentId.current) {
          activityConversationId = d.conversationId;
          currentId.current = d.conversationId;
          setClassifiedConversation(d.conversationId);
        }
        return;
      }
      if (event.type !== "text") text.flush();
      if (event.type === "ui.activity") {
        activityConversationId ??= d?.conversationId;
        window.dispatchEvent(
          new CustomEvent("omniseed:ui-activity", { detail: d }),
        );
      }
      if (event.type === "session" && d?.conversationId) {
        if (eventTurnId) turnGuard.current.bindTurnId(turnEpoch, eventTurnId);
        activityConversationId = d.conversationId;
        currentId.current = d.conversationId;
        setClassifiedConversation(d.conversationId);
        onConversationChange?.(d.conversationId);
        notifyConversationsUpdated({
          conversationId: d.conversationId,
          title: deriveConversationTitle(lastPromptRef.current),
          active: true,
        });
      }
      if (d?.workId && typeof d.workId === "string") {
        setActiveWorkId(d.workId);
      } else if (d?.task && typeof d.task === "string") {
        setActiveWorkId(d.task);
      }
      if (event.type === "snapshot") {
        activityConversationId = d.conversationId ?? activityConversationId;
        window.dispatchEvent(
          new CustomEvent("omniseed:ui-activity-snapshot", {
            detail: {
              conversationId: activityConversationId,
              activities: d.uiActivities ?? [],
            },
          }),
        );
        if (d.messages)
          setMessages(
            d.status === "running" || d.status === "waiting"
              ? [
                  ...d.messages,
                  {
                    id: d.activeMessageId ?? "reconnecting",
                    role: "assistant",
                    text: d.activeText ?? "",
                    components: d.activeComponents ?? [],
                    createdAt: new Date().toISOString(),
                  },
                ]
              : d.messages,
          );
        currentAssistantId =
          d.status === "running" || d.status === "waiting"
            ? (d.activeMessageId ?? "reconnecting")
            : "";
        setPendingRequests(d.pendingRequests ?? []);
        waiting = d.status === "waiting";
        complete = d.status === "completed" || d.status === "failed";
        setStatus(d.status);
      }
      if (event.type === "input") {
        setPendingRequests(d.requests ?? []);
        waiting = true;
        setStatus("Waiting for your decision");
      }
      if (event.type === "input.resolved") {
        setPendingRequests([]);
        waiting = false;
      }

      if (event.type === "status")
        setStatus(
          typeof d === "string" ? d : (d.label ?? d.status ?? "Working"),
        );
      if (event.type === "text" && !currentAssistantId) {
        currentAssistantId = crypto.randomUUID();
        const id = currentAssistantId;
        setMessages((m) => [
          ...m,
          {
            id,
            role: "assistant",
            text: "",
            components: [],
            createdAt: new Date().toISOString(),
          },
        ]);
      }
      if (event.type === "text")
        text.push(
          currentAssistantId,
          typeof d === "string" ? d : (d.text ?? d.delta ?? ""),
        );
      if (event.type === "message.replace")
        setMessages((messages) =>
          messages.map((message) =>
            message.id === currentAssistantId
              ? { ...message, text: d.text }
              : message,
          ),
        );
      if (event.type === "component.update" && d?.id)
        setMessages((messages) =>
          messages.map((message) =>
            message.id === currentAssistantId
              ? {
                  ...message,
                  components: message.components.map((component) =>
                    component.id === d.id ? d : component,
                  ),
                }
              : message,
          ),
        );
      if (event.type === "component")
        setMessages((m) =>
          m.map((x) =>
            x.id === currentAssistantId
              ? {
                  ...x,
                  components: [...x.components, d as GeneratedUIComponent],
                }
              : x,
          ),
        );
      if (event.type === "error")
        throw new Error(
          typeof d === "string" ? d : (d.message ?? "The request failed"),
        );
      if (event.type === "complete") {
        complete = true;
        if (d?.conversationId) {
          currentId.current = d.conversationId;
          setClassifiedConversation(d.conversationId);
          onConversationChange?.(d.conversationId);
        }
        notifyConversationsUpdated({
          conversationId: d?.conversationId || currentId.current,
          active: false,
        });
        if (d?.message?.workId) setActiveWorkId(d.message.workId);
        if (d?.message)
          setMessages((m) =>
            m.some((x) => x.id === currentAssistantId)
              ? m.map((x) => (x.id === currentAssistantId ? d.message : x))
              : m.some((x) => x.id === d.message.id)
                ? m.map((x) => (x.id === d.message.id ? d.message : x))
                : d.message.text
                  ? [...m, d.message]
                  : m,
          );
      }
    };
    try {
      while (true) {
        if (isStale()) {
          await reader.cancel().catch(() => {});
          return;
        }
        const { done, value } = await reader.read();
        if (isStale()) {
          await reader.cancel().catch(() => {});
          return;
        }
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (isStale()) {
            await reader.cancel().catch(() => {});
            return;
          }
          handle(line);
        }
      }
      if (isStale()) return;
      if (buffer) handle(buffer);
      if (isStale()) return;
      if (!complete && !waiting)
        setError(
          "The connection ended early. Your saved work is available in Work.",
        );
      if (complete)
        setStatus(waiting ? "Waiting for your decision" : "Completed");
    } finally {
      if (!isStale()) {
        if (activityConversationId)
          window.dispatchEvent(
            new CustomEvent("omniseed:ui-activity-disconnected", {
              detail: { conversationId: activityConversationId },
            }),
          );
        text.flush();
      } else {
        text.cancel();
      }
      reader.releaseLock();
    }
  }
  async function resume(id: string) {
    const epoch = routeEpoch.current;
    const turn = turnGuard.current.beginTurn(null);
    updateBusy(true);
    try {
      await consume(
        await companyFetch(
          `/api/chat?conversationId=${encodeURIComponent(id)}`,
          {
            signal: turn.controller.signal,
          },
        ),
        "",
        turn.epoch,
      );
    } catch (e) {
      if (
        epoch === routeEpoch.current &&
        turnGuard.current.isCurrent(turn.epoch) &&
        !(e instanceof Error && e.name === "AbortError")
      )
        setError(e instanceof Error ? e.message : "Could not reconnect");
    } finally {
      turnGuard.current.finishTurn(turn.epoch, turn.controller);
      if (
        epoch === routeEpoch.current &&
        turnGuard.current.isCurrent(turn.epoch)
      )
        updateBusy(false);
    }
  }
  useEffect(() => {
    if (!pendingRequests.length || busy) return;
    let refreshing = false;
    const refresh = () => {
      if (refreshing || !currentId.current) return;
      refreshing = true;
      setError("");
      void resume(currentId.current).finally(() => {
        refreshing = false;
      });
    };
    const changed = (event: StorageEvent) => {
      if (event.key === "omniseed:browser-resumed") refresh();
    };
    window.addEventListener("focus", refresh);
    window.addEventListener("omniseed:browser-resumed", refresh);
    window.addEventListener("storage", changed);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("omniseed:browser-resumed", refresh);
      window.removeEventListener("storage", changed);
    };
  }, [pendingRequests.length, busy]);
  async function respond(requestId: string, optionId?: string) {
    const epoch = routeEpoch.current;
    const turn = turnGuard.current.beginTurn(null);
    updateBusy(true);
    setError("");
    const assistantId = crypto.randomUUID();
    try {
      const request = pendingRequests.find((r) => r.requestId === requestId);
      if (request?.browserControl && optionId === "resume") {
        const response = await companyFetch("/api/browser", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "control",
            controlOperation: "resume",
            objectiveId: request.browserControl.objectiveId,
          }),
          signal: turn.controller.signal,
        });
        if (!response.ok)
          throw new Error(
            (await response.json()).error ?? "Could not resume Chrome",
          );
        await resume(currentId.current!);
        return;
      }
      const response = await companyFetch("/api/chat/input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: currentId.current,
          requestId,
          optionId,
          text: optionId ? undefined : answer,
        }),
        signal: turn.controller.signal,
      });
      if (response.status === 404 || response.status === 409) {
        // Another tab or the browser toolbar may already have resolved it.
        await resume(currentId.current!);
        return;
      }
      if (!response.ok)
        throw new Error(
          (await response.json()).error ?? "Could not send decision",
        );
      setMessages((m) => [
        ...m,
        {
          id: assistantId,
          role: "assistant",
          text: "",
          components: [],
          createdAt: new Date().toISOString(),
        },
      ]);
      await consume(response, assistantId, turn.epoch);
      if (turnGuard.current.isCurrent(turn.epoch)) setAnswer("");
    } catch (e) {
      if (
        epoch === routeEpoch.current &&
        turnGuard.current.isCurrent(turn.epoch) &&
        !(e instanceof Error && e.name === "AbortError")
      )
        setError(e instanceof Error ? e.message : "Could not send decision");
    } finally {
      turnGuard.current.finishTurn(turn.epoch, turn.controller);
      setMessages((m) =>
        m.filter(
          (message) =>
            message.id !== assistantId ||
            message.text ||
            message.components.length,
        ),
      );
      if (
        epoch === routeEpoch.current &&
        turnGuard.current.isCurrent(turn.epoch)
      )
        updateBusy(false);
    }
  }
  function cancel() {
    const conversationToCancel = currentId.current;
    executeOptimisticStop({
      abort: () => turnGuard.current.abortOptimistically(),
      flushUnlock: () => {
        // Synchronously flip busy to false and unlock the textarea + Send button
        // in the same React render tick before background teardown runs.
        busyRef.current = false;
        safeFlushSync(() => {
          setBusy(false);
          setPendingRequests([]);
          setStatus("Stopped");
          setError("");
          setTurnStartedAt(null);
        });
      },
      onBackgroundCancel: ({ abortedTurnId, nextEpoch }) => {
        if (conversationToCancel) {
          window.dispatchEvent(
            new CustomEvent("omniseed:ui-activity-disconnected", {
              detail: { conversationId: conversationToCancel },
            }),
          );
        }
        notifyConversationsUpdated({
          conversationId: conversationToCancel,
          active: false,
        });

        const cancelPayload: Record<string, string> = {};
        if (conversationToCancel) {
          cancelPayload.conversationId = conversationToCancel;
        }
        if (abortedTurnId) {
          cancelPayload.turnId = abortedTurnId;
        }
        void companyFetch("/api/chat/cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(cancelPayload),
        })
          .then(async (response) => {
            if (
              response.ok ||
              response.status === 404 ||
              response.status === 409
            ) {
              return;
            }
            const data = await response.json().catch(() => ({}));
            const message = String(data?.error || "");
            if (/no active turn/i.test(message)) return;
            if (turnGuard.current.getEpoch() === nextEpoch && message) {
              setError(message);
            }
          })
          .catch(() => {
            // Keep the composer usable even if the background cancel request drops.
          });
      },
    });
  }
  async function voice() {
    if (listening) {
      recognition.current?.stop();
      return;
    }
    if (voiceChecking || voiceUnavailable) return;
    const request = ++voiceRequest.current;
    setVoiceChecking(true);
    try {
      const instance = await prepareLocalRecognition(
        window as unknown as VoiceBrowser,
      );
      if (request !== voiceRequest.current) return;
      instance.onresult = (event) => {
        setInput(
          Array.from(event.results)
            .map((result) => result[0].transcript)
            .join(" "),
        );
        setListening(false);
      };
      instance.onerror = (event) => {
        setListening(false);
        setError(
          `On-device microphone: ${event.error}. Check local language support and microphone permissions. Cloud fallback is disabled.`,
        );
      };
      instance.onend = () => setListening(false);
      recognition.current = instance;
      instance.start();
      setListening(true);
      setError("");
    } catch (error) {
      if (request !== voiceRequest.current) return;
      setListening(false);
      setVoiceUnavailable(true);
      setError(
        error instanceof Error
          ? error.message
          : "On-device voice input is unavailable. Type your request.",
      );
    } finally {
      if (request === voiceRequest.current) setVoiceChecking(false);
    }
  }
  function speak(text: string) {
    if (!("speechSynthesis" in window)) {
      setError("Speech playback is not supported in this browser.");
      return;
    }
    if (speaking) {
      speechSynthesis.cancel();
      setSpeaking(false);
      return;
    }
    try {
      speakOnDevice(window.speechSynthesis, SpeechSynthesisUtterance, text, {
        end: () => setSpeaking(false),
        error: () => {
          setSpeaking(false);
          setError("On-device playback failed. Cloud fallback is disabled.");
        },
      });
      setSpeaking(true);
      setError("");
    } catch (error) {
      setSpeaking(false);
      setError(
        error instanceof Error
          ? error.message
          : "On-device speech playback is unavailable.",
      );
    }
  }
  const activeAssistantMessage = [...messages]
    .reverse()
    .find((m) => m.role === "assistant");
  const liveProgress = summarizeTaskProgress(
    ((activeAssistantMessage?.components ?? []) as unknown as ActivityStepLike[]),
    {
      waitingForInput:
        pendingRequests.length > 0 || status === "Waiting for your decision",
      statusLabel: status,
    },
  );
  const resolvedWorkId = activeWorkId || activeAssistantMessage?.workId || null;
  const workHref = resolvedWorkId
    ? `/work/${encodeURIComponent(resolvedWorkId)}`
    : "/work";
  return (
    <ProjectedElement
      template="template.chat.chat-experience"
      node="n0"
      count={1}
      element={
        <div>
          <ProjectedElement
            template="template.chat.chat-experience"
            node="n1"
            count={2}
            element={
              <section>
                <ProjectedElement
                  template="template.chat.chat-experience"
                  node="n2"
                  count={1}
                  element={
                    <div
                      ref={transcript}
                      onScroll={() => {
                        const element = transcript.current;
                        if (element)
                          following.current =
                            element.scrollHeight -
                              element.scrollTop -
                              element.clientHeight <
                            80;
                      }}
                      className={`conversation-scroll ${messages.length ? "has-messages" : "is-welcome"}`}
                    >
                      <BackgroundContracts
                        session={classifiedConversation || conversationId}
                      />
                      {loading ? (
                        <ProjectedElement
                          template="template.chat.chat-experience"
                          node="n3"
                          count={2}
                          element={
                            <div role="status">
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n4"
                                count={0}
                                element={<EveOrb state="thinking" />}
                              />
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n5"
                                count={1}
                                element={<span>{null}</span>}
                              />
                            </div>
                          }
                        />
                      ) : !messages.length ? (
                        <ProjectedElement
                          template="template.chat.chat-experience"
                          node="n6"
                          count={6}
                          element={
                            <div>
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n7"
                                count={2}
                                element={
                                  <div>
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n8"
                                      count={0}
                                      element={<span />}
                                    />
                                    {null}
                                  </div>
                                }
                              />
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n9"
                                count={1}
                                element={
                                  <div>
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n10"
                                      count={0}
                                      element={
                                        <EveOrb
                                          size="large"
                                          state={
                                            listening
                                              ? "listening"
                                              : speaking
                                                ? "speaking"
                                                : "idle"
                                          }
                                        />
                                      }
                                    />
                                  </div>
                                }
                              />
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n11"
                                count={5}
                                element={
                                  <h1>
                                    {null}
                                    {session?.name
                                      ? `, ${session.name.split(" ")[0]}`
                                      : ""}
                                    {null}
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n12"
                                      count={0}
                                      element={<br />}
                                    />
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n13"
                                      count={1}
                                      element={<span>{null}</span>}
                                    />
                                  </h1>
                                }
                              />
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n14"
                                count={3}
                                element={
                                  <p>
                                    {null}
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n15"
                                      count={0}
                                      element={<br />}
                                    />
                                    {null}
                                  </p>
                                }
                              />
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n16"
                                count={1}
                                element={
                                  <div>
                                    {prompts.map(
                                      ({
                                        icon: Icon,
                                        label,
                                        description,
                                        text,
                                      }) => (
                                        <ProjectedElement
                                          template="template.chat.chat-experience"
                                          node="n17"
                                          count={4}
                                          key={label}
                                          element={
                                            <button
                                              key={label}
                                              disabled={!modelReady || busy}
                                              onClick={() => send(text)}
                                            >
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n18"
                                                count={1}
                                                element={
                                                  <span>
                                                    <ProjectedElement
                                                      template="template.chat.chat-experience"
                                                      node="n19"
                                                      count={0}
                                                      element={
                                                        <Icon size={18} />
                                                      }
                                                    />
                                                  </span>
                                                }
                                              />
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n20"
                                                count={1}
                                                element={
                                                  <strong>{label}</strong>
                                                }
                                              />
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n21"
                                                count={1}
                                                element={<p>{description}</p>}
                                              />
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n22"
                                                count={0}
                                                element={
                                                  <ArrowUpRight size={15} />
                                                }
                                              />
                                            </button>
                                          }
                                        />
                                      ),
                                    )}
                                  </div>
                                }
                              />
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n23"
                                count={2}
                                element={
                                  <div>
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n24"
                                      count={0}
                                      element={<GitBranch size={14} />}
                                    />
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n25"
                                      count={1}
                                      element={<span>{null}</span>}
                                    />
                                  </div>
                                }
                              />
                            </div>
                          }
                        />
                      ) : (
                        <ProjectedElement
                          template="template.chat.chat-experience"
                          node="n26"
                          count={3}
                          element={
                            <div>
                              {messages.map((m) => (
                                <ProjectedElement
                                  template="template.chat.chat-experience"
                                  node="n27"
                                  count={5}
                                  key={m.id}
                                  element={
                                    <article
                                      className={`chat-message message-${m.role}`}
                                      key={m.id}
                                    >
                                      {m.role === "assistant" && (
                                        <ProjectedElement
                                          template="template.chat.chat-experience"
                                          node="n28"
                                          count={3}
                                          element={
                                            <div>
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n29"
                                                count={0}
                                                element={<EveOrb />}
                                              />
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n30"
                                                count={1}
                                                element={
                                                  <strong>
                                                    {assistantName}
                                                  </strong>
                                                }
                                              />
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n31"
                                                count={1}
                                                element={<span>{null}</span>}
                                              />
                                            </div>
                                          }
                                        />
                                      )}
                                      {m.text && (
                                        <ProjectedElement
                                          template="template.chat.chat-experience"
                                          node="n32"
                                          count={1}
                                          element={
                                            <div>
                                              {m.role === "assistant" ? (
                                                <ProjectedElement
                                                  template="template.chat.chat-experience"
                                                  node="n33"
                                                  count={1}
                                                  element={
                                                    <MessageResponse
                                                      streaming={
                                                        busy &&
                                                        m.id ===
                                                          messages.at(-1)?.id
                                                      }
                                                    >
                                                      {m.text}
                                                    </MessageResponse>
                                                  }
                                                />
                                              ) : (
                                                m.text
                                              )}
                                            </div>
                                          }
                                        />
                                      )}
                                      {!!m.attachments?.length && (
                                        <ProjectedElement
                                          template="template.chat.chat-experience"
                                          node="n34"
                                          count={1}
                                          element={
                                            <div>
                                              {m.attachments.map((file) => (
                                                <ProjectedElement
                                                  template="template.chat.chat-experience"
                                                  node="n35"
                                                  count={3}
                                                  key={file.id}
                                                  element={
                                                    <div key={file.id}>
                                                      <ProjectedElement
                                                        template="template.chat.chat-experience"
                                                        node="n36"
                                                        count={0}
                                                        element={
                                                          <FileText
                                                            size={18}
                                                            aria-hidden="true"
                                                          />
                                                        }
                                                      />
                                                      <ProjectedElement
                                                        template="template.chat.chat-experience"
                                                        node="n37"
                                                        count={2}
                                                        element={
                                                          <Link
                                                            href={`/artifacts/${file.id}`}
                                                          >
                                                            <ProjectedElement
                                                              template="template.chat.chat-experience"
                                                              node="n38"
                                                              count={1}
                                                              element={
                                                                <strong>
                                                                  {file.name}
                                                                </strong>
                                                              }
                                                            />
                                                            <ProjectedElement
                                                              template="template.chat.chat-experience"
                                                              node="n39"
                                                              count={2}
                                                              element={
                                                                <span>
                                                                  {documentSize(
                                                                    file.size,
                                                                  )}
                                                                  {null}
                                                                </span>
                                                              }
                                                            />
                                                          </Link>
                                                        }
                                                      />
                                                      <ProjectedElement
                                                        template="template.chat.chat-experience"
                                                        node="n40"
                                                        count={1}
                                                        element={
                                                          <a
                                                            href={
                                                              file.downloadUrl
                                                            }
                                                            aria-label={`Download ${file.name}`}
                                                          >
                                                            <ProjectedElement
                                                              template="template.chat.chat-experience"
                                                              node="n41"
                                                              count={0}
                                                              element={
                                                                <Download
                                                                  size={16}
                                                                />
                                                              }
                                                            />
                                                          </a>
                                                        }
                                                      />
                                                    </div>
                                                  }
                                                />
                                              ))}
                                            </div>
                                          }
                                        />
                                      )}
                                      <ProjectedElement
                                        template="template.chat.chat-experience"
                                        node="n42"
                                        count={0}
                                        element={
                                          <GenerativeUI
                                            components={m.components ?? []}
                                            showTraces={showToolTraces}
                                            isRunning={
                                              busy &&
                                              m.id === messages.at(-1)?.id
                                            }
                                            suppressLivePill={busy}
                                            onApproval={() =>
                                              reload().catch((e) =>
                                                setError(e.message),
                                              )
                                            }
                                          />
                                        }
                                      />
                                      {m.role === "assistant" && m.text && (
                                        <ProjectedElement
                                          template="template.chat.chat-experience"
                                          node="n43"
                                          count={3}
                                          element={
                                            <div>
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n44"
                                                count={1}
                                                element={
                                                  <button
                                                    onClick={async () => {
                                                      try {
                                                        await navigator.clipboard.writeText(
                                                          m.text,
                                                        );
                                                        setCopied(m.id);
                                                      } catch {
                                                        setError(
                                                          "Could not copy this response.",
                                                        );
                                                      }
                                                    }}
                                                  >
                                                    {copied === m.id ? (
                                                      <ProjectedElement
                                                        template="template.chat.chat-experience"
                                                        node="n45"
                                                        count={0}
                                                        element={
                                                          <Check size={14} />
                                                        }
                                                      />
                                                    ) : (
                                                      <ProjectedElement
                                                        template="template.chat.chat-experience"
                                                        node="n46"
                                                        count={0}
                                                        element={
                                                          <Copy size={14} />
                                                        }
                                                      />
                                                    )}
                                                  </button>
                                                }
                                              />
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n47"
                                                count={1}
                                                element={
                                                  <button
                                                    onClick={() =>
                                                      speak(m.text)
                                                    }
                                                  >
                                                    <ProjectedElement
                                                      template="template.chat.chat-experience"
                                                      node="n48"
                                                      count={0}
                                                      element={
                                                        <Volume2 size={14} />
                                                      }
                                                    />
                                                  </button>
                                                }
                                              />
                                              {m.workId && (
                                                <ProjectedElement
                                                  template="template.chat.chat-experience"
                                                  node="n49"
                                                  count={2}
                                                  element={
                                                    <Link
                                                      href={`/work/${m.workId}`}
                                                    >
                                                      {null}
                                                      <ProjectedElement
                                                        template="template.chat.chat-experience"
                                                        node="n50"
                                                        count={0}
                                                        element={
                                                          <ArrowUpRight
                                                            size={12}
                                                          />
                                                        }
                                                      />
                                                    </Link>
                                                  }
                                                />
                                              )}
                                            </div>
                                          }
                                        />
                                      )}
                                    </article>
                                  }
                                />
                              ))}
                              {busy && (
                                <div
                                  className="live-task-activity-panel"
                                  aria-live="polite"
                                  style={{
                                    margin: "12px 0 22px",
                                    padding: "12px 14px",
                                    borderRadius: "10px",
                                    border: "1px solid var(--border)",
                                    background: "var(--card, var(--secondary))",
                                    display: "grid",
                                    gridTemplateColumns: "minmax(0, 1fr)",
                                    gap: "8px",
                                    width: "100%",
                                    maxWidth: "100%",
                                    minWidth: 0,
                                    overflow: "hidden",
                                    boxSizing: "border-box",
                                  }}
                                >
                                  <div
                                    style={{
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "space-between",
                                      gap: "10px",
                                      flexWrap: "wrap",
                                      minWidth: 0,
                                      maxWidth: "100%",
                                    }}
                                  >
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n51"
                                      count={3}
                                      element={
                                        <div
                                          role="status"
                                          style={{
                                            margin: 0,
                                            minWidth: 0,
                                            maxWidth: "100%",
                                            flex: "1 1 200px",
                                            overflowWrap: "anywhere",
                                            wordBreak: "break-word",
                                          }}
                                        >
                                          <ProjectedElement
                                            template="template.chat.chat-experience"
                                            node="n52"
                                            count={0}
                                            element={<span />}
                                          />
                                          {liveProgress.headline}
                                          <ProjectedElement
                                            template="template.chat.chat-experience"
                                            node="n53"
                                            count={1}
                                            element={<span>{null}</span>}
                                          />
                                        </div>
                                      }
                                    />
                                    <div
                                      style={{
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "10px",
                                        fontSize: "11px",
                                        color: "var(--muted-foreground)",
                                      }}
                                    >
                                      {liveProgress.total > 0 && (
                                        <span>
                                          {liveProgress.completedCount} of{" "}
                                          {liveProgress.total} step
                                          {liveProgress.total === 1 ? "" : "s"}{" "}
                                          done
                                        </span>
                                      )}
                                      <span aria-label="Elapsed time">
                                        {formatElapsedDuration(elapsedSeconds)}
                                      </span>
                                      <Link
                                        href={workHref}
                                        style={{
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: "3px",
                                          fontWeight: 500,
                                          color: "var(--primary)",
                                          textDecoration: "none",
                                        }}
                                      >
                                        View in Work
                                        <ArrowUpRight
                                          size={12}
                                          aria-hidden="true"
                                        />
                                      </Link>
                                    </div>
                                  </div>
                                  <div
                                    aria-hidden="true"
                                    style={{
                                      height: "4px",
                                      width: "100%",
                                      borderRadius: "999px",
                                      background: "var(--border)",
                                      overflow: "hidden",
                                    }}
                                  >
                                    <div
                                      style={{
                                        height: "100%",
                                        width: `${liveProgress.percent}%`,
                                        borderRadius: "999px",
                                        background: "var(--primary)",
                                        transition: "width 0.35s ease",
                                      }}
                                    />
                                  </div>
                                  {liveProgress.steps.length > 0 && (
                                    <details style={{ fontSize: "12px" }}>
                                      <summary
                                        style={{
                                          cursor: "pointer",
                                          color: "var(--muted-foreground)",
                                          fontSize: "11px",
                                          fontWeight: 500,
                                        }}
                                      >
                                        Activity summary (
                                        {liveProgress.steps.length} step
                                        {liveProgress.steps.length === 1
                                          ? ""
                                          : "s"}
                                        )
                                      </summary>
                                      <div
                                        style={{
                                          marginTop: "8px",
                                          display: "grid",
                                          gridTemplateColumns: "minmax(0, 1fr)",
                                          gap: "5px",
                                          minWidth: 0,
                                          maxWidth: "100%",
                                        }}
                                      >
                                        {liveProgress.steps.map((step) => (
                                          <div
                                            key={step.id}
                                            style={{
                                              display: "flex",
                                              alignItems: "center",
                                              gap: "7px",
                                              minWidth: 0,
                                              maxWidth: "100%",
                                              color:
                                                step.state === "failed"
                                                  ? "var(--destructive)"
                                                  : step.state === "running"
                                                    ? "var(--foreground)"
                                                    : "var(--muted-foreground)",
                                            }}
                                          >
                                            {step.state === "running" ? (
                                              <Loader2
                                                size={12}
                                                className="admin-console-spin"
                                                aria-hidden="true"
                                              />
                                            ) : step.state === "failed" ? (
                                              <AlertCircle
                                                size={12}
                                                aria-hidden="true"
                                              />
                                            ) : (
                                              <Check
                                                size={12}
                                                aria-hidden="true"
                                              />
                                            )}
                                            <span
                                              style={{
                                                minWidth: 0,
                                                flex: "1 1 auto",
                                                overflowWrap: "anywhere",
                                                wordBreak: "break-word",
                                              }}
                                            >
                                              {step.label}
                                              {step.detail
                                                ? ` · ${step.detail}`
                                                : ""}
                                            </span>
                                          </div>
                                        ))}
                                      </div>
                                    </details>
                                  )}
                                </div>
                              )}
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n54"
                                count={0}
                                element={<div ref={end} />}
                              />
                            </div>
                          }
                        />
                      )}
                    </div>
                  }
                />
                <ProjectedElement
                  template="template.chat.chat-experience"
                  node="n55"
                  count={6}
                  element={
                    <div>
                      {modelsError && (
                        <ProjectedElement
                          template="template.chat.chat-experience"
                          node="n56"
                          count={2}
                          element={
                            <div role="alert">
                              {modelsError}
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n57"
                                count={1}
                                element={
                                  <button
                                    onClick={() =>
                                      window.dispatchEvent(
                                        new CustomEvent(
                                          "omniseedos:models-changed",
                                        ),
                                      )
                                    }
                                  >
                                    {null}
                                  </button>
                                }
                              />
                            </div>
                          }
                        />
                      )}
                      {modelUnavailable && (
                        <ProjectedElement
                          template="template.chat.chat-experience"
                          node="n58"
                          count={1}
                          element={<div role="alert">{null}</div>}
                        />
                      )}
                      {error && (
                        <ProjectedElement
                          template="template.chat.chat-experience"
                          node="n59"
                          count={3}
                          element={
                            <div role="alert">
                              {error}
                              {failureAlertHref && (
                                <ProjectedElement
                                  template="template.chat.chat-experience"
                                  node="n60"
                                  count={1}
                                  element={
                                    <Link href={failureAlertHref}>{null}</Link>
                                  }
                                />
                              )}
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n61"
                                count={1}
                                element={
                                  <button onClick={() => setError("")}>
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n62"
                                      count={0}
                                      element={<X size={14} />}
                                    />
                                  </button>
                                }
                              />
                            </div>
                          }
                        />
                      )}
                      {pendingRequests.map((request) => (
                        <ProjectedElement
                          template="template.chat.chat-experience"
                          node="n63"
                          count={4}
                          key={request.requestId}
                          element={
                            <section
                              key={request.requestId}
                              aria-label={`${assistantName} needs your input`}
                            >
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n64"
                                count={1}
                                element={
                                  <h3>
                                    {request.kind === "approval"
                                      ? "Approval required"
                                      : `${assistantName} needs your input`}
                                  </h3>
                                }
                              />
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n65"
                                count={1}
                                element={<p>{request.prompt}</p>}
                              />
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n66"
                                count={1}
                                element={
                                  <div>
                                    {request.options?.map((option) => (
                                      <ProjectedElement
                                        template="template.chat.chat-experience"
                                        node="n67"
                                        count={1}
                                        key={option.id}
                                        element={
                                          <button
                                            key={option.id}
                                            disabled={busy}
                                            onClick={() =>
                                              respond(
                                                request.requestId,
                                                option.id,
                                              )
                                            }
                                          >
                                            {option.label}
                                          </button>
                                        }
                                      />
                                    ))}
                                  </div>
                                }
                              />
                              {request.allowFreeform && (
                                <ProjectedElement
                                  template="template.chat.chat-experience"
                                  node="n68"
                                  count={2}
                                  element={
                                    <form
                                      onSubmit={(e) => {
                                        e.preventDefault();
                                        void respond(request.requestId);
                                      }}
                                    >
                                      <ProjectedElement
                                        template="template.chat.chat-experience"
                                        node="n69"
                                        count={0}
                                        element={
                                          <input
                                            value={answer}
                                            onChange={(e) =>
                                              setAnswer(e.target.value)
                                            }
                                            required
                                          />
                                        }
                                      />
                                      <ProjectedElement
                                        template="template.chat.chat-experience"
                                        node="n70"
                                        count={1}
                                        element={
                                          <button
                                            disabled={busy || !answer.trim()}
                                          >
                                            {null}
                                          </button>
                                        }
                                      />
                                    </form>
                                  }
                                />
                              )}
                            </section>
                          }
                        />
                      ))}
                      <ProjectedElement
                        template="template.chat.chat-experience"
                        node="n71"
                        count={5}
                        element={
                          <form
                            className={`composer ${listening ? "is-listening" : ""} ${draggingDocuments ? "is-document-dragging" : ""}`}
                            onDragEnter={(event) => {
                              if (!event.dataTransfer.types.includes("Files"))
                                return;
                              event.preventDefault();
                              documentDragDepth.current += 1;
                              setDraggingDocuments(true);
                            }}
                            onDragOver={(event) => {
                              if (!event.dataTransfer.types.includes("Files"))
                                return;
                              event.preventDefault();
                              event.dataTransfer.dropEffect =
                                attachmentControlsDisabled ||
                                attachmentLimitReached
                                  ? "none"
                                  : "copy";
                            }}
                            onDragLeave={(event) => {
                              if (!event.dataTransfer.types.includes("Files"))
                                return;
                              event.preventDefault();
                              documentDragDepth.current = Math.max(
                                0,
                                documentDragDepth.current - 1,
                              );
                              if (!documentDragDepth.current)
                                setDraggingDocuments(false);
                            }}
                            onDrop={(event) => {
                              if (!event.dataTransfer.types.includes("Files"))
                                return;
                              event.preventDefault();
                              event.stopPropagation();
                              documentDragDepth.current = 0;
                              setDraggingDocuments(false);
                              void uploadDocuments(
                                Array.from(event.dataTransfer.files),
                              );
                            }}
                            onSubmit={(e) => {
                              e.preventDefault();
                              const decision = resolveComposerSubmitAction({
                                busy: busy || busyRef.current,
                                draftText: input,
                                hasAttachments: readyAttachments.length > 0,
                              });
                              if (decision.action === "defer_streaming") {
                                setStreamingHint(true);
                                return;
                              }
                              if (decision.action === "send") {
                                send();
                              }
                            }}
                          >
                            {draggingDocuments && (
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n72"
                                count={3}
                                element={
                                  <div role="status">
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n73"
                                      count={0}
                                      element={
                                        <Paperclip
                                          size={22}
                                          aria-hidden="true"
                                        />
                                      }
                                    />
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n74"
                                      count={1}
                                      element={
                                        <strong>
                                          {attachmentControlsDisabled
                                            ? "Wait for the current response before attaching documents"
                                            : attachmentLimitReached
                                              ? "Remove an attachment to add another document"
                                              : "Drop documents to attach"}
                                        </strong>
                                      }
                                    />
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n75"
                                      count={1}
                                      element={<span>{null}</span>}
                                    />
                                  </div>
                                }
                              />
                            )}
                            {!!attachments.length && (
                              <ProjectedElement
                                template="template.chat.chat-experience"
                                node="n76"
                                count={2}
                                element={
                                  <div aria-live="polite">
                                    {attachments.map((item) => (
                                      <ProjectedElement
                                        template="template.chat.chat-experience"
                                        node="n77"
                                        count={3}
                                        key={item.key}
                                        element={
                                          <div
                                            className={`chat-document ${item.status === "error" ? "document-error" : ""}`}
                                            key={item.key}
                                          >
                                            <ProjectedElement
                                              template="template.chat.chat-experience"
                                              node="n78"
                                              count={0}
                                              element={
                                                <FileText
                                                  size={18}
                                                  aria-hidden="true"
                                                />
                                              }
                                            />
                                            <ProjectedElement
                                              template="template.chat.chat-experience"
                                              node="n79"
                                              count={2}
                                              element={
                                                <div>
                                                  {item.attachment ? (
                                                    <ProjectedElement
                                                      template="template.chat.chat-experience"
                                                      node="n80"
                                                      count={1}
                                                      element={
                                                        <Link
                                                          href={`/artifacts/${item.attachment.id}`}
                                                        >
                                                          <ProjectedElement
                                                            template="template.chat.chat-experience"
                                                            node="n81"
                                                            count={1}
                                                            element={
                                                              <strong>
                                                                {item.name}
                                                              </strong>
                                                            }
                                                          />
                                                        </Link>
                                                      }
                                                    />
                                                  ) : (
                                                    <ProjectedElement
                                                      template="template.chat.chat-experience"
                                                      node="n82"
                                                      count={1}
                                                      element={
                                                        <strong>
                                                          {item.name}
                                                        </strong>
                                                      }
                                                    />
                                                  )}
                                                  <ProjectedElement
                                                    template="template.chat.chat-experience"
                                                    node="n83"
                                                    count={1}
                                                    element={
                                                      <span>
                                                        {item.status ===
                                                        "uploading"
                                                          ? "Uploading…"
                                                          : (item.error ??
                                                            (item.attachment
                                                              ?.extractionStatus ===
                                                            "empty"
                                                              ? item.attachment
                                                                  ?.visualCount
                                                                ? "Saved · Visual pages available"
                                                                : "Saved · No readable text found"
                                                              : item.attachment
                                                                    ?.extractionStatus ===
                                                                  "failed"
                                                                ? "Saved · Text extraction unavailable"
                                                                : item
                                                                      .attachment
                                                                      ?.extractionStatus ===
                                                                    "truncated"
                                                                  ? "Saved · Text preview shortened"
                                                                  : "Saved to artifacts and graph"))}
                                                      </span>
                                                    }
                                                  />
                                                </div>
                                              }
                                            />
                                            <ProjectedElement
                                              template="template.chat.chat-experience"
                                              node="n84"
                                              count={1}
                                              element={
                                                <button
                                                  type="button"
                                                  aria-label={`Remove ${item.name} from message`}
                                                  onClick={() => {
                                                    uploadRequests.current
                                                      .get(item.key)
                                                      ?.abort();
                                                    updateAttachments((items) =>
                                                      items.filter(
                                                        (entry) =>
                                                          entry.key !==
                                                          item.key,
                                                      ),
                                                    );
                                                  }}
                                                >
                                                  <ProjectedElement
                                                    template="template.chat.chat-experience"
                                                    node="n85"
                                                    count={0}
                                                    element={<X size={15} />}
                                                  />
                                                </button>
                                              }
                                            />
                                          </div>
                                        }
                                      />
                                    ))}
                                    <ProjectedElement
                                      template="template.chat.chat-experience"
                                      node="n86"
                                      count={1}
                                      element={<p>{null}</p>}
                                    />
                                  </div>
                                }
                              />
                            )}
                            <ProjectedElement
                              template="template.chat.chat-experience"
                              node="n87"
                              count={0}
                              element={
                                <input
                                  ref={fileInput}
                                  type="file"
                                  accept={documentAccept}
                                  multiple
                                  hidden
                                  disabled={
                                    attachmentControlsDisabled ||
                                    attachmentLimitReached
                                  }
                                  onChange={(event) => {
                                    const files = Array.from(
                                      event.target.files ?? [],
                                    );
                                    event.target.value = "";
                                    if (files.length)
                                      void uploadDocuments(files);
                                  }}
                                />
                              }
                            />
                            <ProjectedElement
                              template="template.chat.chat-experience"
                              node="n88"
                              count={0}
                              element={
                                <textarea
                                  ref={composerTextarea}
                                  aria-label={`Message ${assistantName}`}
                                  placeholder={
                                    listening
                                      ? "Listening…"
                                      : "Ask anything about your company…"
                                  }
                                  value={input}
                                  onChange={(e) => {
                                    inputHistory.current = null;
                                    setInput(e.target.value);
                                  }}
                                  onKeyDown={(e) => {
                                    if (
                                      (e.key === "ArrowUp" ||
                                        e.key === "ArrowDown") &&
                                      !e.nativeEvent.isComposing &&
                                      !e.altKey &&
                                      !e.ctrlKey &&
                                      !e.metaKey &&
                                      !e.shiftKey
                                    ) {
                                      const field = e.currentTarget;
                                      if (
                                        field.selectionStart !==
                                        field.selectionEnd
                                      )
                                        return;
                                      if (inputHistory.current?.shown !== input)
                                        inputHistory.current = null;
                                      let history = inputHistory.current;
                                      if (!history) {
                                        // Leave multiline cursor navigation intact until the first line.
                                        if (
                                          e.key !== "ArrowUp" ||
                                          input
                                            .slice(0, field.selectionStart)
                                            .includes("\n")
                                        )
                                          return;
                                        const entries = messages
                                          .filter(
                                            (message) =>
                                              message.role === "user" &&
                                              message.text.trim(),
                                          )
                                          .map((message) => message.text);
                                        if (!entries.length) return;
                                        history = {
                                          entries,
                                          index: entries.length,
                                          draft: input,
                                          shown: input,
                                        };
                                        inputHistory.current = history;
                                      }
                                      e.preventDefault();
                                      history.index = Math.max(
                                        0,
                                        Math.min(
                                          history.entries.length,
                                          history.index +
                                            (e.key === "ArrowUp" ? -1 : 1),
                                        ),
                                      );
                                      const next =
                                        history.index === history.entries.length
                                          ? history.draft
                                          : history.entries[history.index];
                                      history.shown = next;
                                      setInput(next);
                                      if (
                                        history.index === history.entries.length
                                      )
                                        inputHistory.current = null;
                                      requestAnimationFrame(() => {
                                        if (
                                          document.activeElement === field &&
                                          field.value === next
                                        )
                                          field.setSelectionRange(
                                            next.length,
                                            next.length,
                                          );
                                      });
                                      return;
                                    }
                                    if (
                                      e.key === "Enter" &&
                                      !e.shiftKey &&
                                      !e.nativeEvent.isComposing
                                    ) {
                                      e.preventDefault();
                                      const decision =
                                        resolveComposerSubmitAction({
                                          busy: busy || busyRef.current,
                                          draftText: input,
                                          hasAttachments:
                                            readyAttachments.length > 0,
                                        });
                                      if (
                                        decision.action === "defer_streaming"
                                      ) {
                                        setStreamingHint(true);
                                        return;
                                      }
                                      if (decision.action === "send") {
                                        send();
                                      }
                                    }
                                  }}
                                  rows={2}
                                />
                              }
                            />
                            <ProjectedElement
                              template="template.chat.chat-experience"
                              node="n89"
                              count={2}
                              element={
                                <div>
                                  <ProjectedElement
                                    template="template.chat.chat-experience"
                                    node="n90"
                                    count={3}
                                    element={
                                      <div>
                                        {walletClassification?.enabled &&
                                        walletClassification.classification !==
                                          "legacy" ? (
                                          <ProjectedElement
                                            template="template.chat.chat-experience"
                                            node="n91"
                                            count={0}
                                            element={
                                              <ContextClassificationBadge
                                                classification={
                                                  walletClassification.classification
                                                }
                                                referenceId={
                                                  walletClassification.referenceId
                                                }
                                              />
                                            }
                                          />
                                        ) : (
                                          <ProjectedElement
                                            template="template.chat.chat-experience"
                                            node="n92"
                                            count={2}
                                            element={
                                              <Link href="">
                                                <ProjectedElement
                                                  template="template.chat.chat-experience"
                                                  node="n93"
                                                  count={0}
                                                  element={
                                                    <GitBranch size={14} />
                                                  }
                                                />
                                                {walletClassification?.classification ===
                                                "legacy"
                                                  ? "Existing access"
                                                  : "Company context"}
                                              </Link>
                                            }
                                          />
                                        )}
                                        <ProjectedElement
                                          template="template.chat.chat-experience"
                                          node="n94"
                                          count={3}
                                          element={
                                            <select
                                              value={modelId ?? ""}
                                              disabled={
                                                busy || modelsLoading || loading
                                              }
                                              onChange={(event) =>
                                                selectModel(
                                                  event.target.value || null,
                                                )
                                              }
                                            >
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n95"
                                                count={1}
                                                element={
                                                  <option value="">
                                                    {modelsLoading
                                                      ? "Loading models…"
                                                      : "Select a configured model"}
                                                  </option>
                                                }
                                              />
                                              {modelUnavailable && (
                                                <ProjectedElement
                                                  template="template.chat.chat-experience"
                                                  node="n96"
                                                  count={1}
                                                  element={
                                                    <option value={modelId!}>
                                                      {null}
                                                    </option>
                                                  }
                                                />
                                              )}
                                              {models.map((model) => (
                                                <ProjectedElement
                                                  template="template.chat.chat-experience"
                                                  node="n97"
                                                  count={5}
                                                  key={model.id}
                                                  element={
                                                    <option
                                                      key={model.id}
                                                      value={model.id}
                                                    >
                                                      {providerCatalog.find(
                                                        (provider) =>
                                                          provider.id ===
                                                          model.provider,
                                                      )?.label ??
                                                        model.provider}
                                                      {null}
                                                      {null}
                                                      {model.model}
                                                      {model.isDefault
                                                        ? " (default)"
                                                        : ""}
                                                    </option>
                                                  }
                                                />
                                              ))}
                                            </select>
                                          }
                                        />
                                        <ProjectedElement
                                          template="template.chat.chat-experience"
                                          node="n98"
                                          count={1}
                                          element={
                                            <Link href="">
                                              {models.length
                                                ? "Manage"
                                                : "Add model"}
                                            </Link>
                                          }
                                        />
                                      </div>
                                    }
                                  />
                                  <ProjectedElement
                                    template="template.chat.chat-experience"
                                    node="n99"
                                    count={3}
                                    element={
                                      <div>
                                        <ProjectedElement
                                          template="template.chat.chat-experience"
                                          node="n100"
                                          count={1}
                                          element={
                                            <button
                                              type="button"
                                              disabled={
                                                attachmentControlsDisabled ||
                                                attachmentLimitReached
                                              }
                                              onClick={() =>
                                                fileInput.current?.click()
                                              }
                                            >
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n101"
                                                count={0}
                                                element={
                                                  <Paperclip size={18} />
                                                }
                                              />
                                            </button>
                                          }
                                        />
                                        <ProjectedElement
                                          template="template.chat.chat-experience"
                                          node="n102"
                                          count={1}
                                          element={
                                            <button
                                              type="button"
                                              className={`icon-button ${listening ? "active-mic" : ""}`}
                                              onClick={() => void voice()}
                                              disabled={
                                                voiceChecking ||
                                                voiceUnavailable
                                              }
                                              title={
                                                voiceUnavailable
                                                  ? "On-device microphone unavailable; type your request"
                                                  : "On-device microphone only; no cloud fallback"
                                              }
                                              aria-label={
                                                listening
                                                  ? "Stop listening"
                                                  : voiceChecking
                                                    ? "Checking on-device microphone"
                                                    : voiceUnavailable
                                                      ? "On-device microphone unavailable"
                                                      : "Use microphone"
                                              }
                                            >
                                              <ProjectedElement
                                                template="template.chat.chat-experience"
                                                node="n103"
                                                count={0}
                                                element={<Mic size={18} />}
                                              />
                                            </button>
                                          }
                                        />
                                        {busy ? (
                                          <ProjectedElement
                                            template="template.chat.chat-experience"
                                            node="n104"
                                            count={1}
                                            element={
                                              <button
                                                type="button"
                                                onClick={cancel}
                                              >
                                                <ProjectedElement
                                                  template="template.chat.chat-experience"
                                                  node="n105"
                                                  count={0}
                                                  element={<Square size={14} />}
                                                />
                                              </button>
                                            }
                                          />
                                        ) : (
                                          <ProjectedElement
                                            template="template.chat.chat-experience"
                                            node="n106"
                                            count={1}
                                            element={
                                              <button
                                                disabled={
                                                  (!input.trim() &&
                                                    !readyAttachments.length) ||
                                                  uploading ||
                                                  !!pendingRequests.length ||
                                                  !modelReady ||
                                                  loading
                                                }
                                              >
                                                <ProjectedElement
                                                  template="template.chat.chat-experience"
                                                  node="n107"
                                                  count={0}
                                                  element={
                                                    <ArrowUp size={20} />
                                                  }
                                                />
                                              </button>
                                            }
                                          />
                                        )}
                                      </div>
                                    }
                                  />
                                </div>
                              }
                            />
                          </form>
                        }
                      />
                      {busy && (streamingHint || Boolean(input.trim())) && (
                        <div
                          className="composer-streaming-hint"
                          role="status"
                          aria-live="polite"
                        >
                          <span>{STREAMING_COMPOSER_HINT}</span>
                        </div>
                      )}
                      {busy && currentId.current && (
                        <div className="workspace-steer">
                          <span>
                            You can send a new direction while the agent works.
                          </span>
                          <button
                            type="button"
                            disabled={!input.trim()}
                            onClick={() => void steer()}
                          >
                            Send direction
                          </button>
                        </div>
                      )}
                      <ProjectedElement
                        template="template.chat.chat-experience"
                        node="n108"
                        count={2}
                        element={
                          <div>
                            <ProjectedElement
                              template="template.chat.chat-experience"
                              node="n109"
                              count={2}
                              element={
                                <span>
                                  <ProjectedElement
                                    template="template.chat.chat-experience"
                                    node="n110"
                                    count={0}
                                    element={<ShieldCheck size={12} />}
                                  />
                                  {null}
                                </span>
                              }
                            />
                            <ProjectedElement
                              template="template.chat.chat-experience"
                              node="n111"
                              count={1}
                              element={<span>{null}</span>}
                            />
                          </div>
                        }
                      />
                    </div>
                  }
                />
              </section>
            }
          />
        </div>
      }
    />
  );
}
