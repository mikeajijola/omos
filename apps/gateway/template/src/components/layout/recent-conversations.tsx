"use client";
import { subscribeCompanyEvents } from "@/lib/company-stream/client";
import { companyFetch } from "@/lib/ui/company-fetch";
import { ProjectedElement } from "@/components/generative-ui/projected-element";

import { Link } from "../../bridge/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import type { GraphNode } from "@/lib/contracts";

export function shouldShowConversationInHistory(
  chat: GraphNode,
  activePath = "",
): boolean {
  if (!chat?.id) return false;
  if (chat.metadata?.turnCount !== 0) return true;
  if (chat.metadata?.active === true) return true;
  if (activePath && activePath.endsWith(`/${chat.id}`)) return true;
  const title = typeof chat.title === "string" ? chat.title.trim() : "";
  if (title && title !== "Conversation") return true;
  return false;
}

const MICRO_ACK_RE =
  /^(?:hi|hello|hey|hiya|yo|howdy|ok|okay|k|kk|yes|yep|yeah|yup|no|nope|nah|sure|thanks|thank\s+you|thx|ty|cheers|go|go\s+ahead|continue|proceed|do\s+it|done|done\s+it|all\s+done|great|nice|cool|awesome|perfect|sounds\s+good|looks\s+good|got\s+it|alright|right|fine|👍|👌|✅|\.+|!+|\?+)[!.?\s]*$/i;

