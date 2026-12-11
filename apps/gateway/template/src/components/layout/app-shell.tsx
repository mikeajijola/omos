"use client";
import { companyFetch } from "@/lib/ui/company-fetch";
import { ProjectedElement } from "@/components/generative-ui/projected-element";

import {
  Link,
  notify,
  chatOpen as initialChatOpen,
  saveChatOpen,
} from "../../bridge/client";
import {
  UIProjectionProvider,
  UIProjectionNotice,
  useUIProjection,
} from "./ui-projection-context";
import { resolveUIRoute, type UIRecord } from "@/lib/ui/contracts";
import {
  NavigationProvider,
  NavigationActivity,
  NavigationSyncNotice,
  useNavigationLabels,
} from "./navigation-context";
import { ChatExperience } from "@/components/chat/chat-experience";
import { OnboardingBanner } from "@/components/native/onboarding-banner";
import "./global-chat.css";
import { OrganisationTimeProvider } from "./time-context";
import { RecentConversations } from "./recent-conversations";
import {
  usePathname,
  useRouter,
  navigate,
  activeSession,
  bootstrap,
} from "../../bridge/client";
import { createContext, useContext, useEffect, useState, useRef } from "react";
import {
  Box,
  CalendarDays,
  FileCheck2,
  Globe,
  Layers3,
  MessageSquare,
  Plus,
  ShieldCheck,
  Sun,
  Moon,
  Menu,
  Leaf,
  X,
  Maximize2,
} from "lucide-react";
import type { SessionIdentity } from "@/lib/contracts";
import { resolveBrandLogoSrc, useBranding } from "../../lib/ui/branding";
import { setBrowserOverlayOpen } from "../../lib/ui/browser-surface-guard";
const IdentityContext = createContext<SessionIdentity | null>(null);
export const useSessionIdentity = () => useContext(IdentityContext);
export function EveOrb({
  size = "small",
  state = "idle",
}: {
  size?: "small" | "large";
  state?: string;
}) {
  const brandSnapshot = useBranding();
  const liveAssistantName =
    brandSnapshot.branding.assistantName ||
    (bootstrap as any)?.assistantName ||
    "OmniSeed";
  return (
    <ProjectedElement
      template="template.layout.app-shell"
      node="n0"
      count={1}
      element={
        <span
          aria-label={`${liveAssistantName} ${state}`}
          className={`eve-orb orb-${size} orb-${state}`}
        >
          <ProjectedElement
            template="template.layout.app-shell"
            node="n1"
            count={0}
            element={<span />}
          />
        </span>
      }
    />
  );
}
export function AppShell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  if (
    path === "/wallet" ||
    path === "/wallet/" ||
    ["/login", "/setup", "/sign-in/setup", "/sign-in/phone"].some(
      (route) => path === route || path.startsWith(`${route}/`),
    )
  )
    return children;
  return (
    <UIProjectionProvider>
      <NavigationProvider>
        <WorkspaceShell>{children}</WorkspaceShell>
      </NavigationProvider>
    </UIProjectionProvider>
  );
}
function WorkspaceShell({ children }: { children: React.ReactNode }) {
  const brandSnapshot = useBranding();
  const brandLogoSrc = resolveBrandLogoSrc(brandSnapshot);
  const liveAssistantName =
    brandSnapshot.branding.assistantName ||
    (bootstrap as any)?.assistantName ||
    "OmniSeed";
  const labels = useNavigationLabels();
  const { projection, error: projectionError } = useUIProjection();
  const definitions = projection?.records.map((record) => record.value) ?? [];
  const shell = definitions.find((record) => record.type === "shell");
  const [session, setSession] = useState<SessionIdentity | null>(
    () => (bootstrap as any)?.session ?? null,
  );
  useEffect(() => {
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      companyFetch("/api/session")
        .then((r) => (r.ok ? r.json() : null))
        .then((value) => {
          if (current === generation) setSession(value);
        })
        .catch(() => {});
    };
    const visible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    refresh();
    addEventListener("omniseed:profile-updated", refresh);
    document.addEventListener("visibilitychange", visible);
    return () => {
      generation++;
      removeEventListener("omniseed:profile-updated", refresh);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
  const rawPath = usePathname();
  const path = rawPath.split("?")[0] || "/";
  const router = useRouter();
  const route = resolveUIRoute(definitions, path);
  const containsChat = (id: string): boolean => {
    const record = definitions.find((record) => record.id === id);
    return record?.type === "component"
      ? record.renderer === "chat"
      : record?.type === "layout" && record.children.some(containsChat);
  };
  const fullChat =
    route?.route.type === "page" && containsChat(route.route.root);
  const chatPages = definitions.filter(
    (record): record is Extract<UIRecord, { type: "page" }> =>
      record.type === "page" && containsChat(record.root),
  );
  const chatIndex =
    chatPages.find((record) => !record.path.includes(":"))?.path ?? "/";
  const chatDetail = chatPages.find((record) =>
    record.path.includes(":id"),
  )?.path;
  const conversationPath = (id: string) =>
    chatDetail?.replace(":id", encodeURIComponent(id)) ?? chatIndex;
  const routeConversation = fullChat ? route?.params.id : undefined;
  const [chatOpen, setChatOpen] = useState(initialChatOpen);
  useEffect(() => saveChatOpen(chatOpen), [chatOpen]);
  const [selectedConversation, setSelectedConversation] = useState<
    string | undefined
  >(() =>
    routeConversation ? decodeURIComponent(routeConversation) : activeSession(),
  );
  const knownConversation = useRef(selectedConversation);
  const routeRef = useRef(path);
  routeRef.current = path;
  const orbButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!routeConversation) return;
    const id = decodeURIComponent(routeConversation);
    if (id !== knownConversation.current) {
      knownConversation.current = id;
      setSelectedConversation(id);
    }
  }, [routeConversation]);
  function conversationChanged(id: string) {
    knownConversation.current = id;
    const current = resolveUIRoute(definitions, routeRef.current);
    if (current?.route.type === "page" && containsChat(current.route.root))
      navigate(conversationPath(id));
  }
  useEffect(() => {
    function openChat() {
      setChatOpen(true);
    }
    function prefillChat(event: Event) {
      const detail = (event as CustomEvent<{ newConversation?: boolean }>)
        .detail;
      if (detail?.newConversation !== false) {
        knownConversation.current = undefined;
        setSelectedConversation(undefined);
      }
      setChatOpen(false);
      navigate("/chat");
    }
    window.addEventListener("omniseed:open-global-chat", openChat);
    window.addEventListener("omniseed:prefill-chat", prefillChat);
    return () => {
      window.removeEventListener("omniseed:open-global-chat", openChat);
      window.removeEventListener("omniseed:prefill-chat", prefillChat);
    };
  }, []);
  useEffect(() => {
    if (chatOpen && !fullChat)
      document
        .querySelector<HTMLTextAreaElement>(
          "#global-chat textarea",
        )
        ?.focus();
  }, [chatOpen, fullChat]);
  useEffect(() => {
    let pending = 0;
    const update = () => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(() => {
        const rects = Array.from(
          document.querySelectorAll<HTMLElement>("[data-browser-overlay]"),
        )
          .filter((node) => node.getClientRects().length)
          .map((node) => {
            const r = node.getBoundingClientRect();
            const radius =
              node.dataset.browserOverlay === "orb"
                ? Math.min(r.width, r.height) / 2
                : parseFloat(getComputedStyle(node).borderTopLeftRadius) || 0;
            return { x: r.x, y: r.y, width: r.width, height: r.height, radius };
          });
        notify("browser.overlays", { rects });
      });
    };
    const observer = new ResizeObserver(update);
    document
      .querySelectorAll("[data-browser-overlay]")
      .forEach((node) => observer.observe(node));
    addEventListener("resize", update);
    addEventListener("scroll", update, true);
    update();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(pending);
      removeEventListener("resize", update);
      removeEventListener("scroll", update, true);
    };
  }, [chatOpen, fullChat, path, session, shell?.chatEnabled]);
  function closeChat() {
    setChatOpen(false);
    orbButton.current?.focus();
  }
  const [open, setOpen] = useState(false);
  const [dark, setDark] = useState(false);
  const popupChatOpen = Boolean(chatOpen && !fullChat);
  useEffect(() => {
    setBrowserOverlayOpen("mobile-nav", open);
    return () => setBrowserOverlayOpen("mobile-nav", false);
  }, [open]);
  useEffect(() => {
    setBrowserOverlayOpen("global-chat", popupChatOpen);
    return () => setBrowserOverlayOpen("global-chat", false);
  }, [popupChatOpen]);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);
  useEffect(() => {
    const saved = localStorage.getItem("omniseed-theme") === "dark";
    setDark(saved);
    document.documentElement.classList.toggle("dark", saved);
  }, []);
  useEffect(() => {
    setOpen(false);
  }, [path]);
  function theme() {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    localStorage.setItem("omniseed-theme", next ? "dark" : "light");
  }
  const icons = {
    chat: MessageSquare,
    browser: Globe,
    work: Layers3,
    calendar: CalendarDays,
    artifacts: Box,
    contracts: FileCheck2,
    context: FileCheck2,
    admin: ShieldCheck,
    settings: ShieldCheck,
  };
  const navigation = definitions
    .filter((record) => record.type === "navigation")
    .filter((record) => record.itemId !== "admin")
    .sort((a, b) => a.order - b.order);
  const nav = navigation
    .filter((record) => record.group === "primary")
    .map((record) => ({
      id: record.itemId,
      recordId: record.id,
      href: record.href,
      label: record.label || labels[record.itemId],
      icon: icons[record.icon] || FileCheck2,
    }));
  const brandTitle =
    brandSnapshot.branding.companyName &&
    brandSnapshot.branding.companyName !== "OmniSeed"
      ? brandSnapshot.branding.companyName
      : shell?.brand || "OmniSeed";
  if (!shell || projectionError)
    return (
      <ProjectedElement
        template="template.layout.app-shell"
        node="n2"
        count={0}
        element={<UIProjectionNotice />}
      />
    );
  return (
    <ProjectedElement
      template="template.layout.app-shell"
      node="n3"
      count={1}
      element={
        <OrganisationTimeProvider>
          <ProjectedElement
            template="template.layout.app-shell"
            node="n4"
            count={1}
            element={
              <IdentityContext.Provider value={session}>
                <ProjectedElement
                  template="template.layout.app-shell"
                  node="n5"
                  count={5}
                  element={
                    <div data-route={path}>
                      <header className="mobile-topbar">
                        <ProjectedElement
                          template="template.layout.app-shell"
                          node="n6"
                          count={1}
                          element={
                            <button
                              type="button"
                              aria-expanded={open}
                              onClick={() => setOpen(!open)}
                            >
                              <ProjectedElement
                                template="template.layout.app-shell"
                                node="n7"
                                count={0}
                                element={<Menu size={20} />}
                              />
                            </button>
                          }
                        />
                        <Link
                          href="/"
                          className="mobile-topbar-brand"
                          onClick={() => setOpen(false)}
                        >
                          <span className="mobile-topbar-logo">
                            {brandLogoSrc ? (
                              <img
                                src={brandLogoSrc}
                                alt={brandTitle}
                                className="mobile-topbar-logo-img"
                              />
                            ) : (
                              <Leaf size={16} />
                            )}
                          </span>
                          <span className="mobile-topbar-title">
                            {brandTitle}
                          </span>
                        </Link>
                      </header>
                      {open && (
                        <ProjectedElement
                          template="template.layout.app-shell"
                          node="n8"
                          count={0}
                          element={<button onClick={() => setOpen(false)} />}
                        />
                      )}
                      <ProjectedElement
                        template="template.layout.app-shell"
                        node="n9"
                        count={3}
                        element={
                          <aside className={`sidebar ${open ? "is-open" : ""}`}>
                            <ProjectedElement
                              template="template.layout.app-shell"
                              node="n10"
                              count={2}
                              element={
                                <Link href="">
                                  <ProjectedElement
                                    template="template.layout.app-shell"
                                    node="n11"
                                    count={1}
                                    element={
                                      <span>
                                        <ProjectedElement
                                          template="template.layout.app-shell"
                                          node="n12"
                                          count={0}
                                          element={
                                            brandLogoSrc ? (
                                              <img
                                                src={brandLogoSrc}
                                                alt={brandSnapshot.branding.companyName}
                                                className="brand-logo-img"
                                              />
                                            ) : (
                                              <Leaf size={20} />
                                            )
                                          }
                                        />
                                      </span>
                                    }
                                  />
                                  <ProjectedElement
                                    template="template.layout.app-shell"
                                    node="n13"
                                    count={1}
                                    element={<span>{brandTitle}</span>}
                                  />
                                </Link>
                              }
                            />
                            <ProjectedElement
                              template="template.layout.app-shell"
                              node="n65"
                              count={3}
                              element={
                                <div>
                                  <ProjectedElement
                                    template="template.layout.app-shell"
                                    node="n24"
                                    count={1}
                                    element={
                                      <nav>
                                        {nav.map(
                                          ({
                                            id,
                                            recordId,
                                            href,
                                            label,
                                            icon: Icon,
                                          }) => (
                                            <ProjectedElement
                                              template="template.layout.app-shell"
                                              node="n25"
                                              count={2}
                                              key={href}
                                              element={
                                                <div key={href}>
                                                  <ProjectedElement
                                                    template="template.layout.app-shell"
                                                    node="n26"
                                                    count={3}
                                                    element={
                                                      <Link
                                                        data-ui-record={
                                                          recordId
                                                        }
                                                        href={href}
                                                        aria-label={label}
                                                        className={
                                                          path.startsWith(
                                                            href,
                                                          ) ||
                                                          (href ===
                                                            "/contracts" &&
                                                            path.startsWith(
                                                              "/context",
                                                            )) ||
                                                          (href === "/chat" &&
                                                            path === "/")
                                                            ? "active"
                                                            : ""
                                                        }
                                                      >
                                                        <ProjectedElement
                                                          template="template.layout.app-shell"
                                                          node="n27"
                                                          count={0}
                                                          element={
                                                            <Icon size={17} />
                                                          }
                                                        />
                                                        <ProjectedElement
                                                          template="template.layout.app-shell"
                                                          node="n28"
                                                          count={1}
                                                          element={
                                                            <span title={label}>
                                                              {label}
                                                            </span>
                                                          }
                                                        />
                                                        {href === "/chat" && (
                                                          <ProjectedElement
                                                            template="template.layout.app-shell"
                                                            node="n29"
                                                            count={0}
                                                            element={<span />}
                                                          />
                                                        )}
                                                      </Link>
                                                    }
                                                  />
                                                  <ProjectedElement
                                                    template="template.layout.app-shell"
                                                    node="n30"
                                                    count={0}
                                                    element={
                                                      <NavigationActivity
                                                        itemId={id}
                                                        showCheckStatus={false}
                                                      />
                                                    }
                                                  />
                                                </div>
                                              }
                                            />
                                          ),
                                        )}
                                      </nav>
                                    }
                                  />
                                  <ProjectedElement
                                    template="template.layout.app-shell"
                                    node="n20"
                                    count={2}
                                    element={
                                      <Link
                                        href=""
                                        onClick={() => {
                                          // An explicit new conversation is the only action that resets global chat.
                                          knownConversation.current = undefined;
                                          setSelectedConversation(undefined);
                                          window.dispatchEvent(
                                            new Event(
                                              "omniseed:new-global-conversation",
                                            ),
                                          );
                                        }}
                                      >
                                        <ProjectedElement
                                          template="template.layout.app-shell"
                                          node="n21"
                                          count={0}
                                          element={<Plus size={17} />}
                                        />
                                        {null}
                                      </Link>
                                    }
                                  />
                                  {shell.recentConversations && (
                                    <ProjectedElement
                                      template="template.layout.app-shell"
                                      node="n31"
                                      count={2}
                                      element={
                                        <>
                                          <ProjectedElement
                                            template="template.layout.app-shell"
                                            node="n32"
                                            count={1}
                                            element={<div>{null}</div>}
                                          />
                                          <ProjectedElement
                                            template="template.layout.app-shell"
                                            node="n33"
                                            count={0}
                                            element={
                                              <RecentConversations
                                                path={path}
                                              />
                                            }
                                          />
                                        </>
                                      }
                                    />
                                  )}
                                </div>
                              }
                            />
                            <ProjectedElement
                              template="template.layout.app-shell"
                              node="n34"
                              count={4}
                              element={
                                <div>
                                  <ProjectedElement
                                    template="template.layout.app-shell"
                                    node="n35"
                                    count={0}
                                    element={<NavigationSyncNotice />}
                                  />
                                  {navigation
                                    .filter(
                                      (record) => record.group === "utility",
                                    )
                                    .map((record) => {
                                      const Icon = icons[record.icon],
                                        label = labels[record.itemId];
                                      return (
                                        <ProjectedElement
                                          template="template.layout.app-shell"
                                          node="n36"
                                          count={2}
                                          key={record.id}
                                          element={
                                            <div key={record.id}>
                                              <ProjectedElement
                                                template="template.layout.app-shell"
                                                node="n37"
                                                count={2}
                                                element={
                                                  <Link
                                                    data-ui-record={record.id}
                                                    className={`sidebar-utility ${path.startsWith(record.href) ? "active" : ""}`}
                                                    href={record.href}
                                                    aria-label={label}
                                                  >
                                                    <ProjectedElement
                                                      template="template.layout.app-shell"
                                                      node="n38"
                                                      count={0}
                                                      element={
                                                        <Icon size={17} />
                                                      }
                                                    />
                                                    <ProjectedElement
                                                      template="template.layout.app-shell"
                                                      node="n39"
                                                      count={1}
                                                      element={
                                                        <span title={label}>
                                                          {label}
                                                        </span>
                                                      }
                                                    />
                                                  </Link>
                                                }
                                              />
                                              <ProjectedElement
                                                template="template.layout.app-shell"
                                                node="n40"
                                                count={0}
                                                element={
                                                  <NavigationActivity
                                                    itemId={record.itemId}
                                                    showCheckStatus={false}
                                                  />
                                                }
                                              />
                                            </div>
                                          }
                                        />
                                      );
                                    })}
                                  <ProjectedElement
                                    template="template.layout.app-shell"
                                    node="n41"
                                    count={1}
                                    element={
                                      <div>
                                        <ProjectedElement
                                          template="template.layout.app-shell"
                                          node="n42"
                                          count={1}
                                          element={
                                            <button
                                              onClick={theme}
                                              aria-label={
                                                dark
                                                  ? "Switch to light mode"
                                                  : "Switch to dark mode"
                                              }
                                            >
                                              {dark ? (
                                                <ProjectedElement
                                                  template="template.layout.app-shell"
                                                  node="n43"
                                                  count={0}
                                                  element={<Sun size={16} />}
                                                />
                                              ) : (
                                                <ProjectedElement
                                                  template="template.layout.app-shell"
                                                  node="n44"
                                                  count={0}
                                                  element={<Moon size={16} />}
                                                />
                                              )}
                                            </button>
                                          }
                                        />
                                      </div>
                                    }
                                  />
                                  <ProjectedElement
                                    template="template.layout.app-shell"
                                    node="n45"
                                    count={2}
                                    element={
                                      <div>
                                        <ProjectedElement
                                          template="template.layout.app-shell"
                                          node="n46"
                                          count={1}
                                          element={
                                            <Link
                                              href="/settings/profile"
                                              aria-label="Change profile photo"
                                            >
                                              {session?.avatarUrl ? (
                                                <img
                                                  src={session.avatarUrl}
                                                  alt="Your profile photo"
                                                />
                                              ) : (
                                                session?.name
                                                  ?.trim()
                                                  ?.charAt(0)
                                                  ?.toUpperCase() || "U"
                                              )}
                                            </Link>
                                          }
                                        />
                                        <ProjectedElement
                                          template="template.layout.app-shell"
                                          node="n47"
                                          count={2}
                                          element={
                                            <div>
                                              {session?.name?.trim() ||
                                                "Your account"}
                                              <ProjectedElement
                                                template="template.layout.app-shell"
                                                node="n48"
                                                count={2}
                                                element={
                                                  <small>
                                                    {null}
                                                    {session?.role?.trim() ||
                                                      "member"}
                                                  </small>
                                                }
                                              />
                                            </div>
                                          }
                                        />
                                      </div>
                                    }
                                  />
                                </div>
                              }
                            />
                          </aside>
                        }
                      />
                      <ProjectedElement
                        template="template.layout.app-shell"
                        node="n51"
                        count={2}
                        element={
                          <main>
                            <>
                              <OnboardingBanner />
                              {children}
                            </>
                            {session && shell.chatEnabled && (
                              <ProjectedElement
                                template="template.layout.app-shell"
                                node="n52"
                                count={2}
                                element={
                                  <div
                                    id="global-chat"
                                    data-browser-overlay="chat"
                                    className={`global-chat-surface ${fullChat ? "is-full-page" : "is-popup"}`}
                                    hidden={!fullChat && !chatOpen}
                                    role={fullChat ? undefined : "dialog"}
                                    onKeyDown={(event) => {
                                      if (!fullChat && event.key === "Escape")
                                        closeChat();
                                    }}
                                  >
                                    {!fullChat && (
                                      <ProjectedElement
                                        template="template.layout.app-shell"
                                        node="n53"
                                        count={4}
                                        element={
                                          <header>
                                            <ProjectedElement
                                              template="template.layout.app-shell"
                                              node="n54"
                                              count={0}
                                              element={<EveOrb />}
                                            />
                                            <ProjectedElement
                                              template="template.layout.app-shell"
                                              node="n55"
                                              count={2}
                                              element={
                                                <div>
                                                  <ProjectedElement
                                                    template="template.layout.app-shell"
                                                    node="n56"
                                                    count={1}
                                                    element={
                                                      <strong>
                                                        {liveAssistantName}
                                                      </strong>
                                                    }
                                                  />
                                                  <ProjectedElement
                                                    template="template.layout.app-shell"
                                                    node="n57"
                                                    count={1}
                                                    element={
                                                      <span>{null}</span>
                                                    }
                                                  />
                                                </div>
                                              }
                                            />
                                            <ProjectedElement
                                              template="template.layout.app-shell"
                                              node="n58"
                                              count={1}
                                              element={
                                                <button
                                                  onClick={() => {
                                                    setChatOpen(false);
                                                    router.push(
                                                      knownConversation.current
                                                        ? conversationPath(
                                                            knownConversation.current,
                                                          )
                                                        : chatIndex,
                                                    );
                                                  }}
                                                >
                                                  <ProjectedElement
                                                    template="template.layout.app-shell"
                                                    node="n59"
                                                    count={0}
                                                    element={
                                                      <Maximize2 size={17} />
                                                    }
                                                  />
                                                </button>
                                              }
                                            />
                                            <ProjectedElement
                                              template="template.layout.app-shell"
                                              node="n60"
                                              count={1}
                                              element={
                                                <button onClick={closeChat}>
                                                  <ProjectedElement
                                                    template="template.layout.app-shell"
                                                    node="n61"
                                                    count={0}
                                                    element={<X size={18} />}
                                                  />
                                                </button>
                                              }
                                            />
                                          </header>
                                        }
                                      />
                                    )}
                                    <ProjectedElement
                                      template="template.layout.app-shell"
                                      node="n62"
                                      count={0}
                                      element={
                                        <ChatExperience
                                          conversationId={selectedConversation}
                                          onConversationChange={
                                            conversationChanged
                                          }
                                        />
                                      }
                                    />
                                  </div>
                                }
                              />
                            )}
                          </main>
                        }
                      />
                      {session && shell.chatEnabled && !fullChat && (
                        <ProjectedElement
                          template="template.layout.app-shell"
                          node="n63"
                          count={1}
                          element={
                            <button
                              ref={orbButton}
                              data-browser-overlay="orb"
                              aria-label={
                                chatOpen
                                  ? "Minimise global chat"
                                  : "Open global chat"
                              }
                              aria-expanded={chatOpen}
                              aria-controls="global-chat"
                              onClick={() =>
                                chatOpen ? closeChat() : setChatOpen(true)
                              }
                            >
                              <ProjectedElement
                                template="template.layout.app-shell"
                                node="n64"
                                count={0}
                                element={<EveOrb size="large" />}
                              />
                            </button>
                          }
                        />
                      )}
                    </div>
                  }
                />
              </IdentityContext.Provider>
            }
          />
        </OrganisationTimeProvider>
      }
    />
  );
}
