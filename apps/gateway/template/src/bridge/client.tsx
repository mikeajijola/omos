// Workspace-editable client. Authority and request validation stay in the parent.
import { useSyncExternalStore } from "react";
import type { UIProjection } from "../lib/ui/contracts";
const initial = (globalThis as any).__OMOS_INITIAL__;
const channel: string = initial.channel;
const localFetch = globalThis.fetch.bind(globalThis);
let next = 0;
const calls = new Map<
  string,
  {
    resolve: (v: Response) => void;
    reject: (e: Error) => void;
    stream?: ReadableStreamDefaultController<Uint8Array>;
  }
>();
const subscribers = new Set<() => void>();
let route: string = initial.route || "/chat";
export const bootstrap = initial.bootstrap;
export const projection: UIProjection = initial.projection;
export function notify(type: string, data: unknown) {
  parent.postMessage({ channel, type, data }, "*");
}
export function hostFetch(
  input: RequestInfo | URL,
  options: RequestInit = {},
): Promise<Response> {
  const url = String(input);
  if (/^(?:data:|blob:)/.test(url)) return localFetch(input, options);
  if (!url.startsWith("/api/"))
    return Promise.reject(
      new Error(
        "Workspace requests must use the typed host bridge or local assets.",
      ),
    );
  const id = String(++next);
  return new Promise((resolve, reject) => {
    calls.set(id, { resolve, reject });
    notify("request", {
      id,
      url: String(input),
      method: options.method || "GET",
      body: options.body || null,
    });
    options.signal?.addEventListener(
      "abort",
      () => {
        notify("abort", { id });
        try {
          calls.get(id)?.stream?.close();
        } catch {}
        calls.delete(id);
        reject(new DOMException("Detached stream", "AbortError"));
      },
      { once: true },
    );
  });
}
addEventListener("message", (event) => {
  if (event.source !== parent || event.data?.channel !== channel) return;
  const { type, data } = event.data;
  if (type === "response") {
    const call = calls.get(data.id);
    if (!call) return;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        call.stream = controller;
      },
    });
    call.resolve(
      new Response(body, { status: data.status, headers: data.headers }),
    );
  } else if (type === "chunk")
    calls.get(data.id)?.stream?.enqueue(new TextEncoder().encode(data.text));
  else if (type === "end") {
    try {
      calls.get(data.id)?.stream?.close();
    } catch {}
    calls.delete(data.id);
  } else if (type === "route") {
    route = data.path;
    for (const f of subscribers) f();
    dispatchEvent(new Event("popstate"));
  } else if (type === "company-event")
    dispatchEvent(new CustomEvent("omos:host-event", { detail: data }));
  else if (type === "host-reconnected") {
    emitHostReconnected(data);
  }
});

export interface EventSourceLike {
  readyState: number;
  close?: () => void;
}

export interface HostReconnectGuardOptions {
  getEventSource?: () => EventSourceLike | null | undefined;
  reconnect?: (reason: "online" | "visibilitychange") => void;
  onReconnected?: (detail: { reason: "online" | "visibilitychange" }) => void;
  targetWindow?: {
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
    removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
    dispatchEvent?: (event: Event) => boolean;
    navigator?: { onLine?: boolean };
  };
  targetDocument?: {
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
    removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
    visibilityState?: string;
  };
}

const EVENT_SOURCE_CONNECTING = 0;
const EVENT_SOURCE_CLOSED = 2;
let lastHostReconnectedAt = 0;

function emitHostReconnected(
  detail: { reason?: string } = { reason: "online" },
  target: { dispatchEvent?: (event: Event) => boolean } | undefined = typeof window !==
  "undefined"
    ? window
    : (globalThis as any),
) {
  const now = Date.now();
  if (now - lastHostReconnectedAt < 250) return false;
  lastHostReconnectedAt = now;
  try {
    if (typeof target?.dispatchEvent === "function" && typeof CustomEvent === "function") {
      target.dispatchEvent(new CustomEvent("omos:host-reconnected", { detail }));
      return true;
    }
  } catch {}
  return false;
}

