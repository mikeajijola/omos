import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Cpu,
  DollarSign,
  Globe,
  KeyRound,
  Leaf,
  Link2,
  Lock,
  LogOut,
  Moon,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  ShieldCheck,
  ShieldOff,
  Sliders,
  Smartphone,
  Sun,
  UserMinus,
  UserPlus,
  Users,
  X,
  XCircle,
} from "lucide-react";
import { Link, bootstrap, hostFetch, notify } from "../../bridge/client";
import { useSessionIdentity } from "../layout/app-shell";
import type { SessionIdentity } from "@/lib/contracts";
import { resolveBrandLogoSrc, useBranding } from "../../lib/ui/branding";
import { BrandingStudio } from "./branding-studio";

export const ADMIN_ROLES = [
  "owner",
  "org_admin",
  "user_admin",
  "auditor",
  "admin",
] as const;

export type AdminRole = (typeof ADMIN_ROLES)[number];

export function isAdminRole(role?: string | null): boolean {
  if (typeof role !== "string") return false;
  return (ADMIN_ROLES as readonly string[]).includes(role.trim().toLowerCase());
}

type AdminTab = "people" | "fleet" | "spend" | "approvals" | "branding";

const TABS: { id: AdminTab; label: string }[] = [
  { id: "people", label: "People" },
  { id: "fleet", label: "Fleet & Surfaces" },
  { id: "spend", label: "AI Spend" },
  { id: "approvals", label: "Approvals" },
  { id: "branding", label: "Branding" },
];

function resolveTab(raw?: string): AdminTab {
  if (!raw) return "people";
  const clean = raw.trim().toLowerCase();
  if (clean === "fleet" || clean === "surfaces" || clean === "sandboxes")
    return "fleet";
  if (clean === "spend" || clean === "usage" || clean === "ai-spend")
    return "spend";
  if (clean === "approvals" || clean === "proposals" || clean === "governance")
    return "approvals";
  if (clean === "branding" || clean === "brand")
    return "branding";
  return "people";
}

interface ActorChannels {
  telegramId?: string | null;
  slackId?: string | null;
  email?: string | null;
}

interface ActorSchedule {
  autostopMinutes?: number | null;
  autostartCron?: string | null;
  timezone?: string | null;
  dormancyDays?: number | null;
}

interface ActorRecord {
  actorId: string;
  name: string;
  email?: string | null;
  role: string;
  fleetRole?: string;
  trustTier?: string;
  capabilities?: string[];
  spendQuotaUsd?: number | null;
  tokenBudget?: number | null;
  channels?: ActorChannels;
  schedule?: ActorSchedule;
  status: string;
  grantEpoch?: number;
  pvcName?: string;
  publicKeyFingerprint?: string;
  signature?: string | null;
  lastActivityAt?: string | null;
  autostopDeadlineAt?: string | null;
  createdAt?: string;
  revokedAt?: string | null;
  revocationReason?: string | null;
}

interface MintedGrantBanner {
  actorId: string;
  name: string;
  role: string;
  fleetRole: string;
  grantEpoch: number;
  pvcName: string;
  publicKeyFingerprint: string;
  signature: string;
  channelWarning?: string;
}

interface InviteLinkModalState {
  actorId: string;
  name: string;
  role: string;
  inviteUrl: string;
  expiresAt: string | null;
  ttlSeconds: number;
}

interface SandboxLease {
  contractId: string;
  actorId?: string | null;
  branch?: string | null;
  trustTier?: string;
  templateRef?: string;
  claimName?: string;
  pvcName?: string | null;
  generation?: number;
  status?: string;
  leaseExpiresAt?: number | string | null;
  updatedAt?: string;
}

interface IdleActorRecord {
  actorId: string;
  name?: string;
  idleMinutes?: number;
  inactiveDays?: number;
  lastActivityAt?: string;
  autostopDeadlineAt?: string;
}

interface SurfaceRecord {
  id: string;
  actorId: string;
  type: "browser" | "phone";
  name: string;
  pvcName?: string | null;
  status: string;
  awake: boolean;
  idleMinutes?: number | null;
  idleTimeoutMinutes?: number | null;
  lastActivityAt?: string | null;
  url?: string | null;
  optIn?: boolean;
}

interface ActorUsageSummary {
  actorId: string;
  role?: string | null;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  totalUsd: number;
  companyUsd?: number;
  byokUsd?: number;
}

interface ProviderUsageSummary {
  provider: string;
  requests: number;
  totalTokens: number;
  totalUsd: number;
}

interface AuditEntry {
  timestamp: string;
  actorId: string;
  role?: string | null;
  contractId?: string | null;
  provider: string;
  model?: string | null;
  promptTokens: number;
  completionTokens: number;
  estimatedUsd: number;
  keySource: string;
  status?: number;
}

interface UsageSummary {
  month?: string | null;
  totalUsd: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  requests: number;
  byActor: Record<string, ActorUsageSummary>;
  byProvider: Record<string, ProviderUsageSummary>;
  recentAudit: AuditEntry[];
}

interface ProposalHardGate {
  id: string;
  kind: string;
  grader: string;
  statement: string;
}

interface ProposalApprovalGate {
  id: string;
  role: string;
  trigger: string;
}

interface ProposalRubric {
  version?: string;
  capability_id?: string;
  outcome?: string;
  autonomy_tier?: string;
  pass_threshold?: number | null;
  hard_gates?: ProposalHardGate[];
  quality_criteria?: Array<{
    id: string;
    axis: string;
    weight: number;
    allow_unknown: boolean;
    statement: string;
  }>;
  approval_gates?: ProposalApprovalGate[];
}

interface ProposalRubricSummary {
  outcome?: string;
  autonomyTier?: string;
  hardGatesCount: number;
  qualityCriteriaCount: number;
  approvalGatesCount: number;
  passThreshold?: number | null;
  hardGates?: ProposalHardGate[];
  approvalGates?: ProposalApprovalGate[];
}

interface ProposalRecord {
  id: string;
  kind?: string;
  taskId?: string;
  viewId?: string;
  capabilityId?: string;
  capabilities?: string[];
  realisationId?: string;
  candidateHash?: string;
  graphHash?: string;
  actorId?: string;
  files?: string[];
  rubric?: ProposalRubric | null;
  rubricSummary?: ProposalRubricSummary | null;
  trunkRevision?: string | null;
  repoId?: string;
  fromBranch?: string;
  fromTier?: string;
  targetTier?: string;
  requestedBy?:
    | string
    | { id?: string | null; name?: string | null; username?: string | null }
    | null;
  summary: string;
  action?: string;
  status: string;
  createdAt?: string;
  decidedAt?: string | null;
  decidedBy?:
    | string
    | { id?: string | null; name?: string | null; username?: string | null }
    | null;
}

interface FetchResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  unavailable: boolean;
  forbidden: boolean;
  error: string;
}

async function adminRequest<T>(
  url: string,
  options: RequestInit = {},
): Promise<FetchResult<T>> {
  try {
    const headers: Record<string, string> = {};
    if (
      options.body &&
      !(options.headers as Record<string, string>)?.["content-type"]
    ) {
      headers["content-type"] = "application/json";
    }
    const response = await hostFetch(url, {
      ...options,
      headers: {
        ...headers,
        ...(options.headers as Record<string, string> | undefined),
      },
    });
    const text = await response.text();
    let parsed: any = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (response.ok) {
      return {
        ok: true,
        status: response.status,
        data: parsed as T,
        unavailable: false,
        forbidden: false,
        error: "",
      };
    }
    const message =
      (parsed && typeof parsed.error === "string" && parsed.error) ||
      `Request failed (${response.status})`;
    return {
      ok: false,
      status: response.status,
      data: parsed as T | null,
      unavailable: response.status === 404 || response.status === 503,
      forbidden: response.status === 401 || response.status === 403,
      error: message,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      return {
        ok: false,
        status: 0,
        data: null,
        unavailable: false,
        forbidden: false,
        error: "",
      };
    }
    return {
      ok: false,
      status: 0,
      data: null,
      unavailable: true,
      forbidden: false,
      error: err instanceof Error ? err.message : "Network error",
    };
  }
}

function normalizeSurfaces(raw: any): SurfaceRecord[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.surfaces)
      ? raw.surfaces
      : Array.isArray(raw?.items)
        ? raw.items
        : [];
  const out: SurfaceRecord[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const actorId = String(item.actorId || item.actor || "unknown");
    const rawType = String(
      item.type || item.surfaceType || "browser",
    ).toLowerCase();
    const type: "browser" | "phone" =
      rawType === "phone" || rawType === "android" ? "phone" : "browser";
    const rawName =
      typeof item.serviceName === "string" && item.serviceName.trim()
        ? item.serviceName.trim()
        : typeof item.name === "string" && item.name.trim()
          ? item.name.trim()
          : type === "phone"
            ? `android-${actorId}`
            : `neo-${actorId}`;
    const rawStatus = String(
      item.status || item.state || "sleeping",
    ).toLowerCase();
    const awake =
      item.awake === true ||
      ["awake", "running", "ready", "active", "starting", "waking"].includes(
        rawStatus,
      );
    out.push({
      id: String(item.id || `${actorId}:${type}`),
      actorId,
      type,
      name: rawName,
      pvcName: typeof item.pvcName === "string" ? item.pvcName : null,
      status: awake ? "awake" : "sleeping",
      awake,
      idleMinutes:
        typeof item.idleMinutes === "number" ? item.idleMinutes : null,
      idleTimeoutMinutes:
        typeof item.idleTimeoutMinutes === "number"
          ? item.idleTimeoutMinutes
          : null,
      lastActivityAt: item.lastActivityAt || item.updatedAt || null,
      url: item.mcpUrl || item.viewerOrigin || item.url || null,
      optIn: item.optIn ?? type === "phone",
    });
  }
  return out;
}

function slugifyActorId(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, ".")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 48);
}

function formatUsd(value?: number | null): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "$0.00";
  }
  if (value > 0 && value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

function formatNumber(value?: number | null): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "0";
  }
  return new Intl.NumberFormat(undefined).format(value);
}

function formatTimestamp(iso?: string | null): string {
  if (!iso) return "Never";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed);
}

function formatRequester(requester: ProposalRecord["requestedBy"]): string {
  if (!requester) return "Workspace agent";
  if (typeof requester === "string") return requester;
  if (requester.name) return requester.name;
  if (requester.username) return `@${requester.username}`;
  if (requester.id) return requester.id;
  return "Workspace agent";
}

function formatProposalAutonomyTier(
  raw?: string | null,
): { label: string; className: string } | null {
  const norm = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (norm === "online_gated") {
    return {
      label: "Online Gated",
      className: "contracts-pill-tier-online-gated",
    };
  }
  if (norm === "draft_only") {
    return {
      label: "Draft Only",
      className: "contracts-pill-tier-draft-only",
    };
  }
  if (norm === "autonomous") {
    return {
      label: "Autonomous",
      className: "contracts-pill-tier-autonomous",
    };
  }
  return null;
}

function formatProposalThresholdPct(raw?: number | null): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) {
    return null;
  }
  const num = Number(raw);
  if (num < 0) return null;
  return Math.round(num <= 1 ? num * 100 : num);
}

function formatProposalGrader(raw?: string | null): string {
  const norm = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (norm === "deterministic") return "Deterministic";
  if (norm === "evidence_judge") return "Evidence Judge";
  if (norm === "human_approval") return "Human Approval";
  return norm ? norm.replace(/_/g, " ") : "Evidence Judge";
}