const CLOSING_ACK_RE =
  /^(?:(?:ok(?:ay)?|great|thanks|thank\s+you|thx|ty|cheers|cool|nice|awesome|perfect|alright|fine|got\s+it|sounds\s+good|looks\s+good|all\s+good|all\s+set|all\s+done|done(?:\s+it)?)[,\s.!-]+)*(?:(?:save|do|change|add)\s+nothing\s+else|nothing\s+else(?:\s+(?:needed|required|for\s+now))?|that(?:'s|\s+is)\s+all(?:\s+for\s+now)?|no\s+(?:more|further)\s+(?:changes|questions|edits)|done\s+it|just\s+(?:reply|say|respond(?:\s+with)?)\s+(?:ok|okay|yes|done|acknowledged))(?:[,\s]+(?:and\s+)?(?:(?:just\s+)?(?:reply|say|respond(?:\s+with)?)\s+(?:ok|okay|yes|done|acknowledged)|thanks|thank\s+you|thx|ty|cheers|for\s+now|please))*[!.?\s]*$/i;

function isSubstantiveConversationTitle(title: string): boolean {
  const clean = title.trim();
  if (!clean || clean === "Conversation") return false;
  if (MICRO_ACK_RE.test(clean) || CLOSING_ACK_RE.test(clean)) return false;
  return clean.length >= 2;
}

export const RECENT_CONVERSATIONS_TTL_MS = 10_000;

export function resolveSidebarRenameInputChange({
  nextTitle,
  originalTitle,
  currentAutomatic,
}: {
  nextTitle: string;
  originalTitle: string;
  currentAutomatic: boolean;
}): { title: string; automatic: boolean } {
  const trimmedNext = nextTitle.trim();
  const trimmedOriginal = originalTitle.trim();
  const editedCustomTitle = Boolean(
    trimmedNext && trimmedNext !== trimmedOriginal,
  );
  return {
    title: nextTitle,
    automatic: editedCustomTitle ? false : currentAutomatic,
  };
}

type ConversationsFetcher = (
  input: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

let cachedConversations: { items: GraphNode[]; fetchedAt: number } | null = null;
let inflightConversationsPromise: Promise<GraphNode[] | null> | null = null;

export function getCachedRecentConversations(): {
  items: GraphNode[];
  fetchedAt: number;
} | null {
  return cachedConversations;
}

export function invalidateRecentConversationsCache(): void {
  cachedConversations = null;
  inflightConversationsPromise = null;
}

export function updateRecentConversationsCache(
  items: GraphNode[],
  now = Date.now(),
): void {
  cachedConversations = { items, fetchedAt: now };
}

export async function fetchRecentConversations({
  force = false,
  now,
  ttlMs = RECENT_CONVERSATIONS_TTL_MS,
  fetcher = companyFetch,
}: {
  force?: boolean;
  now?: number;
  ttlMs?: number;
  fetcher?: ConversationsFetcher;
} = {}): Promise<GraphNode[] | null> {
  const checkNow = typeof now === "number" ? now : Date.now();
  if (
    !force &&
    cachedConversations &&
    checkNow - cachedConversations.fetchedAt < ttlMs
  ) {
    return cachedConversations.items;
  }
  if (!force && inflightConversationsPromise) {
    return inflightConversationsPromise;
  }
  if (force) {
    cachedConversations = null;
  }
  const request = (async (): Promise<GraphNode[] | null> => {
    const response = await fetcher("/api/conversations", {
      cache: "no-store",
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { conversations?: GraphNode[] };
    const items = Array.isArray(data?.conversations) ? data.conversations : [];
    const fetchedAt = typeof now === "number" ? now : Date.now();
    cachedConversations = { items, fetchedAt };
    return items;
  })();
  inflightConversationsPromise = request;
  try {
    return await request;
  } finally {
    if (inflightConversationsPromise === request) {
      inflightConversationsPromise = null;
    }
  }
}

type ConversationUpdateDetail = {
  conversationId?: string;
  title?: string;
  active?: boolean;
};

export function RecentConversations({ path }: { path: string }) {
  const [chats, setChats] = useState<GraphNode[]>(
    () => cachedConversations?.items ?? [],
  );
  const [editing, setEditing] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [originalTitle, setOriginalTitle] = useState("");
  const [automatic, setAutomatic] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const optimistic = useRef(new Map<string, { node: GraphNode; at: number }>());

  const mergeWithOptimistic = useCallback((serverChats: GraphNode[]) => {
    const now = Date.now();
    for (const [id, entry] of optimistic.current.entries()) {
      if (now - entry.at > 60_000) optimistic.current.delete(id);
    }
    const byId = new Map<string, GraphNode>();
    for (const chat of serverChats) {
      const pending = optimistic.current.get(chat.id);
      if (pending) {
        const serverTitle =
          typeof chat.title === "string" && chat.title.trim()
            ? chat.title.trim()
            : "";
        const pendingTitle =
          typeof pending.node.title === "string" && pending.node.title.trim()
            ? pending.node.title.trim()
            : "";
        const isManual = chat.metadata?.titleMode === "manual";
        const serverHasSubstantive = isSubstantiveConversationTitle(serverTitle);
        const pendingHasSubstantive = isSubstantiveConversationTitle(pendingTitle);
        // Preserve established manual or opening substantive titles rather than
        // letting a follow-up turn overwrite the sidebar name.
        const betterTitle = isManual
          ? serverTitle || pendingTitle || "Conversation"
          : serverHasSubstantive
            ? serverTitle
            : pendingHasSubstantive
              ? pendingTitle
              : serverTitle || pendingTitle || "Conversation";
        const serverCount = Number(chat.metadata?.turnCount ?? 0);
        const pendingCount = Number(pending.node.metadata?.turnCount ?? 1);
        byId.set(chat.id, {
          ...chat,
          title: betterTitle,
          metadata: {
            ...chat.metadata,
            turnCount: Math.max(serverCount, pendingCount),
            ...(pending.node.metadata?.active ? { active: true } : {}),
          },
        });
      } else {
        byId.set(chat.id, chat);
      }
    }
    for (const [id, entry] of optimistic.current.entries()) {
      if (!byId.has(id)) {
        byId.set(id, entry.node);
      }
    }
    return [...byId.values()].sort((a, b) =>
      String(b.updatedAt || b.createdAt || "").localeCompare(
        String(a.updatedAt || a.createdAt || ""),
      ),
    );
  }, []);

  const refresh = useCallback(
    async (force = false) => {
      if (document.visibilityState === "hidden" && !force) return;
      const current = ++generation.current;
      try {
        const items = await fetchRecentConversations({ force });
        if (!items) return;
        if (current === generation.current) {
          setChats(mergeWithOptimistic(items));
        }
      } catch {
        // Sidebar refreshes never interrupt the active conversation.
      }
    },
    [mergeWithOptimistic],
  );
  useEffect(() => {
    const activeChatId = /^\/chat\/([^/?#]+)$/.exec(path)?.[1] ?? null;
    const isNewChatRoute = Boolean(
      activeChatId &&
        (!cachedConversations ||
          !cachedConversations.items.some((chat) => chat.id === activeChatId)),
    );
    void refresh(isNewChatRoute);
    const unsubscribe = subscribeCompanyEvents(
      ["activity", "authority"],
      (notification) => {
        if (notification.type === "revoked") {
          generation.current++;
          optimistic.current.clear();
          invalidateRecentConversationsCache();
          setChats([]);
          setEditing(null);
        } else void refresh(false);
      },
    );
    const update = (event?: Event) => {
      const detail = (event as CustomEvent<ConversationUpdateDetail> | undefined)
        ?.detail;
      if (detail?.conversationId) {
        const id = detail.conversationId;
        const nowIso = new Date().toISOString();
        const existingOpt = optimistic.current.get(id)?.node;
        const rawTitle =
          typeof detail.title === "string" && detail.title.trim()
            ? detail.title.trim()
            : "";
        const isSubstantive = isSubstantiveConversationTitle(rawTitle);
        const existingOptSubstantive =
          existingOpt?.title && isSubstantiveConversationTitle(existingOpt.title)
            ? existingOpt.title
            : "";
        const cleanTitle = existingOptSubstantive
          ? existingOptSubstantive
          : isSubstantive
            ? rawTitle
            : !existingOpt?.title || existingOpt.title === "Conversation"
              ? rawTitle
              : "";
        const nextNode: GraphNode = {
          id,
          organisationId: existingOpt?.organisationId ?? "",
          kind: "conversation",
          title:
            cleanTitle ||
            existingOpt?.title ||
            "Conversation",
          source: existingOpt?.source ?? "omos",
          visibilityScope: existingOpt?.visibilityScope ?? "workspace",
          createdAt: existingOpt?.createdAt || nowIso,
          updatedAt: nowIso,
          metadata: {
            titleMode: "auto",
            turnCount: Math.max(Number(existingOpt?.metadata?.turnCount ?? 0), 1),
            ...(detail.active !== false ? { active: true } : {}),
          },
          content: existingOpt?.content ?? {},
        };
        if (detail.active === false) {
          optimistic.current.delete(id);
        } else {
          optimistic.current.set(id, { node: nextNode, at: Date.now() });
        }
        setChats((prev) => {
          const existing = prev.find((c) => c.id === id);
          const isManual = existing?.metadata?.titleMode === "manual";
          const existingNonGeneric =
            existing?.title && existing.title !== "Conversation"
              ? existing.title
              : "";
          const existingSubstantive =
            existing?.title && isSubstantiveConversationTitle(existing.title)
              ? existing.title
              : "";
          const nextTitle = isManual
            ? existingNonGeneric || nextNode.title
            : existingSubstantive
              ? existingSubstantive
              : isSubstantive
                ? rawTitle
                : existingNonGeneric || rawTitle || "Conversation";
          const mergedNode: GraphNode = existing
            ? {
                ...existing,
                title: nextTitle,
                updatedAt: nowIso,
                metadata: {
                  ...existing.metadata,
                  turnCount: Math.max(
                    Number(existing.metadata?.turnCount ?? 0),
                    1,
                  ),
                  ...(detail.active !== false ? { active: true } : { active: false }),
                },
              }
            : nextNode;
          return [mergedNode, ...prev.filter((c) => c.id !== id)];
        });
      }
      invalidateRecentConversationsCache();
      void refresh(true);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void refresh(false);
      }
    };
    window.addEventListener("omniseed:conversations-updated", update);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      generation.current++;
      unsubscribe();
      window.removeEventListener("omniseed:conversations-updated", update);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [path, refresh]);

  async function save(id: string) {
    if (saving) return;
    if (!automatic && !title.trim()) return;
    setSaving(true);
    setError("");
    try {
      const response = await companyFetch(
        `/api/conversations/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: title.trim(),
            titleMode: automatic ? "auto" : "manual",
          }),
        },
      );
      const data = await response.json();
      if (!response.ok)
        throw new Error(data.error ?? "Could not rename conversation");
      generation.current++;
      optimistic.current.delete(id);
      setChats((items) => {
        const nextItems = items.map((chat) =>
          chat.id === id ? data.conversation : chat,
        );
        updateRecentConversationsCache(nextItems);
        return nextItems;
      });
      setEditing(null);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not rename conversation",
      );
    } finally {
      setSaving(false);
    }
  }

  const recentChats = chats.filter((chat) =>
    shouldShowConversationInHistory(chat, path),
  );

  return (
    <ProjectedElement
      template="template.layout.recent-conversations"
      node="n0"
      count={2}
      element={
        <div>
          {recentChats.slice(0, 6).map((chat) => (
            <ProjectedElement
              template="template.layout.recent-conversations"
              node="n1"
              count={2}
              key={chat.id}
              element={
                <div key={chat.id}>
                  <ProjectedElement
                    template="template.layout.recent-conversations"
                    node="n2"
                    count={2}
                    element={
                      <div>
                        <ProjectedElement
                          template="template.layout.recent-conversations"
                          node="n3"
                          count={1}
                          element={
                            <Link
                              className={
                                path.endsWith(chat.id) ? "selected" : ""
                              }
                              href={`/chat/${chat.id}`}
                              title={chat.title ?? "Conversation"}
                            >
                              {chat.title || "Conversation"}
                            </Link>
                          }
                        />
                        <ProjectedElement
                          template="template.layout.recent-conversations"
                          node="n4"
                          count={1}
                          element={
                            <button
                              type="button"
                              className="chat-rename-button"
                              aria-label="Rename conversation"
                              title={`Rename ${chat.title || "conversation"}`}
                              onClick={() => {
                                const initialTitle = chat.title ?? "";
                                setEditing(chat.id);
                                setTitle(initialTitle);
                                setOriginalTitle(initialTitle);
                                setAutomatic(
                                  chat.metadata.titleMode !== "manual",
                                );
                                setError("");
                              }}
                            >
                              <ProjectedElement
                                template="template.layout.recent-conversations"
                                node="n5"
                                count={0}
                                element={<Pencil size={13} />}
                              />
                            </button>
                          }
                        />
                      </div>
                    }
                  />
                  {editing === chat.id && (
                    <ProjectedElement
                      template="template.layout.recent-conversations"
                      node="n6"
                      count={6}
                      element={
                        <form
                          onSubmit={(event) => {
                            event.preventDefault();
                            void save(chat.id);
                          }}
                        >
                          <ProjectedElement
                            template="template.layout.recent-conversations"
                            node="n7"
                            count={1}
                            element={
                              <label htmlFor={`title-${chat.id}`}>{null}</label>
                            }
                          />
                          <ProjectedElement
                            template="template.layout.recent-conversations"
                            node="n8"
                            count={0}
                            element={
                              <input
                                id={`title-${chat.id}`}
                                value={title}
                                maxLength={120}
                                autoFocus
                                disabled={saving}
                                onChange={(event) => {
                                  const next = resolveSidebarRenameInputChange({
                                    nextTitle: event.target.value,
                                    originalTitle,
                                    currentAutomatic: automatic,
                                  });
                                  setTitle(next.title);
                                  setAutomatic(next.automatic);
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === "Escape" && !saving) {
                                    event.preventDefault();
                                    setEditing(null);
                                    setError("");
                                  }
                                }}
                              />
                            }
                          />
                          <ProjectedElement
                            template="template.layout.recent-conversations"
                            node="n9"
                            count={2}
                            element={
                              <label>
                                <ProjectedElement
                                  template="template.layout.recent-conversations"
                                  node="n10"
                                  count={1}
                                  element={<span>{null}</span>}
                                />
                                <ProjectedElement
                                  template="template.layout.recent-conversations"
                                  node="n11"
                                  count={0}
                                  element={
                                    <input
                                      type="checkbox"
                                      role="switch"
                                      checked={automatic}
                                      disabled={saving}
                                      aria-describedby={`title-help-${chat.id}`}
                                      onChange={(event) =>
                                        setAutomatic(event.target.checked)
                                      }
                                    />
                                  }
                                />
                              </label>
                            }
                          />
                          <ProjectedElement
                            template="template.layout.recent-conversations"
                            node="n12"
                            count={1}
                            element={
                              <p id={`title-help-${chat.id}`}>
                                {automatic
                                  ? "On: the name is derived automatically from your conversation topic."
                                  : "Off: this name stays until you change it."}
                              </p>
                            }
                          />
                          <ProjectedElement
                            template="template.layout.recent-conversations"
                            node="n13"
                            count={2}
                            element={
                              <div>
                                <ProjectedElement
                                  template="template.layout.recent-conversations"
                                  node="n14"
                                  count={1}
                                  element={
                                    <button
                                      type="submit"
                                      disabled={
                                        saving || (!automatic && !title.trim())
                                      }
                                    >
                                      {saving ? "Saving…" : "Save name"}
                                    </button>
                                  }
                                />
                                <ProjectedElement
                                  template="template.layout.recent-conversations"
                                  node="n15"
                                  count={1}
                                  element={
                                    <button
                                      type="button"
                                      disabled={saving}
                                      onClick={() => setEditing(null)}
                                    >
                                      {null}
                                    </button>
                                  }
                                />
                              </div>
                            }
                          />
                          {error && (
                            <ProjectedElement
                              template="template.layout.recent-conversations"
                              node="n16"
                              count={1}
                              element={<p role="alert">{error}</p>}
                            />
                          )}
                        </form>
                      }
                    />
                  )}
                </div>
              }
            />
          ))}
          {!recentChats.length && (
            <ProjectedElement
              template="template.layout.recent-conversations"
              node="n17"
              count={1}
              element={<p>{null}</p>}
            />
          )}
        </div>
      }
    />
  );
}