export function installHostEventReconnectGuard(
  options: HostReconnectGuardOptions = {},
): () => void {
  const win =
    options.targetWindow ??
    (typeof window !== "undefined" ? window : undefined);
  const doc =
    options.targetDocument ??
    (typeof document !== "undefined" ? document : undefined);
  if (!win || typeof win.addEventListener !== "function") return () => {};

  let sawOffline = false;
  let reconnecting = false;
  let cleanedUp = false;

  const dispatchReconnected = (reason: "online" | "visibilitychange") => {
    const detail = { reason };
    options.onReconnected?.(detail);
    try {
      if (
        typeof win.dispatchEvent === "function" &&
        typeof CustomEvent === "function"
      ) {
        win.dispatchEvent(new CustomEvent("omos:host-reconnected", { detail }));
      }
    } catch {}
  };

  const checkAndReconnect = (reason: "online" | "visibilitychange") => {
    if (cleanedUp || reconnecting) return false;
    if (win.navigator && win.navigator.onLine === false) return false;

    if (typeof options.getEventSource === "function") {
      const es = options.getEventSource();
      const readyState = es ? es.readyState : EVENT_SOURCE_CLOSED;
      const isClosed = !es || readyState === EVENT_SOURCE_CLOSED;
      const isConnecting =
        Boolean(es) && readyState === EVENT_SOURCE_CONNECTING;
      const returningFromOffline = sawOffline || reason === "online";

      if (
        !isClosed &&
        (!returningFromOffline || (isConnecting && !sawOffline))
      ) {
        return false;
      }
      sawOffline = false;
      reconnecting = true;
      try {
        options.reconnect?.(reason);
        dispatchReconnected(reason);
      } finally {
        reconnecting = false;
      }
      return true;
    }

    const returningFromOffline = sawOffline || reason === "online";
    if (!returningFromOffline) {
      options.reconnect?.(reason);
      return false;
    }
    sawOffline = false;
    reconnecting = true;
    try {
      options.reconnect?.(reason);
      dispatchReconnected(reason);
    } finally {
      reconnecting = false;
    }
    return true;
  };

  const handleOffline = () => {
    sawOffline = true;
  };
  const handleOnline = () => {
    checkAndReconnect("online");
  };
  const handleVisibilityChange = () => {
    if (!doc || doc.visibilityState === "visible") {
      checkAndReconnect("visibilitychange");
    }
  };

  win.addEventListener("offline", handleOffline);
  win.addEventListener("online", handleOnline);
  doc?.addEventListener("visibilitychange", handleVisibilityChange);

  return () => {
    if (cleanedUp) return;
    cleanedUp = true;
    win.removeEventListener("offline", handleOffline);
    win.removeEventListener("online", handleOnline);
    doc?.removeEventListener("visibilitychange", handleVisibilityChange);
  };
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  const disposeHostReconnect = installHostEventReconnectGuard({
    reconnect(reason) {
      notify("events.reconnect", {
        reason,
        sawOffline: reason === "online",
      });
    },
    onReconnected() {
      lastHostReconnectedAt = Date.now();
    },
  });
  window.addEventListener("pagehide", disposeHostReconnect, { once: true });
}
export function usePathname() {
  return useSyncExternalStore(
    (f) => {
      subscribers.add(f);
      return () => subscribers.delete(f);
    },
    () => route,
    () => route,
  );
}
export function navigate(path: string) {
  if (!path.startsWith("/") || path.startsWith("//")) return;
  route = path;
  notify("navigate", { path });
  for (const f of subscribers) f();
}
export function useRouter() {
  return { push: navigate, replace: navigate };
}
export function saveDraft(value: string) {
  notify("state", { draft: value });
}
export function draft() {
  return initial.state?.draft || "";
}
export function Link({ href, children, onClick, ...rest }: any) {
  return (
    <a
      {...rest}
      href={href}
      onClick={(event) => {
        event.preventDefault();
        onClick?.(event);
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}

export function activeSession() {
  return initial.state?.session || bootstrap.activeSession;
}
export function selectedModel() {
  return initial.state?.model;
}
export function saveModel(model: string | null | undefined) {
  notify("state", { model });
}

export function chatOpen() {
  return Boolean(initial.state?.chatOpen);
}
export function saveChatOpen(chatOpen: boolean) {
  notify("state", { chatOpen });
}