function currentMonthKey(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function AdminConsole({
  initialTab,
  standalone = false,
  initialProposals,
}: {
  initialTab?: string;
  standalone?: boolean;
  initialProposals?: ProposalRecord[];
}) {
  const contextSession = useSessionIdentity();
  const [standaloneSession, setStandaloneSession] =
    useState<SessionIdentity | null>(() =>
      standalone ? ((bootstrap as any)?.session ?? null) : null,
    );
  const [dark, setDark] = useState(false);

  useEffect(() => {
    if (!standalone) return;
    try {
      const saved = localStorage.getItem("omniseed-theme") === "dark";
      setDark(saved);
      document.documentElement.classList.toggle("dark", saved);
    } catch {}
    const controller = new AbortController();
    hostFetch("/api/session", { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((value) => {
        if (!controller.signal.aborted && value) setStandaloneSession(value);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [standalone]);

  const session = standalone
    ? (contextSession ?? standaloneSession)
    : contextSession;
  const brandSnapshot = useBranding();
  const brandLogoSrc = resolveBrandLogoSrc(brandSnapshot);
  const adminBrandTitle =
    brandSnapshot.branding.companyName &&
    brandSnapshot.branding.companyName !== "OmniSeed"
      ? `${brandSnapshot.branding.companyName} · Fleet Admin`
      : "OmniSeed · Fleet Admin";
  const adminHost = (bootstrap as any)?.adminHost as string | undefined;
  const activeTab = resolveTab(initialTab);
  const authorized = isAdminRole(session?.role);

  function toggleTheme() {
    const next = !dark;
    setDark(next);
    try {
      document.documentElement.classList.toggle("dark", next);
      localStorage.setItem("omniseed-theme", next ? "dark" : "light");
    } catch {}
  }

  function handleSignOut(event: MouseEvent<HTMLAnchorElement>) {
    notify("auth.logout", { path: "/auth/logout" });
    try {
      if (window.top && window.top !== window) {
        window.top.location.assign("/auth/logout");
        event.preventDefault();
        return;
      }
    } catch {
      // Opaque sandbox frame: allow native target="_top" anchor navigation.
    }
  }

  const [refreshTick, setRefreshTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState("");
  const [errorBanner, setErrorBanner] = useState("");

  // Tab 1: People & Minting state
  const [actors, setActors] = useState<ActorRecord[]>([]);
  const [actorsMeta, setActorsMeta] = useState<{
    fingerprint: string;
    unavailable: boolean;
    forbidden: boolean;
    message: string;
  }>({ fingerprint: "", unavailable: false, forbidden: false, message: "" });
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<
    "all" | "active" | "revoked"
  >("all");
  const [mintOpen, setMintOpen] = useState(false);
  const [mintBusy, setMintBusy] = useState(false);
  const [mintActorIdTouched, setMintActorIdTouched] = useState(false);
  const [mintForm, setMintForm] = useState({
    actorId: "",
    name: "",
    role: "",
    fleetRole: "member",
    trustTier: "private",
    spendQuotaUsd: "50",
    autostopMinutes: "15",
    telegramId: "",
    email: "",
    capabilities: "",
  });
  const [mintedBadge, setMintedBadge] = useState<MintedGrantBanner | null>(
    null,
  );
  const [inviteModal, setInviteModal] = useState<InviteLinkModalState | null>(
    null,
  );
  const [issuedToken, setIssuedToken] = useState<{
    actorId: string;
    grantEpoch: number;
    token: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState("");
  const [editingActorId, setEditingActorId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState({
    role: "",
    fleetRole: "member",
    spendQuotaUsd: "",
  });
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);

  // Tab 2: Fleet & Surfaces state
  const [sandboxes, setSandboxes] = useState<SandboxLease[]>([]);
  const [runnerMode, setRunnerMode] = useState<string>("local");
  const [sandboxesMeta, setSandboxesMeta] = useState({
    unavailable: false,
    forbidden: false,
    message: "",
  });
  const [idleActors, setIdleActors] = useState<IdleActorRecord[]>([]);
  const [dormantActors, setDormantActors] = useState<IdleActorRecord[]>([]);
  const [surfaces, setSurfaces] = useState<SurfaceRecord[]>([]);
  const [surfacesMeta, setSurfacesMeta] = useState({
    unavailable: false,
    forbidden: false,
    message: "",
  });

  // Tab 3: AI Spend state
  const [usageMonth, setUsageMonth] = useState<string>(currentMonthKey);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [usageMeta, setUsageMeta] = useState({
    unavailable: false,
    forbidden: false,
    message: "",
  });

  // Tab 4: Approvals state
  const [proposals, setProposals] = useState<ProposalRecord[]>(
    () => initialProposals ?? [],
  );
  const [proposalsRepoId, setProposalsRepoId] = useState<string>("");
  const [proposalsMeta, setProposalsMeta] = useState({
    unavailable: false,
    forbidden: false,
    message: "",
  });

  const loadAll = useCallback(
    async (signal?: AbortSignal) => {
      if (!authorized) {
        setLoading(false);
        return;
      }
      setLoading(true);
      const usageUrl =
        usageMonth === "all"
          ? "/api/host/ai-gateway/usage"
          : `/api/host/ai-gateway/usage?month=${encodeURIComponent(usageMonth)}`;

      const [
        actorsRes,
        sandboxesRes,
        idleRes,
        surfacesRes,
        usageRes,
        proposalsRes,
      ] = await Promise.all([
        adminRequest<{
          actors?: ActorRecord[];
          publicKeyFingerprint?: string;
        }>("/api/host/actors", { signal }),
        adminRequest<{
          runnerMode?: string;
          sandboxes?: SandboxLease[];
        }>("/api/host/sandboxes", { signal }),
        adminRequest<{
          idle?: IdleActorRecord[];
          dormant?: IdleActorRecord[];
        }>("/api/host/fleet/idle", { signal }),
        adminRequest<any>("/api/host/surfaces", { signal }),
        adminRequest<UsageSummary>(usageUrl, { signal }),
        adminRequest<{ repoId?: string; proposals?: ProposalRecord[] }>(
          "/api/host/proposals",
          { signal },
        ),
      ]);

      if (signal?.aborted) return;

      if (actorsRes.ok && actorsRes.data) {
        setActors(
          Array.isArray(actorsRes.data.actors) ? actorsRes.data.actors : [],
        );
        setActorsMeta({
          fingerprint: actorsRes.data.publicKeyFingerprint || "",
          unavailable: false,
          forbidden: false,
          message: "",
        });
      } else {
        setActors([]);
        setActorsMeta({
          fingerprint: "",
          unavailable: actorsRes.unavailable,
          forbidden: actorsRes.forbidden,
          message: actorsRes.error,
        });
      }

      if (sandboxesRes.ok && sandboxesRes.data) {
        setRunnerMode(sandboxesRes.data.runnerMode || "local");
        setSandboxes(
          Array.isArray(sandboxesRes.data.sandboxes)
            ? sandboxesRes.data.sandboxes
            : [],
        );
        setSandboxesMeta({ unavailable: false, forbidden: false, message: "" });
      } else {
        setSandboxes([]);
        setSandboxesMeta({
          unavailable: sandboxesRes.unavailable,
          forbidden: sandboxesRes.forbidden,
          message: sandboxesRes.error,
        });
      }

      if (idleRes.ok && idleRes.data) {
        setIdleActors(
          Array.isArray(idleRes.data.idle) ? idleRes.data.idle : [],
        );
        setDormantActors(
          Array.isArray(idleRes.data.dormant) ? idleRes.data.dormant : [],
        );
      } else {
        setIdleActors([]);
        setDormantActors([]);
      }

      if (surfacesRes.ok && surfacesRes.data) {
        setSurfaces(normalizeSurfaces(surfacesRes.data));
        setSurfacesMeta({ unavailable: false, forbidden: false, message: "" });
      } else {
        setSurfaces([]);
        setSurfacesMeta({
          unavailable: surfacesRes.unavailable,
          forbidden: surfacesRes.forbidden,
          message: surfacesRes.error,
        });
      }

      if (usageRes.ok && usageRes.data) {
        setUsage(usageRes.data);
        setUsageMeta({ unavailable: false, forbidden: false, message: "" });
      } else {
        setUsage(null);
        setUsageMeta({
          unavailable: usageRes.unavailable,
          forbidden: usageRes.forbidden,
          message: usageRes.error,
        });
      }

      if (proposalsRes.ok && proposalsRes.data) {
        setProposalsRepoId(proposalsRes.data.repoId || "");
        setProposals(
          Array.isArray(proposalsRes.data.proposals)
            ? proposalsRes.data.proposals
            : [],
        );
        setProposalsMeta({ unavailable: false, forbidden: false, message: "" });
      } else {
        setProposals([]);
        setProposalsMeta({
          unavailable: proposalsRes.unavailable,
          forbidden: proposalsRes.forbidden,
          message: proposalsRes.error,
        });
      }

      setLoading(false);
    },
    [authorized, usageMonth],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll, refreshTick]);

  const activeActorsCount = useMemo(
    () => actors.filter((a) => a.status === "active").length,
    [actors],
  );
  const revokedActorsCount = useMemo(
    () => actors.filter((a) => a.status === "revoked").length,
    [actors],
  );
  const pendingProposals = useMemo(
    () => proposals.filter((p) => p.status === "pending"),
    [proposals],
  );
  const decidedProposals = useMemo(
    () => proposals.filter((p) => p.status !== "pending"),
    [proposals],
  );

  const filteredActors = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return actors.filter((actor) => {
      if (statusFilter !== "all" && actor.status !== statusFilter) return false;
      if (!q) return true;
      return (
        actor.name.toLowerCase().includes(q) ||
        actor.actorId.toLowerCase().includes(q) ||
        actor.role.toLowerCase().includes(q) ||
        (actor.fleetRole || "").toLowerCase().includes(q) ||
        (actor.email || "").toLowerCase().includes(q)
      );
    });
  }, [actors, searchQuery, statusFilter]);

  const actorQuotaMap = useMemo(() => {
    const map = new Map<string, ActorRecord>();
    for (const actor of actors) map.set(actor.actorId, actor);
    return map;
  }, [actors]);

  useEffect(() => {
    if (!inviteModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setInviteModal(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inviteModal]);

  async function copyText(key: string, value: string) {
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      try {
        const textarea = document.createElement("textarea");
        textarea.value = value;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        copied = document.execCommand("copy");
        document.body.removeChild(textarea);
      } catch {
        copied = false;
      }
    }
    if (copied) {
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((current) => (current === key ? "" : current));
      }, 2000);
    } else {
      setNotice("Clipboard unavailable in this browser context.");
    }
  }

  async function handleMintSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (mintBusy) return;
    setErrorBanner("");
    setNotice("");
    const actorId = mintForm.actorId.trim().toLowerCase();
    const name = mintForm.name.trim();
    const role = mintForm.role.trim();
    if (!actorId || !name || !role) {
      setErrorBanner("Actor ID, Full Name, and Job Role are required.");
      return;
    }
    setMintBusy(true);
    try {
      const capabilities = mintForm.capabilities
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      const spendQuotaUsd =
        mintForm.spendQuotaUsd.trim() !== ""
          ? Number(mintForm.spendQuotaUsd)
          : null;
      const autostopMinutes =
        mintForm.autostopMinutes.trim() !== ""
          ? Number(mintForm.autostopMinutes)
          : 15;

      const mintRes = await adminRequest<{
        actor: ActorRecord;
        grant?: { grantEpoch?: number };
        signature?: string;
        publicKeyFingerprint?: string;
      }>("/api/host/actors/mint", {
        method: "POST",
        body: JSON.stringify({
          actorId,
          name,
          email: mintForm.email.trim() || null,
          role,
          fleetRole: mintForm.fleetRole,
          trustTier: mintForm.trustTier,
          capabilities,
          spendQuotaUsd,
          schedule: { autostopMinutes },
        }),
      });

      if (!mintRes.ok || !mintRes.data) {
        setErrorBanner(mintRes.error || "Failed to mint employee.");
        return;
      }

      let channelWarning = "";
      const telegramId = mintForm.telegramId.trim();
      const email = mintForm.email.trim();
      if (telegramId || email) {
        const bindRes = await adminRequest<any>(
          `/api/host/actors/${encodeURIComponent(actorId)}/channels`,
          {
            method: "POST",
            body: JSON.stringify({
              ...(telegramId ? { telegramId } : {}),
              ...(email ? { email } : {}),
            }),
          },
        );
        if (!bindRes.ok) {
          channelWarning = `Actor minted, but channel binding failed: ${bindRes.error}`;
        }
      }

      setMintedBadge({
        actorId: mintRes.data.actor.actorId,
        name: mintRes.data.actor.name,
        role: mintRes.data.actor.role,
        fleetRole: mintRes.data.actor.fleetRole || mintForm.fleetRole,
        grantEpoch:
          mintRes.data.grant?.grantEpoch ?? mintRes.data.actor.grantEpoch ?? 1,
        pvcName:
          mintRes.data.actor.pvcName ||
          `actor-fossil-${mintRes.data.actor.actorId}`,
        publicKeyFingerprint:
          mintRes.data.publicKeyFingerprint ||
          mintRes.data.actor.publicKeyFingerprint ||
          actorsMeta.fingerprint,
        signature: mintRes.data.signature || mintRes.data.actor.signature || "",
        channelWarning,
      });

      setMintForm({
        actorId: "",
        name: "",
        role: "",
        fleetRole: "member",
        trustTier: "private",
        spendQuotaUsd: "50",
        autostopMinutes: "15",
        telegramId: "",
        email: "",
        capabilities: "",
      });
      setMintActorIdTouched(false);
      setMintOpen(false);
      setNotice(`Minted employee ${actorId} with a signed Ed25519 grant.`);
      setRefreshTick((t) => t + 1);
    } finally {
      setMintBusy(false);
    }
  }

  function startEditRole(actor: ActorRecord) {
    setEditingActorId(actor.actorId);
    setConfirmRevokeId(null);
    setEditDraft({
      role: actor.role || "",
      fleetRole: actor.fleetRole || "member",
      spendQuotaUsd:
        actor.spendQuotaUsd !== null && actor.spendQuotaUsd !== undefined
          ? String(actor.spendQuotaUsd)
          : "",
    });
  }

  async function saveEditRole(actorId: string) {
    setBusyActionId(`role:${actorId}`);
    setErrorBanner("");
    setNotice("");
    try {
      const payload: Record<string, unknown> = {
        role: editDraft.role.trim(),
        fleetRole: editDraft.fleetRole,
        spendQuotaUsd:
          editDraft.spendQuotaUsd.trim() !== ""
            ? Number(editDraft.spendQuotaUsd)
            : null,
      };
      const res = await adminRequest<{ grant?: { grantEpoch?: number } }>(
        `/api/host/actors/${encodeURIComponent(actorId)}/role`,
        {
          method: "PATCH",
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        setErrorBanner(res.error || `Failed to update role for ${actorId}`);
        return;
      }
      setEditingActorId(null);
      const epoch = res.data?.grant?.grantEpoch;
      setNotice(
        `Updated role for ${actorId}${epoch ? ` (re-signed grant epoch #${epoch})` : ""}.`,
      );
      setRefreshTick((t) => t + 1);
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleGenerateInvite(target: {
    actorId: string;
    name: string;
    role: string;
  }) {
    setBusyActionId(`invite:${target.actorId}`);
    setErrorBanner("");
    setNotice("");
    try {
      const res = await adminRequest<{
        inviteUrl?: string;
        url?: string;
        token?: string;
        expiresAt?: string | number | null;
        ttlSeconds?: number;
        actorId?: string;
        name?: string;
        role?: string;
        invite?: {
          inviteUrl?: string;
          url?: string;
          token?: string;
          expiresAt?: string | number | null;
          ttlSeconds?: number;
          actorId?: string;
          name?: string;
          role?: string;
        };
      }>(`/api/host/actors/${encodeURIComponent(target.actorId)}/invite`, {
        method: "POST",
        body: JSON.stringify({ ttlSeconds: 86400 }),
      });

      const payload = res.data?.invite ?? res.data;
      const rawToken = payload?.token || res.data?.token || "";
      const inviteUrl =
        payload?.inviteUrl ||
        res.data?.inviteUrl ||
        payload?.url ||
        res.data?.url ||
        (rawToken ? `/auth/invite?token=${encodeURIComponent(rawToken)}` : "");

      if (!res.ok || !inviteUrl) {
        setErrorBanner(
          res.unavailable
            ? "Employee invite links are not enabled on this gateway yet."
            : res.error ||
                `Unable to generate invite link for ${target.actorId}.`,
        );
        return;
      }

      const rawExpires = payload?.expiresAt ?? res.data?.expiresAt ?? null;
      const expiresAt =
        typeof rawExpires === "number" && Number.isFinite(rawExpires)
          ? new Date(rawExpires).toISOString()
          : typeof rawExpires === "string" && rawExpires.trim()
            ? rawExpires
            : new Date(Date.now() + 86400 * 1000).toISOString();

      setInviteModal({
        actorId: payload?.actorId || res.data?.actorId || target.actorId,
        name: payload?.name || res.data?.name || target.name,
        role: payload?.role || res.data?.role || target.role,
        inviteUrl,
        expiresAt,
        ttlSeconds: Number(
          payload?.ttlSeconds || res.data?.ttlSeconds || 86400,
        ),
      });
      setCopiedKey("");
      setNotice(
        `Generated single-use 24-hour invite link for ${target.name} (${target.actorId}).`,
      );
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleIssueToken(actorId: string) {
    setBusyActionId(`token:${actorId}`);
    setErrorBanner("");
    setNotice("");
    try {
      const res = await adminRequest<{
        actorId: string;
        grantEpoch: number;
        token: string;
      }>("/api/host/ai-gateway/token", {
        method: "POST",
        body: JSON.stringify({ actorId }),
      });
      if (!res.ok || !res.data?.token) {
        setErrorBanner(
          res.unavailable
            ? "AI Metering Gateway is not enabled on this host yet."
            : res.error || "Unable to issue scoped LLM token.",
        );
        return;
      }
      setIssuedToken({
        actorId: res.data.actorId || actorId,
        grantEpoch: res.data.grantEpoch ?? 1,
        token: res.data.token,
      });
      setNotice(`Issued scoped AI Gateway proxy token for ${actorId}.`);
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleRevokeActor(actorId: string) {
    setBusyActionId(`revoke:${actorId}`);
    setErrorBanner("");
    setNotice("");
    try {
      const res = await adminRequest<any>(
        `/api/host/actors/${encodeURIComponent(actorId)}/revoke`,
        {
          method: "POST",
          body: JSON.stringify({ reason: "admin_console_offboard" }),
        },
      );
      if (!res.ok) {
        setErrorBanner(res.error || `Failed to offboard ${actorId}`);
        return;
      }
      setConfirmRevokeId(null);
      setNotice(
        `Offboarded ${actorId}: grant revoked, tokens invalidated, and sandbox released.`,
      );
      setRefreshTick((t) => t + 1);
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleReconcileSandbox(contractId: string) {
    setBusyActionId(`reconcile:${contractId}`);
    setErrorBanner("");
    setNotice("");
    try {
      const res = await adminRequest<{
        previousGeneration?: number;
        generation?: number;
      }>(`/api/host/sandboxes/${encodeURIComponent(contractId)}/reconcile`, {
        method: "POST",
        body: JSON.stringify({ reason: "admin_manual_failover" }),
      });
      if (!res.ok) {
        setErrorBanner(res.error || `Failed to reconcile ${contractId}`);
        return;
      }
      setNotice(
        `Reconciled sandbox ${contractId}${
          res.data?.generation
            ? ` (fenced gen ${res.data.previousGeneration ?? "?"} -> gen ${res.data.generation})`
            : ""
        }.`,
      );
      setRefreshTick((t) => t + 1);
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleSurfaceToggle(
    surface: SurfaceRecord,
    action: "wake" | "sleep",
  ) {
    setBusyActionId(`surface:${surface.id}`);
    setErrorBanner("");
    setNotice("");
    try {
      const res = await adminRequest<any>(
        `/api/host/surfaces/${encodeURIComponent(surface.actorId)}/${encodeURIComponent(surface.type)}/${action}`,
        {
          method: "POST",
          body: JSON.stringify({ reason: "admin_console" }),
        },
      );
      if (!res.ok) {
        setErrorBanner(
          res.unavailable
            ? "On-demand surface controller is not enabled on this gateway."
            : res.error || `Failed to ${action} ${surface.name}`,
        );
        return;
      }
      setNotice(
        `${action === "wake" ? "Woke" : "Put to sleep"} surface ${surface.name}.`,
      );
      setRefreshTick((t) => t + 1);
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleReapIdleSurfaces() {
    setBusyActionId("reap-idle");
    setErrorBanner("");
    setNotice("");
    try {
      const res = await adminRequest<{ reaped?: number; count?: number }>(
        "/api/host/surfaces/reap-idle",
        {
          method: "POST",
          body: JSON.stringify({ reason: "admin_console_reap" }),
        },
      );
      if (!res.ok) {
        setErrorBanner(
          res.unavailable
            ? "On-demand surface reaper is not enabled on this gateway."
            : res.error || "Failed to reap idle surfaces.",
        );
        return;
      }
      const count = res.data?.reaped ?? res.data?.count ?? 0;
      setNotice(`Reaped ${count} idle surface${count === 1 ? "" : "s"}.`);
      setRefreshTick((t) => t + 1);
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleProposalDecision(
    proposal: ProposalRecord,
    decision: "approved" | "rejected",
  ) {
    setBusyActionId(`proposal:${proposal.id}`);
    setErrorBanner("");
    setNotice("");
    try {
      const res = await adminRequest<{
        proposal?: ProposalRecord;
        trunkRevision?: string | null;
        capabilityId?: string;
      }>("/api/host/proposals/decide", {
        method: "POST",
        body: JSON.stringify({
          proposalId: proposal.id,
          kind: proposal.kind || undefined,
          repoId: proposal.repoId || proposalsRepoId || undefined,
          decision,
          decidedBy: session?.userId || session?.name || "admin",
        }),
      });
      if (!res.ok) {
        setErrorBanner(res.error || `Failed to mark proposal ${decision}.`);
        return;
      }
      if (proposal.kind === "capability_promotion" && decision === "approved") {
        const rev =
          res.data?.trunkRevision || res.data?.proposal?.trunkRevision || null;
        const capId =
          res.data?.capabilityId ||
          res.data?.proposal?.capabilityId ||
          proposal.capabilityId ||
          proposal.id;
        setNotice(
          `Approved and published capability "${capId}" to company trunk${rev ? ` (${rev.slice(0, 12)})` : ""}.`,
        );
      } else {
        setNotice(`Proposal ${proposal.id} ${decision}.`);
      }
      setRefreshTick((t) => t + 1);
    } finally {
      setBusyActionId(null);
    }
  }

  function renderStandaloneChrome(content: ReactNode) {
    if (!standalone) return content;
    return (
      <div className="admin-standalone-shell">
        <header className="admin-standalone-topbar" role="banner">
          <div className="admin-standalone-brand">
            <span
              className="admin-standalone-logo"
              aria-hidden={brandLogoSrc ? undefined : true}
            >
              {brandLogoSrc ? (
                <img
                  src={brandLogoSrc}
                  alt={brandSnapshot.branding.companyName}
                  className="admin-standalone-logo-img"
                />
              ) : (
                <Leaf size={16} />
              )}
            </span>
            <span className="admin-standalone-title">
              {adminBrandTitle}
            </span>
            {adminHost && (
              <span className="admin-console-mono admin-standalone-host">
                {adminHost}
              </span>
            )}
          </div>
          <div className="admin-standalone-controls">
            {session?.role && (
              <span className="admin-tag connected">{session.role}</span>
            )}
            {actorsMeta.fingerprint && (
              <span
                className="admin-console-mono admin-standalone-fp"
                title="Company Ed25519 Root Key Fingerprint"
              >
                Ed25519: {actorsMeta.fingerprint}
              </span>
            )}
            <button
              type="button"
              className="admin-standalone-icon-btn"
              onClick={toggleTheme}
              aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
              title={dark ? "Switch to light mode" : "Switch to dark mode"}
            >
              {dark ? <Sun size={15} /> : <Moon size={15} />}
            </button>
            <a
              href="/auth/logout"
              target="_top"
              rel="noreferrer"
              className="admin-standalone-signout"
              onClick={handleSignOut}
            >
              <LogOut size={14} />
              Sign out
            </a>
          </div>
        </header>
        <main className="admin-standalone-main">{content}</main>
      </div>
    );
  }

  // Strict Role Gate
  if (!authorized) {
    return renderStandaloneChrome(
      <div
        className="admin-page admin-console-page"
        data-ui-source="ui/src/components/native/admin-console.tsx"
      >
        <div className="admin-topline">
          <span>
            <ShieldCheck size={14} /> COMPANY FLEET CONTROL PLANE
          </span>
        </div>
        <section className="admin-panel admin-console-restricted" role="alert">
          <div className="admin-console-restricted-icon">
            <ShieldOff size={28} />
          </div>
          <h1>Restricted: Company Admin access required</h1>
          <p>
            Your current session role (
            <strong>{session?.role || "member"}</strong>) does not have
            permission to view the Fleet Admin Console. Access is restricted to{" "}
            <code>owner</code>, <code>org_admin</code>, <code>user_admin</code>,{" "}
            and <code>auditor</code> roles.
          </p>
          <div className="admin-console-restricted-actions">
            {standalone ? (
              <a
                href="/auth/logout"
                target="_top"
                rel="noreferrer"
                className="admin-primary"
                onClick={handleSignOut}
              >
                Sign out
              </a>
            ) : (
              <>
                <Link href="/chat" className="admin-primary">
                  Return to workspace
                </Link>
                <Link href="/settings" className="admin-secondary">
                  Open personal settings
                </Link>
              </>
            )}
          </div>
        </section>
      </div>,
    );
  }

  const providerList = usage ? Object.values(usage.byProvider || {}) : [];
  const spendRows = usage ? Object.values(usage.byActor || {}) : [];
  const auditRows = usage?.recentAudit || [];

  return renderStandaloneChrome(
    <div
      className="admin-page admin-console-page"
      data-ui-source="ui/src/components/native/admin-console.tsx"
    >
      <div className="admin-topline">
        <span>
          <ShieldCheck size={14} /> COMPANY FLEET CONTROL PLANE
        </span>
        {!standalone && (
          <span className="admin-console-role-meta">
            <span className="admin-tag connected">{session?.role}</span>
            {actorsMeta.fingerprint && (
              <span
                className="admin-console-mono"
                title="Company Ed25519 Root Key Fingerprint"
              >
                Ed25519: {actorsMeta.fingerprint}
              </span>
            )}
          </span>
        )}
      </div>

      <header className="admin-heading">
        <div>
          <h1>Fleet Admin Console</h1>
          <p>
            Mint employees, govern isolated gVisor sandboxes and on-demand
            surfaces, track AI spend quotas, and approve cross-tier escalations.
          </p>
        </div>
        <div className="admin-console-header-actions">
          <button
            type="button"
            className="admin-secondary"
            disabled={loading}
            onClick={() => setRefreshTick((t) => t + 1)}
          >
            <RefreshCw
              size={14}
              className={loading ? "admin-console-spin" : ""}
            />
            {loading ? "Syncing..." : "Refresh"}
          </button>
          {activeTab === "people" && (
            <button
              type="button"
              className="admin-primary"
              onClick={() => setMintOpen((open) => !open)}
            >
              <UserPlus size={14} />
              {mintOpen ? "Close Mint Form" : "Mint Employee"}
              {mintOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          )}
        </div>
      </header>

      {/* Owner & Admin Privacy Lockout Banner */}
      <div className="admin-callout admin-console-privacy-banner" role="note">
        <Lock size={18} />
        <div>
          <strong>
            Owner &amp; Admin Privacy Lockout Active: Admins can mint,
            schedule, hibernate, audit, and offboard employees. Personal Vault
            passwords, browser sessions, and private drafts remain
            cryptographically inaccessible.
          </strong>
        </div>
      </div>

      {/* Navigation Tabs */}
      <nav
        className="admin-tabs admin-console-tabs"
        aria-label="Admin sections"
      >
        {TABS.map((tab) => {
          const count =
            tab.id === "people"
              ? activeActorsCount
              : tab.id === "fleet"
                ? sandboxes.length + surfaces.length
                : tab.id === "approvals"
                  ? pendingProposals.length
                  : null;
          return (
            <Link
              key={tab.id}
              href={standalone ? `/${tab.id}` : `/admin/${tab.id}`}
              className={activeTab === tab.id ? "active" : ""}
            >
              {tab.label}
              {count !== null && count > 0 && (
                <span className="admin-console-tab-badge">{count}</span>
              )}
            </Link>
          );
        })}
      </nav>

      {notice && (
        <div className="admin-notice" role="status">
          <span>{notice}</span>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={() => setNotice("")}
          >
            ✕
          </button>
        </div>
      )}

      {errorBanner && (
        <div className="admin-alert" role="alert">
          <span>{errorBanner}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setErrorBanner("")}
          >
            ✕
          </button>
        </div>
      )}

      {/* TAB 1: PEOPLE & MINTING */}
      {activeTab === "people" && (
        <div className="admin-console-section">
          <div className="admin-metrics">
            <div className="admin-metric">
              <span>
                Active Employees <Users size={15} />
              </span>
              <strong>{activeActorsCount}</strong>
              <small>
                {actors.length} total minted{" "}
                {actorsMeta.fingerprint
                  ? `· key ${actorsMeta.fingerprint}`
                  : ""}
              </small>
            </div>
            <div className="admin-metric">
              <span>
                Revoked <UserMinus size={15} />
              </span>
              <strong>{revokedActorsCount}</strong>
              <small>Grants &amp; channel tokens invalidated</small>
            </div>
            <div className="admin-metric">
              <span>
                Active Sandboxes <Server size={15} />
              </span>
              <strong>{sandboxes.length}</strong>
              <small>
                {runnerMode === "local"
                  ? "Shared local host (switch to k8s-sandbox for isolated pods)"
                  : `Runner mode: ${runnerMode}`}
              </small>
            </div>
            <div className="admin-metric">
              <span>
                Monthly AI Spend <DollarSign size={15} />
              </span>
              <strong>{formatUsd(usage?.totalUsd ?? 0)}</strong>
              <small>
                {usage
                  ? `${formatNumber(usage.totalTokens)} tokens (${usageMonth})`
                  : "Metering idle or disabled"}
              </small>
            </div>
          </div>

          {/* Newly Minted Ed25519 Grant Badge */}
          {mintedBadge && (
            <section className="admin-panel admin-console-grant-badge">
              <div className="admin-panel-heading">
                <div>
                  <h2>
                    <ShieldCheck size={15} /> Signed Ed25519 Actor Grant Issued
                  </h2>
                  <p className="admin-muted">
                    {mintedBadge.name} (<code>{mintedBadge.actorId}</code>) ·{" "}
                    {mintedBadge.role} · Fleet role:{" "}
                    <strong>{mintedBadge.fleetRole}</strong> · Epoch #
                    {mintedBadge.grantEpoch}
                  </p>
                </div>
                <div className="admin-console-header-actions">
                  <button
                    type="button"
                    className="admin-primary"
                    disabled={busyActionId === `invite:${mintedBadge.actorId}`}
                    onClick={() =>
                      void handleGenerateInvite({
                        actorId: mintedBadge.actorId,
                        name: mintedBadge.name,
                        role: mintedBadge.role,
                      })
                    }
                  >
                    <Link2 size={13} />
                    {busyActionId === `invite:${mintedBadge.actorId}`
                      ? "Generating..."
                      : "Generate Invite Link"}
                  </button>
                  <button
                    type="button"
                    className="admin-secondary"
                    onClick={() => setMintedBadge(null)}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
              <div className="admin-console-grant-grid">
                <div>
                  <span className="admin-console-field-label">
                    Dedicated PVC
                  </span>
                  <code>{mintedBadge.pvcName}</code>
                </div>
                <div>
                  <span className="admin-console-field-label">
                    Root Key Fingerprint
                  </span>
                  <code>{mintedBadge.publicKeyFingerprint || "ed25519"}</code>
                </div>
                <div className="admin-console-grant-sig">
                  <span className="admin-console-field-label">
                    Ed25519 Signature
                  </span>
                  <div className="admin-console-copy-row">
                    <code>
                      {mintedBadge.signature
                        ? `${mintedBadge.signature.slice(0, 44)}...`
                        : "Signed on host"}
                    </code>
                    {mintedBadge.signature && (
                      <button
                        type="button"
                        className="admin-secondary"
                        onClick={() =>
                          void copyText("grant-sig", mintedBadge.signature)
                        }
                      >
                        {copiedKey === "grant-sig" ? (
                          <Check size={12} />
                        ) : (
                          <Copy size={12} />
                        )}
                        {copiedKey === "grant-sig" ? "Copied" : "Copy"}
                      </button>
                    )}
                  </div>
                </div>
              </div>
              {mintedBadge.channelWarning && (
                <p className="admin-console-warn-inline">
                  {mintedBadge.channelWarning}
                </p>
              )}
            </section>
          )}

          {/* Newly Issued Scoped LLM Token Banner */}
          {issuedToken && (
            <section className="admin-panel admin-console-token-banner">
              <div className="admin-panel-heading">
                <div>
                  <h2>
                    <KeyRound size={15} /> Scoped AI Gateway Proxy Token:{" "}
                    <code>{issuedToken.actorId}</code>
                  </h2>
                  <p className="admin-muted">
                    Grant epoch #{issuedToken.grantEpoch}. Zero raw provider
                    keys are exposed; revoking the employee invalidates this
                    token instantly.
                  </p>
                </div>
                <button
                  type="button"
                  className="admin-secondary"
                  onClick={() => setIssuedToken(null)}
                >
                  Hide
                </button>
              </div>
              <div className="admin-console-copy-row">
                <code className="admin-console-token-code">
                  {issuedToken.token}
                </code>
                <button
                  type="button"
                  className="admin-primary"
                  onClick={() => void copyText("llm-token", issuedToken.token)}
                >
                  {copiedKey === "llm-token" ? (
                    <Check size={13} />
                  ) : (
                    <Copy size={13} />
                  )}
                  {copiedKey === "llm-token" ? "Copied" : "Copy Token"}
                </button>
              </div>
            </section>
          )}

          {/* Collapsible Mint Employee Form */}
          {mintOpen && (
            <section className="admin-panel admin-console-mint-panel">
              <div className="admin-panel-heading">
                <div>
                  <h2>Mint New Employee Workspace</h2>
                  <p className="admin-muted">
                    Creates an Ed25519-signed capability grant, dedicated PVC,
                    isolated gVisor sandbox lease, and optional channel
                    bindings.
                  </p>
                </div>
              </div>
              <form className="admin-console-form" onSubmit={handleMintSubmit}>
                <div className="admin-console-form-grid">
                  <label>
                    Full Name *
                    <input
                      type="text"
                      required
                      placeholder="Alice Smith"
                      value={mintForm.name}
                      onChange={(e) => {
                        const nextName = e.target.value;
                        setMintForm((prev) => ({
                          ...prev,
                          name: nextName,
                          actorId: mintActorIdTouched
                            ? prev.actorId
                            : slugifyActorId(nextName),
                        }));
                      }}
                    />
                  </label>
                  <label>
                    Actor ID (slug) *
                    <input
                      type="text"
                      required
                      pattern="[a-z0-9][a-z0-9._-]{1,62}"
                      placeholder="alice.sales"
                      value={mintForm.actorId}
                      onChange={(e) => {
                        setMintActorIdTouched(true);
                        setMintForm((prev) => ({
                          ...prev,
                          actorId: e.target.value.toLowerCase(),
                        }));
                      }}
                    />
                  </label>
                  <label>
                    Job Role *
                    <input
                      type="text"
                      required
                      placeholder="Sales Lead"
                      value={mintForm.role}
                      onChange={(e) =>
                        setMintForm((prev) => ({
                          ...prev,
                          role: e.target.value,
                        }))
                      }
                    />
                  </label>
                  <label>
                    Fleet Role
                    <select
                      value={mintForm.fleetRole}
                      onChange={(e) =>
                        setMintForm((prev) => ({
                          ...prev,
                          fleetRole: e.target.value,
                        }))
                      }
                    >
                      <option value="member">member (Standard Employee)</option>
                      <option value="auditor">auditor (Read-only Audit)</option>
                      <option value="user_admin">
                        user_admin (Manage People)
                      </option>
                      <option value="org_admin">
                        org_admin (Full Fleet Admin)
                      </option>
                      <option value="owner">owner (Workspace Owner)</option>
                    </select>
                  </label>
                  <label>
                    Trust Tier
                    <select
                      value={mintForm.trustTier}
                      onChange={(e) =>
                        setMintForm((prev) => ({
                          ...prev,
                          trustTier: e.target.value,
                        }))
                      }
                    >
                      <option value="private">
                        private (Dedicated Worker)
                      </option>
                      <option value="shared">shared (Team Sandbox)</option>
                      <option value="untrusted">
                        untrusted (Read-only Reader)
                      </option>
                    </select>
                  </label>
                  <label>
                    Monthly Spend Cap (USD)
                    <input
                      type="number"
                      min="0"
                      step="1"
                      placeholder="50"
                      value={mintForm.spendQuotaUsd}
                      onChange={(e) =>
                        setMintForm((prev) => ({
                          ...prev,
                          spendQuotaUsd: e.target.value,
                        }))
                      }
                    />
                  </label>
                  <label>
                    Autostop Idle (min)
                    <input
                      type="number"
                      min="1"
                      step="1"
                      placeholder="15"
                      value={mintForm.autostopMinutes}
                      onChange={(e) =>
                        setMintForm((prev) => ({
                          ...prev,
                          autostopMinutes: e.target.value,
                        }))
                      }
                    />
                  </label>
                  <label>
                    Email (optional)
                    <input
                      type="email"
                      placeholder="alice@company.com"
                      value={mintForm.email}
                      onChange={(e) =>
                        setMintForm((prev) => ({
                          ...prev,
                          email: e.target.value,
                        }))
                      }
                    />
                  </label>
                  <label>
                    Telegram ID (optional)
                    <input
                      type="text"
                      placeholder="5647393301"
                      value={mintForm.telegramId}
                      onChange={(e) =>
                        setMintForm((prev) => ({
                          ...prev,
                          telegramId: e.target.value,
                        }))
                      }
                    />
                  </label>
                  <label>
                    Capabilities (comma-separated, optional)
                    <input
                      type="text"
                      placeholder="crm.read, support.reply"
                      value={mintForm.capabilities}
                      onChange={(e) =>
                        setMintForm((prev) => ({
                          ...prev,
                          capabilities: e.target.value,
                        }))
                      }
                    />
                  </label>
                </div>
                <div className="admin-console-form-actions">
                  <button
                    type="button"
                    className="admin-secondary"
                    disabled={mintBusy}
                    onClick={() => setMintOpen(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="admin-primary"
                    disabled={mintBusy}
                  >
                    <UserPlus size={14} />
                    {mintBusy ? "Minting..." : "Mint & Sign Grant"}
                  </button>
                </div>
              </form>
            </section>
          )}

          {/* Employee Directory Table */}
          <div className="admin-section-heading">
            <div>
              <h2>Employee Directory</h2>
              <p>
                Signed actor grants, bound messaging channels, monthly spend
                quotas, and instant offboarding.
              </p>
            </div>
            <div className="admin-console-toolbar">
              <div className="admin-search">
                <Search size={14} />
                <input
                  type="search"
                  placeholder="Search people or actor ID..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
              <select
                aria-label="Filter by status"
                className="admin-console-select"
                value={statusFilter}
                onChange={(e) =>
                  setStatusFilter(
                    e.target.value as "all" | "active" | "revoked",
                  )
                }
              >
                <option value="all">All ({actors.length})</option>
                <option value="active">Active ({activeActorsCount})</option>
                <option value="revoked">Revoked ({revokedActorsCount})</option>
              </select>
            </div>
          </div>

          {actorsMeta.unavailable ? (
            <div className="admin-panel admin-empty">
              <AlertCircle size={24} />
              <h3>Actor Minting Service Not Enabled</h3>
              <p>
                The gateway control plane has not enabled{" "}
                <code>/api/host/actors</code> yet. Configure{" "}
                <code>ActorMintService</code> on the gateway to manage employees
                here.
              </p>
            </div>
          ) : actorsMeta.forbidden ? (
            <div className="admin-panel admin-empty">
              <Lock size={24} />
              <h3>Directory Access Restricted</h3>
              <p>
                Your role (<code>{session?.role}</code>) does not have{" "}
                <code>admin.users.manage</code> permission.
              </p>
            </div>
          ) : filteredActors.length === 0 ? (
            <div className="admin-panel admin-empty">
              <Users size={24} />
              <h3>
                {actors.length === 0
                  ? "No employees minted yet"
                  : "No matching employees"}
              </h3>
              <p>
                {actors.length === 0
                  ? 'Click "Mint Employee" above to issue the first Ed25519-signed workspace grant.'
                  : "Try clearing your search filter."}
              </p>
            </div>
          ) : (
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Employee</th>
                    <th>Job Role</th>
                    <th>Fleet Role</th>
                    <th>Status</th>
                    <th>Bound Channels</th>
                    <th>Spend Cap</th>
                    <th>Autostop</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredActors.map((actor) => {
                    const isRevoked = actor.status === "revoked";
                    const isEditing = editingActorId === actor.actorId;
                    const isConfirmingRevoke =
                      confirmRevokeId === actor.actorId;
                    const hasChannels = Boolean(
                      actor.channels?.telegramId ||
                        actor.channels?.email ||
                        actor.channels?.slackId ||
                        actor.email,
                    );
                    return (
                      <tr
                        key={actor.actorId}
                        className={isRevoked ? "admin-console-row-revoked" : ""}
                      >
                        <td>
                          <strong>{actor.name}</strong>
                          <small className="admin-console-mono">
                            {actor.actorId}
                            {actor.grantEpoch
                              ? ` · ep.${actor.grantEpoch}`
                              : ""}
                          </small>
                        </td>
                        <td>
                          {isEditing ? (
                            <input
                              type="text"
                              className="admin-console-inline-input"
                              aria-label="Job role"
                              value={editDraft.role}
                              onChange={(e) =>
                                setEditDraft((prev) => ({
                                  ...prev,
                                  role: e.target.value,
                                }))
                              }
                            />
                          ) : (
                            <>
                              <strong>{actor.role}</strong>
                              <small>{actor.trustTier || "private"} tier</small>
                            </>
                          )}
                        </td>
                        <td>
                          {isEditing ? (
                            <select
                              aria-label="Fleet role"
                              value={editDraft.fleetRole}
                              onChange={(e) =>
                                setEditDraft((prev) => ({
                                  ...prev,
                                  fleetRole: e.target.value,
                                }))
                              }
                            >
                              <option value="member">member</option>
                              <option value="auditor">auditor</option>
                              <option value="user_admin">user_admin</option>
                              <option value="org_admin">org_admin</option>
                              <option value="owner">owner</option>
                            </select>
                          ) : (
                            <span
                              className={`admin-tag admin-console-role-${actor.fleetRole || "member"}`}
                            >
                              {actor.fleetRole || "member"}
                            </span>
                          )}
                        </td>
                        <td>
                          <span
                            className={`admin-console-pill ${
                              isRevoked ? "is-revoked" : "is-active"
                            }`}
                          >
                            <i />
                            {actor.status}
                          </span>
                          {isRevoked && actor.revokedAt && (
                            <small>{formatTimestamp(actor.revokedAt)}</small>
                          )}
                        </td>
                        <td>
                          {hasChannels ? (
                            <div className="admin-console-channel-list">
                              {actor.channels?.telegramId && (
                                <span className="admin-tag">
                                  Telegram: {actor.channels.telegramId}
                                </span>
                              )}
                              {(actor.channels?.email || actor.email) && (
                                <span className="admin-tag">
                                  Email: {actor.channels?.email || actor.email}
                                </span>
                              )}
                              {actor.channels?.slackId && (
                                <span className="admin-tag">
                                  Slack: {actor.channels.slackId}
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="admin-muted">Unbound</span>
                          )}
                        </td>
                        <td>
                          {isEditing ? (
                            <input
                              type="number"
                              min="0"
                              className="admin-console-inline-input is-narrow"
                              aria-label="Monthly spend cap USD"
                              placeholder="Uncapped"
                              value={editDraft.spendQuotaUsd}
                              onChange={(e) =>
                                setEditDraft((prev) => ({
                                  ...prev,
                                  spendQuotaUsd: e.target.value,
                                }))
                              }
                            />
                          ) : actor.spendQuotaUsd !== null &&
                            actor.spendQuotaUsd !== undefined ? (
                            <strong>{formatUsd(actor.spendQuotaUsd)}/mo</strong>
                          ) : (
                            <span className="admin-muted">Uncapped</span>
                          )}
                        </td>
                        <td>
                          <span>
                            {actor.schedule?.autostopMinutes
                              ? `${actor.schedule.autostopMinutes}m idle`
                              : "Manual"}
                          </span>
                          {actor.schedule?.autostartCron && (
                            <small className="admin-console-mono">
                              {actor.schedule.autostartCron}
                            </small>
                          )}
                        </td>
                        <td>
                          {isRevoked ? (
                            <span className="admin-muted">Offboarded</span>
                          ) : isEditing ? (
                            <div className="admin-console-row-actions">
                              <button
                                type="button"
                                className="admin-primary admin-console-btn-sm"
                                disabled={
                                  busyActionId === `role:${actor.actorId}`
                                }
                                onClick={() => void saveEditRole(actor.actorId)}
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                className="admin-secondary admin-console-btn-sm"
                                onClick={() => setEditingActorId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : isConfirmingRevoke ? (
                            <div className="admin-console-row-actions">
                              <button
                                type="button"
                                className="admin-console-danger admin-console-btn-sm"
                                disabled={
                                  busyActionId === `revoke:${actor.actorId}`
                                }
                                onClick={() =>
                                  void handleRevokeActor(actor.actorId)
                                }
                              >
                                {busyActionId === `revoke:${actor.actorId}`
                                  ? "Revoking..."
                                  : "Confirm Offboard"}
                              </button>
                              <button
                                type="button"
                                className="admin-secondary admin-console-btn-sm"
                                onClick={() => setConfirmRevokeId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <div className="admin-console-row-actions">
                              <button
                                type="button"
                                className="admin-primary admin-console-btn-sm"
                                disabled={
                                  busyActionId === `invite:${actor.actorId}`
                                }
                                onClick={() =>
                                  void handleGenerateInvite({
                                    actorId: actor.actorId,
                                    name: actor.name,
                                    role: actor.role,
                                  })
                                }
                              >
                                <Link2 size={12} />
                                {busyActionId === `invite:${actor.actorId}`
                                  ? "Generating..."
                                  : "Invite Link"}
                              </button>
                              <button
                                type="button"
                                className="admin-secondary admin-console-btn-sm"
                                onClick={() => startEditRole(actor)}
                              >
                                <Sliders size={12} /> Update Role
                              </button>
                              <button
                                type="button"
                                className="admin-secondary admin-console-btn-sm"
                                disabled={
                                  busyActionId === `token:${actor.actorId}`
                                }
                                onClick={() =>
                                  void handleIssueToken(actor.actorId)
                                }
                              >
                                <KeyRound size={12} /> Issue LLM Token
                              </button>
                              <button
                                type="button"
                                className="admin-console-danger-outline admin-console-btn-sm"
                                onClick={() => {
                                  setEditingActorId(null);
                                  setConfirmRevokeId(actor.actorId);
                                }}
                              >
                                <UserMinus size={12} /> Offboard
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: FLEET & SURFACES */}
      {activeTab === "fleet" && (
        <div className="admin-console-section">
          {/* Active Sandboxes */}
          <div className="admin-section-heading">
            <div>
              <h2>
                {runnerMode === "local"
                  ? "Active Sandbox Leases (Local Mode)"
                  : "Active gVisor Sandboxes"}
              </h2>
              <p>
                {runnerMode === "local"
                  ? "Shared local host (switch to k8s-sandbox for isolated gVisor pods with generation fencing and failover)."
                  : "Isolated execution pods with generation fencing and zero-downtime failover reconciliation."}
              </p>
            </div>
            <span className="admin-tag connected">
              Mode: {runnerMode} · {sandboxes.length} active
            </span>
          </div>

          {sandboxesMeta.unavailable ? (
            <div className="admin-panel admin-empty">
              <Server size={24} />
              <h3>Sandbox Dispatcher Not Configured</h3>
              <p>
                <code>/api/host/sandboxes</code> is currently unavailable on
                this host.
              </p>
            </div>
          ) : sandboxesMeta.forbidden ? (
            <div className="admin-panel admin-empty">
              <Lock size={24} />
              <h3>Sandbox Control Restricted</h3>
              <p>
                Managing gVisor sandboxes requires <code>owner</code> or{" "}
                <code>org_admin</code> privileges.
              </p>
            </div>
          ) : sandboxes.length === 0 ? (
            <div className="admin-panel admin-empty">
              <Cpu size={24} />
              <h3>No active sandboxes</h3>
              <p>
                Sandboxes are claimed automatically when an employee is minted
                or a durable work contract starts.
              </p>
            </div>
          ) : (
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Contract ID</th>
                    <th>Actor ID</th>
                    <th>Trust Tier</th>
                    <th>Template Ref</th>
                    <th>Generation</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {sandboxes.map((sb) => (
                    <tr key={sb.contractId}>
                      <td>
                        <strong className="admin-console-mono">
                          {sb.contractId}
                        </strong>
                        {sb.claimName && (
                          <small className="admin-console-mono">
                            {sb.claimName}
                          </small>
                        )}
                      </td>
                      <td>
                        <strong>{sb.actorId || "system"}</strong>
                        {sb.pvcName && (
                          <small className="admin-console-mono">
                            PVC: {sb.pvcName}
                          </small>
                        )}
                      </td>
                      <td>
                        <span className="admin-tag">
                          {sb.trustTier || "private"}
                        </span>
                      </td>
                      <td>
                        <code className="admin-console-mono">
                          {sb.templateRef || "omos-worker-private"}
                        </code>
                      </td>
                      <td>
                        <span className="admin-count">
                          gen #{sb.generation ?? 1}
                        </span>
                      </td>
                      <td>
                        <span
                          className={`admin-console-pill ${
                            sb.status === "hibernated"
                              ? "is-sleeping"
                              : "is-active"
                          }`}
                        >
                          <i />
                          {sb.status || "claimed"}
                        </span>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="admin-secondary admin-console-btn-sm"
                          disabled={
                            busyActionId === `reconcile:${sb.contractId}`
                          }
                          onClick={() =>
                            void handleReconcileSandbox(sb.contractId)
                          }
                        >
                          <RotateCcw size={12} />
                          {busyActionId === `reconcile:${sb.contractId}`
                            ? "Reconciling..."
                            : "Failover / Reconcile"}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* On-Demand Browser & Phone Surfaces */}
          <div className="admin-section-heading">
            <div>
              <h2>On-Demand Browser &amp; Phone Surfaces</h2>
              <p>
                Per-employee BrowserOS neo (<code>neo-&lt;actorId&gt;</code>)
                and opt-in Android Phone (<code>android-&lt;actorId&gt;</code>)
                surfaces scale to zero when idle.
              </p>
            </div>
            <button
              type="button"
              className="admin-secondary"
              disabled={
                busyActionId === "reap-idle" || surfacesMeta.unavailable
              }
              onClick={() => void handleReapIdleSurfaces()}
            >
              <Moon size={13} />
              {busyActionId === "reap-idle"
                ? "Reaping..."
                : "Reap All Idle Surfaces"}
            </button>
          </div>

          {surfacesMeta.unavailable ? (
            <div className="admin-panel admin-console-info-box">
              <AlertCircle size={18} />
              <div>
                <strong>On-demand Surface Controller not enabled yet</strong>
                <p>
                  <code>GET /api/host/surfaces</code> returned unavailable. Once
                  the per-actor Browser &amp; Phone surface controller is active
                  on the gateway, awake/sleeping controls will appear here
                  automatically.
                </p>
              </div>
            </div>
          ) : surfacesMeta.forbidden ? (
            <div className="admin-panel admin-empty">
              <Lock size={24} />
              <h3>Surface Controls Restricted</h3>
              <p>
                Waking or hibernating surfaces requires <code>owner</code> or{" "}
                <code>org_admin</code> privileges.
              </p>
            </div>
          ) : surfaces.length === 0 ? (
            <div className="admin-panel admin-empty">
              <Globe size={24} />
              <h3>No provisioned surfaces</h3>
              <p>
                Per-actor browser and opt-in phone surfaces appear here once
                registered with the surface controller.
              </p>
            </div>
          ) : (
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Surface</th>
                    <th>Actor</th>
                    <th>Type</th>
                    <th>Status</th>
                    <th>Activity</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {surfaces.map((surface) => (
                    <tr key={surface.id}>
                      <td>
                        <strong className="admin-console-mono">
                          {surface.name}
                        </strong>
                        {surface.pvcName && (
                          <small className="admin-console-mono">
                            PVC: {surface.pvcName}
                          </small>
                        )}
                      </td>
                      <td>{surface.actorId}</td>
                      <td>
                        <span className="admin-console-surface-type">
                          {surface.type === "phone" ? (
                            <>
                              <Smartphone size={13} /> Phone (Opt-in)
                            </>
                          ) : (
                            <>
                              <Globe size={13} /> Browser
                            </>
                          )}
                        </span>
                      </td>
                      <td>
                        <span
                          className={`admin-console-pill ${
                            surface.awake ? "is-active" : "is-sleeping"
                          }`}
                        >
                          <i />
                          {surface.awake ? "awake" : "sleeping"}
                        </span>
                      </td>
                      <td>
                        {surface.idleMinutes !== null &&
                        surface.idleMinutes !== undefined ? (
                          <span>{Math.round(surface.idleMinutes)}m idle</span>
                        ) : (
                          <span>{formatTimestamp(surface.lastActivityAt)}</span>
                        )}
                      </td>
                      <td>
                        <div className="admin-console-row-actions">
                          {surface.awake ? (
                            <button
                              type="button"
                              className="admin-secondary admin-console-btn-sm"
                              disabled={
                                busyActionId === `surface:${surface.id}`
                              }
                              onClick={() =>
                                void handleSurfaceToggle(surface, "sleep")
                              }
                            >
                              <Moon size={12} /> Sleep
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="admin-primary admin-console-btn-sm"
                              disabled={
                                busyActionId === `surface:${surface.id}`
                              }
                              onClick={() =>
                                void handleSurfaceToggle(surface, "wake")
                              }
                            >
                              <Play size={12} /> Wake
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Idle & Dormant Fleet Watch */}
          {(idleActors.length > 0 || dormantActors.length > 0) && (
            <section className="admin-panel admin-console-idle-panel">
              <div className="admin-panel-heading">
                <div>
                  <h2>
                    <Clock size={15} /> Idle &amp; Dormant Fleet Watch
                  </h2>
                  <p className="admin-muted">
                    Actors past their autostop idle deadline or dormancy window.
                  </p>
                </div>
                <span className="admin-count">
                  {idleActors.length} idle · {dormantActors.length} dormant
                </span>
              </div>
              <div className="admin-console-idle-grid">
                {idleActors.map((item) => (
                  <div
                    key={`idle-${item.actorId}`}
                    className="admin-health-row"
                  >
                    <div>
                      <strong>{item.actorId}</strong>
                      <small>
                        Idle for {Math.round(item.idleMinutes ?? 0)} min · Last
                        active {formatTimestamp(item.lastActivityAt)}
                      </small>
                    </div>
                    <span className="admin-console-pill is-sleeping">
                      <i /> Idle
                    </span>
                  </div>
                ))}
                {dormantActors.map((item) => (
                  <div
                    key={`dormant-${item.actorId}`}
                    className="admin-health-row"
                  >
                    <div>
                      <strong>{item.actorId}</strong>
                      <small>
                        Inactive for {Math.round(item.inactiveDays ?? 0)} days
                      </small>
                    </div>
                    <span className="admin-console-pill is-revoked">
                      <i /> Dormant
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {/* TAB 3: AI SPEND & QUOTAS */}
      {activeTab === "spend" && (
        <div className="admin-console-section">
          <div className="admin-section-heading">
            <div>
              <h2>AI Spend &amp; Quota Metering</h2>
              <p>
                Centralized company key and encrypted BYOK metering. Zero raw
                prompts or completions are ever stored.
              </p>
            </div>
            <div className="admin-console-toolbar">
              <label className="admin-console-month-filter">
                <span>Period</span>
                <select
                  value={usageMonth}
                  onChange={(e) => setUsageMonth(e.target.value)}
                >
                  <option value={currentMonthKey()}>
                    Current month ({currentMonthKey()})
                  </option>
                  <option value="all">All time</option>
                </select>
              </label>
            </div>
          </div>

          {usageMeta.unavailable ? (
            <div className="admin-panel admin-empty">
              <DollarSign size={24} />
              <h3>AI Metering Gateway Not Enabled</h3>
              <p>
                <code>/api/host/ai-gateway/usage</code> is not configured on
                this host yet.
              </p>
            </div>
          ) : usageMeta.forbidden ? (
            <div className="admin-panel admin-empty">
              <Lock size={24} />
              <h3>Audit Read Access Required</h3>
              <p>
                Viewing fleet AI spend requires <code>owner</code>,{" "}
                <code>org_admin</code>, or <code>auditor</code> privileges.
              </p>
            </div>
          ) : (
            <>
              <div className="admin-metrics">
                <div className="admin-metric">
                  <span>
                    Total Monthly Spend <DollarSign size={15} />
                  </span>
                  <strong>{formatUsd(usage?.totalUsd ?? 0)}</strong>
                  <small>Estimated across company &amp; BYOK keys</small>
                </div>
                <div className="admin-metric">
                  <span>
                    Total Tokens <Activity size={15} />
                  </span>
                  <strong>{formatNumber(usage?.totalTokens ?? 0)}</strong>
                  <small>
                    {formatNumber(usage?.promptTokens ?? 0)} in ·{" "}
                    {formatNumber(usage?.completionTokens ?? 0)} out
                  </small>
                </div>
                <div className="admin-metric">
                  <span>
                    Total Requests <Cpu size={15} />
                  </span>
                  <strong>{formatNumber(usage?.requests ?? 0)}</strong>
                  <small>Proxied through AI Metering Gateway</small>
                </div>
                <div className="admin-metric">
                  <span>
                    Active Providers <Server size={15} />
                  </span>
                  <strong>{providerList.length}</strong>
                  <small>
                    {providerList.length > 0
                      ? providerList.map((p) => p.provider).join(", ")
                      : "No metered calls yet"}
                  </small>
                </div>
              </div>

              {/* Per-Employee Spend Table */}
              <div className="admin-section-heading">
                <div>
                  <h2>Per-Employee Spend &amp; Quotas</h2>
                  <p>
                    Real-time monthly consumption compared against each
                    employee&apos;s spend cap.
                  </p>
                </div>
              </div>

              {spendRows.length === 0 ? (
                <div className="admin-panel admin-empty">
                  <DollarSign size={22} />
                  <h3>No AI usage recorded in this period</h3>
                  <p>
                    Calls routed through <code>/api/ai-gateway/*</code> will
                    populate per-employee spend and quota status here.
                  </p>
                </div>
              ) : (
                <div className="admin-table-wrap">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>Actor</th>
                        <th>Requests</th>
                        <th>Tokens</th>
                        <th>Est. Spend (USD)</th>
                        <th>Monthly Cap</th>
                        <th>Quota Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {spendRows.map((row) => {
                        const actorInfo = actorQuotaMap.get(row.actorId);
                        const cap = actorInfo?.spendQuotaUsd ?? null;
                        const pct =
                          cap && cap > 0 ? (row.totalUsd / cap) * 100 : null;
                        const quotaState =
                          cap === null || cap === undefined
                            ? { label: "Uncapped", cls: "is-sleeping" }
                            : pct !== null && pct >= 100
                              ? { label: "Quota reached", cls: "is-revoked" }
                              : pct !== null && pct >= 80
                                ? {
                                    label: `${Math.round(pct)}% used`,
                                    cls: "is-warn",
                                  }
                                : {
                                    label:
                                      pct !== null
                                        ? `${Math.round(pct)}% of cap`
                                        : "Within quota",
                                    cls: "is-active",
                                  };
                        return (
                          <tr key={row.actorId}>
                            <td>
                              <strong>{row.actorId}</strong>
                              {row.role && <small>{row.role}</small>}
                            </td>
                            <td>{formatNumber(row.requests)}</td>
                            <td>
                              <strong>{formatNumber(row.totalTokens)}</strong>
                              <small>
                                {formatNumber(row.promptTokens)} in /{" "}
                                {formatNumber(row.completionTokens)} out
                              </small>
                            </td>
                            <td>
                              <strong>{formatUsd(row.totalUsd)}</strong>
                              <small>
                                Company {formatUsd(row.companyUsd ?? 0)} · BYOK{" "}
                                {formatUsd(row.byokUsd ?? 0)}
                              </small>
                            </td>
                            <td>
                              {cap !== null && cap !== undefined
                                ? `${formatUsd(cap)}/mo`
                                : "Uncapped"}
                            </td>
                            <td>
                              <span
                                className={`admin-console-pill ${quotaState.cls}`}
                              >
                                <i />
                                {quotaState.label}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Recent Metadata-Only Audit Log */}
              <div className="admin-section-heading">
                <div>
                  <h2>Metadata-Only Audit Log</h2>
                  <p>
                    Timestamps, actor IDs, token counts, and key sources only.
                    Raw prompt text and model responses are never logged.
                  </p>
                </div>
                <span className="admin-tag connected">Zero-Prompt Audit</span>
              </div>

              {auditRows.length === 0 ? (
                <div className="admin-panel admin-empty">
                  <Activity size={22} />
                  <h3>No audit entries yet</h3>
                  <p>Recent AI gateway requests will appear here.</p>
                </div>
              ) : (
                <div className="admin-table-wrap">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>Timestamp</th>
                        <th>Actor</th>
                        <th>Provider</th>
                        <th>Model</th>
                        <th>Tokens</th>
                        <th>Est. USD</th>
                        <th>Key Source</th>
                      </tr>
                    </thead>
                    <tbody>
                      {auditRows.map((entry, idx) => (
                        <tr key={`${entry.timestamp}-${entry.actorId}-${idx}`}>
                          <td>{formatTimestamp(entry.timestamp)}</td>
                          <td>
                            <strong className="admin-console-mono">
                              {entry.actorId}
                            </strong>
                          </td>
                          <td>
                            <span className="admin-tag">{entry.provider}</span>
                          </td>
                          <td>
                            <code className="admin-console-mono">
                              {entry.model || "unknown"}
                            </code>
                          </td>
                          <td>
                            {formatNumber(
                              (entry.promptTokens || 0) +
                                (entry.completionTokens || 0),
                            )}
                          </td>
                          <td>{formatUsd(entry.estimatedUsd)}</td>
                          <td>
                            <span
                              className={`admin-tag ${
                                entry.keySource === "byok" ? "connected" : ""
                              }`}
                            >
                              {entry.keySource || "company"}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 4: APPROVALS & GOVERNANCE */}
      {activeTab === "approvals" && (
        <div className="admin-console-section">
          <div className="admin-section-heading">
            <div>
              <h2>Pending Cross-Tier Approvals</h2>
              <p>
                Review cross-tier PR escalations and company contract promotions
                before they affect private or company-truth state.
              </p>
            </div>
            <span className="admin-count">
              {pendingProposals.length} pending
            </span>
          </div>

          {proposalsMeta.unavailable ? (
            <div className="admin-panel admin-empty">
              <AlertCircle size={24} />
              <h3>Approvals Endpoint Unavailable</h3>
              <p>
                <code>/api/host/proposals</code> is not enabled on this gateway.
              </p>
            </div>
          ) : proposalsMeta.forbidden ? (
            <div className="admin-panel admin-empty">
              <Lock size={24} />
              <h3>Approval Access Restricted</h3>
              <p>
                Deciding cross-tier proposals requires <code>owner</code> or{" "}
                <code>org_admin</code> privileges.
              </p>
            </div>
          ) : pendingProposals.length === 0 ? (
            <div className="admin-panel admin-empty">
              <CheckCircle2 size={26} />
              <h3>All Clear</h3>
              <p>
                No pending approvals. All cross-tier escalations and contract
                promotions are up to date.
              </p>
            </div>
          ) : (
            <div className="admin-console-proposals">
              {pendingProposals.map((proposal) => {
                const isPromotion = proposal.kind === "capability_promotion";
                const promotedFiles = Array.isArray(proposal.files)
                  ? proposal.files
                  : [];
                const isBusy = busyActionId === `proposal:${proposal.id}`;
                const rubric = proposal.rubric || null;
                const rubricSummary = proposal.rubricSummary || null;
                const tierBadge = formatProposalAutonomyTier(
                  rubricSummary?.autonomyTier || rubric?.autonomy_tier || "",
                );
                const rubricOutcome = (
                  rubricSummary?.outcome ||
                  rubric?.outcome ||
                  ""
                ).trim();
                const thresholdPct = formatProposalThresholdPct(
                  rubricSummary?.passThreshold ?? rubric?.pass_threshold ?? null,
                );
                const hardGates =
                  Array.isArray(rubricSummary?.hardGates) &&
                  rubricSummary.hardGates.length > 0
                    ? rubricSummary.hardGates
                    : Array.isArray(rubric?.hard_gates)
                      ? rubric.hard_gates
                      : [];
                const approvalGates =
                  Array.isArray(rubricSummary?.approvalGates) &&
                  rubricSummary.approvalGates.length > 0
                    ? rubricSummary.approvalGates
                    : Array.isArray(rubric?.approval_gates)
                      ? rubric.approval_gates
                      : [];
                const hardCount =
                  rubricSummary?.hardGatesCount ?? hardGates.length;
                const criteriaCount =
                  rubricSummary?.qualityCriteriaCount ??
                  (Array.isArray(rubric?.quality_criteria)
                    ? rubric.quality_criteria.length
                    : 0);
                const approvalCount =
                  rubricSummary?.approvalGatesCount ?? approvalGates.length;
                const hasRubricPreview = Boolean(
                  rubric ||
                    rubricSummary ||
                    tierBadge ||
                    rubricOutcome ||
                    hardGates.length > 0 ||
                    approvalGates.length > 0,
                );
                return (
                  <article
                    key={proposal.id}
                    className="admin-card admin-console-proposal-card"
                    data-proposal-kind={proposal.kind || "cross_tier"}
                  >
                    <div className="admin-card-top">
                      <div className="admin-console-proposal-meta">
                        {isPromotion && (
                          <span className="admin-tag connected">
                            Capability Promotion
                          </span>
                        )}
                        {isPromotion && tierBadge && (
                          <span
                            className={`contracts-pill ${tierBadge.className}`}
                          >
                            {tierBadge.label}
                          </span>
                        )}
                        {isPromotion && thresholdPct !== null && (
                          <span className="contracts-pill contracts-pill-threshold">
                            Pass {thresholdPct}%
                          </span>
                        )}
                        <span className="admin-count">{proposal.id}</span>
                        <span className="admin-tag">
                          {proposal.fromTier || (isPromotion ? "personal" : "shared")}{" "}
                          →{" "}
                          {proposal.targetTier || (isPromotion ? "company" : "private")}
                        </span>
                        {!isPromotion && proposal.fromBranch && (
                          <span className="admin-tag">
                            branch: {proposal.fromBranch}
                          </span>
                        )}
                      </div>
                      <small className="admin-muted">
                        {formatTimestamp(proposal.createdAt)}
                      </small>
                    </div>
                    <h3>{proposal.summary}</h3>
                    {isPromotion ? (
                      <div className="admin-console-promo-details">
                        {hasRubricPreview && (
                          <div className="admin-console-promo-rubric">
                            {rubricOutcome && (
                              <div className="admin-console-promo-outcome">
                                <span className="admin-console-field-label">
                                  Operational Outcome
                                </span>
                                <p>{rubricOutcome}</p>
                              </div>
                            )}
                            <div className="contracts-rubric-chips">
                              <span className="contracts-rubric-chip">
                                {hardCount}{" "}
                                {hardCount === 1 ? "Hard Gate" : "Hard Gates"}
                              </span>
                              <span
                                className="contracts-rubric-chip-sep"
                                aria-hidden="true"
                              >
                                ·
                              </span>
                              <span className="contracts-rubric-chip">
                                {criteriaCount}{" "}
                                {criteriaCount === 1 ? "Criterion" : "Criteria"}
                                {thresholdPct !== null
                                  ? ` (${thresholdPct}%)`
                                  : ""}
                              </span>
                              <span
                                className="contracts-rubric-chip-sep"
                                aria-hidden="true"
                              >
                                ·
                              </span>
                              <span className="contracts-rubric-chip">
                                {approvalCount}{" "}
                                {approvalCount === 1
                                  ? "Approval Gate"
                                  : "Approval Gates"}
                              </span>
                            </div>
                            {hardGates.length > 0 && (
                              <div className="admin-console-promo-gates">
                                <span className="admin-console-field-label">
                                  Hard Gates &amp; Pitfall Vetoes (
                                  {hardGates.length})
                                </span>
                                <ul className="admin-console-promo-gate-list">
                                  {hardGates.map((gate, idx) => {
                                    const isVeto = gate.kind === "pitfall_veto";
                                    return (
                                      <li key={`${gate.id}-${idx}`}>
                                        <span
                                          className={`contracts-pill ${
                                            isVeto
                                              ? "contracts-gate-pill-veto"
                                              : "contracts-gate-pill-req"
                                          }`}
                                        >
                                          {isVeto
                                            ? "Pitfall Veto"
                                            : "Hard Gate"}
                                        </span>
                                        <span className="contracts-grader-badge">
                                          {formatProposalGrader(gate.grader)}
                                        </span>
                                        <span>{gate.statement}</span>
                                      </li>
                                    );
                                  })}
                                </ul>
                              </div>
                            )}
                            {approvalGates.length > 0 && (
                              <div className="admin-console-promo-gates">
                                <span className="admin-console-field-label">
                                  Mandatory Human Approval Gates (
                                  {approvalGates.length})
                                </span>
                                <ul className="admin-console-promo-gate-list">
                                  {approvalGates.map((gate, idx) => (
                                    <li key={`${gate.id}-${idx}`}>
                                      <span className="contracts-pill contracts-approval-role-pill">
                                        {gate.role}
                                      </span>
                                      <span>{gate.trigger}</span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </div>
                        )}
                        <div className="admin-console-promo-grid">
                          <div>
                            <span className="admin-console-field-label">
                              Capability ID
                            </span>
                            <code className="admin-console-mono">
                              {proposal.capabilityId || "unknown"}
                            </code>
                          </div>
                          {proposal.realisationId && (
                            <div>
                              <span className="admin-console-field-label">
                                Realisation ID
                              </span>
                              <code className="admin-console-mono">
                                {proposal.realisationId}
                              </code>
                            </div>
                          )}
                          {proposal.candidateHash && (
                            <div>
                              <span className="admin-console-field-label">
                                Candidate Hash
                              </span>
                              <code
                                className="admin-console-mono"
                                title={proposal.candidateHash}
                              >
                                {proposal.candidateHash.slice(0, 12)}
                              </code>
                            </div>
                          )}
                        </div>
                        <div className="admin-console-promo-files">
                          <span className="admin-console-field-label">
                            Promoted Files ({promotedFiles.length})
                          </span>
                          {promotedFiles.length > 0 ? (
                            <ul>
                              {promotedFiles.map((filePath) => (
                                <li key={filePath}>
                                  <code className="admin-console-mono">
                                    {filePath}
                                  </code>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <small className="admin-muted">
                              Declaration update only
                            </small>
                          )}
                        </div>
                      </div>
                    ) : (
                      proposal.action &&
                      proposal.action !== proposal.summary && (
                        <p>{proposal.action}</p>
                      )
                    )}
                    <div className="admin-card-footer">
                      <span>
                        {isPromotion ? "Submitted by " : "Requested by "}
                        <strong>
                          {proposal.actorId ||
                            formatRequester(proposal.requestedBy)}
                        </strong>
                      </span>
                      <div className="admin-console-row-actions">
                        <button
                          type="button"
                          className="admin-console-danger-outline admin-console-btn-sm"
                          disabled={isBusy}
                          onClick={() =>
                            void handleProposalDecision(proposal, "rejected")
                          }
                        >
                          <XCircle size={13} /> Reject
                        </button>
                        <button
                          type="button"
                          className="admin-primary admin-console-btn-sm"
                          disabled={isBusy}
                          onClick={() =>
                            void handleProposalDecision(proposal, "approved")
                          }
                        >
                          <CheckCircle2 size={13} />{" "}
                          {isBusy
                            ? isPromotion
                              ? "Publishing..."
                              : "Approving..."
                            : isPromotion
                              ? "Approve & Publish Contract"
                              : "Approve"}
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {decidedProposals.length > 0 && (
            <section className="admin-panel admin-console-decided-panel">
              <div className="admin-panel-heading">
                <h2>Recent Decisions</h2>
                <span className="admin-count">{decidedProposals.length}</span>
              </div>
              {decidedProposals.map((proposal) => {
                const isPromotion = proposal.kind === "capability_promotion";
                return (
                  <div key={proposal.id} className="admin-health-row">
                    <div>
                      <strong>
                        {isPromotion && proposal.capabilityId ? (
                          <>
                            <code className="admin-console-mono">
                              {proposal.capabilityId}
                            </code>{" "}
                            · {proposal.summary}{" "}
                          </>
                        ) : (
                          <>{proposal.summary} </>
                        )}
                        <span className="admin-console-mono">
                          ({proposal.id})
                        </span>
                      </strong>
                      <small>
                        {proposal.fromTier || (isPromotion ? "personal" : "shared")}{" "}
                        →{" "}
                        {proposal.targetTier || (isPromotion ? "company" : "private")}
                        {isPromotion && proposal.realisationId
                          ? ` · ${proposal.realisationId}`
                          : ""}
                        {isPromotion && proposal.actorId
                          ? ` · Submitted by ${proposal.actorId}`
                          : ""}
                        {" · Decided "}
                        {formatTimestamp(proposal.decidedAt)} by{" "}
                        {formatRequester(proposal.decidedBy)}
                      </small>
                    </div>
                    <div className="admin-console-proposal-meta">
                      {proposal.trunkRevision && (
                        <span
                          className="admin-tag connected admin-console-mono"
                          title={`Published to company.fossil trunk ${proposal.trunkRevision}`}
                        >
                          trunk: {proposal.trunkRevision.slice(0, 12)}
                        </span>
                      )}
                      <span
                        className={`admin-console-pill ${
                          proposal.status === "approved"
                            ? "is-active"
                            : "is-revoked"
                        }`}
                      >
                        <i />
                        {proposal.status}
                      </span>
                    </div>
                  </div>
                );
              })}
            </section>
          )}
        </div>
      )}

      {/* TAB 5: COMPANY BRANDING STUDIO */}
      {activeTab === "branding" && (
        <div className="admin-console-section">
          <BrandingStudio onNotice={setNotice} onError={setErrorBanner} />
        </div>
      )}

      {inviteModal && (
        <div
          className="admin-modal-backdrop"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) setInviteModal(null);
          }}
        >
          <section
            className="admin-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="admin-invite-modal-title"
          >
            <button
              type="button"
              className="admin-modal-close"
              aria-label="Close invite link dialog"
              onClick={() => setInviteModal(null)}
            >
              <X size={18} />
            </button>
            <div className="admin-topline" style={{ marginBottom: 4 }}>
              <span>
                <Link2 size={13} /> SINGLE-USE EMPLOYEE INVITE
              </span>
            </div>
            <h2 id="admin-invite-modal-title" style={{ marginBottom: 8 }}>
              {inviteModal.name}
            </h2>
            <p
              className="admin-muted"
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 8,
                marginBottom: 18,
              }}
            >
              <span className="admin-tag connected">{inviteModal.role}</span>
              <span className="admin-console-mono">{inviteModal.actorId}</span>
            </p>

            <div style={{ marginBottom: 16 }}>
              <span className="admin-console-field-label">
                Personal Workspace Invite URL
              </span>
              <div className="admin-console-copy-row" style={{ marginTop: 6 }}>
                <input
                  type="text"
                  readOnly
                  aria-label="Invite URL"
                  value={inviteModal.inviteUrl}
                  onFocus={(e) => e.currentTarget.select()}
                  className="admin-console-token-code"
                  style={{ width: "100%" }}
                />
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  flexWrap: "wrap",
                  marginTop: 10,
                }}
              >
                <span
                  className="admin-muted"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <Clock size={12} />
                  Valid for{" "}
                  {Math.max(1, Math.round(inviteModal.ttlSeconds / 3600))} hours
                  · Single-use
                  {inviteModal.expiresAt
                    ? ` · Expires ${formatTimestamp(inviteModal.expiresAt)}`
                    : ""}
                </span>
                <button
                  type="button"
                  className="admin-primary"
                  onClick={() =>
                    void copyText("invite-url", inviteModal.inviteUrl)
                  }
                >
                  {copiedKey === "invite-url" ? (
                    <Check size={13} />
                  ) : (
                    <Copy size={13} />
                  )}
                  {copiedKey === "invite-url" ? "Copied!" : "Copy Invite Link"}
                </button>
              </div>
            </div>

            <div
              className="admin-callout admin-console-privacy-banner"
              role="note"
              style={{ marginBottom: 18, padding: "14px 16px" }}
            >
              <Lock size={16} />
              <div>
                <p style={{ margin: 0, color: "inherit", lineHeight: 1.55 }}>
                  This link activates an isolated personal workspace and private
                  browser for this employee. Revoking or offboarding invalidates
                  it immediately.
                </p>
              </div>
            </div>

            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                gap: 8,
              }}
            >
              <button
                type="button"
                className="admin-secondary"
                onClick={() => setInviteModal(null)}
              >
                Done
              </button>
            </div>
          </section>
        </div>
      )}
    </div>,
  );
}
