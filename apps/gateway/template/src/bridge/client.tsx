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
});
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
