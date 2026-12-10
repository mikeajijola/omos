import { useState, useEffect } from "react";
import { ExternalLink, ShieldCheck } from "lucide-react";
import {
  Link,
  bootstrap,
  hostFetch,
  notify,
  saveModel,
  selectedModel,
} from "../../bridge/client";
import { useShowToolTraces } from "../../lib/ui/tool-trace-pref";
import { ProfileSettings } from "./profile-settings";
import { ChannelsSettings } from "./channels-settings";
import { providerCatalog } from "../../lib/models/catalog";
import { useBranding } from "../../lib/ui/branding";
import { useSessionIdentity } from "../layout/app-shell";
const tabs = [
  "profile",
  "channels",
  "workspace",
  "models",
  "integrations",
  "permissions",
  "usage",
  "interface",
  "advanced",
];
function resolveFleetAdminUrl(sessionAdminHost?: string): string | null {
  const surfaceMode = String((bootstrap as any)?.surfaceMode || "").trim().toLowerCase();
  if (surfaceMode === "admin") return null;

  let currentHostname = "";
  if (typeof window !== "undefined") {
    currentHostname = String(window.location?.hostname || "").trim().toLowerCase();
    if (!currentHostname && typeof document !== "undefined" && document.referrer) {
      try {
        currentHostname = new URL(document.referrer).hostname.trim().toLowerCase();
      } catch {
        currentHostname = "";
      }
    }
  }
  if (currentHostname.startsWith("admin.")) return null;

  const explicitHost = String(
    sessionAdminHost || (bootstrap as any)?.adminHost || "",
  )
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (explicitHost) {
    return `https://${explicitHost}/fleet`;
  }
  if (
    currentHostname &&
    currentHostname !== "localhost" &&
    !/^\d+\.\d+\.\d+\.\d+$/.test(currentHostname)
  ) {
    return `https://admin.${currentHostname}/fleet`;
  }
  return null;
}

export function Settings({ section = "workspace" }: { section?: string }) {
  const brandSnapshot = useBranding();
  const session = useSessionIdentity();
  const effectiveRole = String(
    session?.role || (bootstrap as any)?.session?.role || "",
  )
    .trim()
    .toLowerCase();
  const isOwnerOrAdmin =
    effectiveRole === "owner" ||
    effectiveRole === "admin" ||
    effectiveRole === "org_admin";
  const fleetAdminUrl = isOwnerOrAdmin
    ? resolveFleetAdminUrl(session?.adminHost)
    : null;
  const [data, setData] = useState<any>(null),
    [error, setError] = useState("");
  useEffect(() => {
    if (section === "channels") {
      setData(null);
      setError("");
      return;
    }
    const controller = new AbortController();
    setData(null);
    setError("");
    hostFetch("/api/native/settings?section=" + section, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const value = await response.json();
        if (!response.ok) throw Error(value.error);
        setData(value);
      })
      .catch((e) => {
        if (e.name !== "AbortError") setError(e.message);
      });
    return () => controller.abort();
  }, [section]);
  const ask = (text: string) =>
    dispatchEvent(new CustomEvent("omos:send-message", { detail: { text } }));
  return (
    <div
      className="admin-page"
      data-ui-source="ui/src/components/native/settings.tsx"
    >
      <div className="admin-topline">WORKSPACE SETTINGS</div>
      <header className="admin-heading">
        <div>
          <h1>Settings</h1>
          <p>Your agent, connected tools and interface preferences.</p>
        </div>
        {fleetAdminUrl && (
          <a
            href={fleetAdminUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="workspace-button"
            data-testid="fleet-admin-shortcut"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "8px",
              textDecoration: "none",
              whiteSpace: "nowrap",
              alignSelf: "center",
            }}
          >
            <ShieldCheck size={15} />
            <span>Fleet Admin Console</span>
            <ExternalLink size={13} />
          </a>
        )}
      </header>
      <nav className="admin-tabs">
        {tabs.map((tab) => (
          <Link
            href={"/settings/" + tab}
            className={section === tab ? "active" : ""}
            key={tab}
          >
            {tab[0].toUpperCase() + tab.slice(1)}
          </Link>
        ))}
      </nav>
      {section === "channels" ? (
        <ChannelsSettings />
      ) : (
        <>
          {error && <p role="alert">{error}</p>}
          {!data && !error ? (
            <p>Loading…</p>
          ) : section === "profile" ? (
            <ProfileSettings avatarUrl={data?.avatarUrl ?? null} />
      ) : section === "interface" ? (
        <section className="admin-panel">
          <h2>Your interface</h2>
          <p>
            Ask your agent to change any page or component. Changes appear as a
            private preview while it works.
          </p>
          <ToolTraceSetting />
          <button
            className="workspace-button"
            onClick={() =>
              dispatchEvent(new Event("omniseed:open-global-chat"))
            }
          >
            Ask for a change
          </button>
          <button
            className="workspace-button"
            onClick={() => notify("interface.recovery", {})}
          >
            Interface recovery
          </button>
          <h3>Saved versions</h3>
          {data?.versions?.map((v: any) => (
            <div key={v.revision} className="admin-health-row">
              <div>
                <strong>{v.label}</strong>
                <small>{v.date}</small>
              </div>
              <button
                onClick={() =>
                  ask(
                    "Restore the workspace UI to saved revision " +
                      v.revision +
                      " using fossil_workspace action restore_ui. Verify the current UI source and publish after independent contract verification. Preserve all later history.",
                  )
                }
              >
                Restore this version
              </button>
            </div>
          ))}
        </section>
      ) : section === "models" ? (
        <ModelsSettings initialModels={data?.models ?? []} />
      ) : section === "permissions" ? (
        <section className="admin-panel">
          <h2>Permissions</h2>
          <div className="admin-health-row">
            <div>
              <strong>{data?.mode}</strong>
              <small>
                Current native permission mode. Action approvals appear in your
                conversation.
              </small>
            </div>
          </div>
          <h3>Saved rules</h3>
          {Object.entries(data?.rules || {}).map(([key, value]) => (
            <div className="admin-health-row" key={key}>
              <div>
                <strong>{key}</strong>
                <small>
                  {Array.isArray(value)
                    ? value
                        .map((v) =>
                          typeof v === "string" ? v : JSON.stringify(v),
                        )
                        .join(", ") || "None"
                    : String(value)}
                </small>
              </div>
            </div>
          ))}
          <p>Manage permission policy through the native permissions menu.</p>
        </section>
      ) : section === "workspace" ? (
        <>
          <section className="admin-panel">
            <h2>{brandSnapshot.branding.companyName} Workspace</h2>
            <div className="admin-health-row">
              <div>
                <strong>{brandSnapshot.branding.companyName}</strong>
                <small>
                  Assistant: {brandSnapshot.branding.assistantName}
                  {brandSnapshot.branding.tagline
                    ? ` · ${brandSnapshot.branding.tagline}`
                    : ""}
                  {brandSnapshot.branding.supportEmail
                    ? ` · Support: ${brandSnapshot.branding.supportEmail}`
                    : ""}
                </small>
              </div>
            </div>
            {(data?.workspaces || data?.directories || []).map(
              (w: any, i: number) => (
                <div className="admin-health-row" key={i}>
                  <div>
                    <strong>
                      {typeof w === "string" ? w : w.path || w.root}
                    </strong>
                  </div>
                </div>
              ),
            )}
            <p>
              Your conversations run in the native agent. The interface source
              and saved work are versioned in this workspace.
            </p>
            <ToolTraceSetting />
            <Link href="/settings/interface">Interface history</Link>
          </section>
          <PortableWorkspaceBackupCard />
        </>
      ) : section === "integrations" ? (
        <section className="admin-panel">
          <h2>Connected tools</h2>
          {(data?.servers || []).map((s: any) => (
            <div className="admin-health-row" key={s.name}>
              <div>
                <strong>{s.name}</strong>
                <small>{s.status || s.transport}</small>
              </div>
            </div>
          ))}
          <p>
            Manage connections with the native MCP commands. Existing tools
            remain available to your agent.
          </p>
        </section>
      ) : section === "usage" ? (
        <section className="admin-panel">
          <h2>Usage</h2>
          <p>Native provider usage for this month.</p>
          <dl>
            {Object.entries(data || {})
              .filter(
                ([key, value]) =>
                  key !== "kind" && ["number", "string"].includes(typeof value),
              )
              .map(([key, value]) => (
                <div className="admin-health-row" key={key}>
                  <dt>{key.replaceAll("_", " ")}</dt>
                  <dd>{String(value)}</dd>
                </div>
              ))}
          </dl>
          <details>
            <summary>Provider detail</summary>
            <pre>{JSON.stringify(data, null, 2)}</pre>
          </details>
        </section>
          ) : (
            <section className="admin-panel">
              <h2>Advanced workspace details</h2>
              <p>Definition, execution policy and host verification records.</p>
              <pre>{JSON.stringify(data?.model_data || data, null, 2)}</pre>
            </section>
          )}
        </>
      )}
    </div>
  );
}

function decodeBase64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function PortableWorkspaceBackupCard() {
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");

  async function handleDownload() {
    if (busy) return;
    setBusy(true);
    setStatusMessage("");
    setErrorMessage("");
    try {
      const response = await hostFetch(
        "/api/workspace/export?encoding=base64",
        { cache: "no-store" },
      );
      const payload = (await response.json()) as {
        ok?: boolean;
        filename?: string;
        mimeType?: string;
        size?: number;
        contentBase64?: string;
        error?: string;
      };
      if (!response.ok || !payload?.contentBase64) {
        throw new Error(
          payload?.error || "Could not prepare workspace backup.",
        );
      }
      const bytes = decodeBase64ToBytes(payload.contentBase64);
      const blob = new Blob([bytes], {
        type: payload.mimeType || "application/zip",
      });
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download =
        payload.filename || "omos-workspace-backup.zip";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
      const totalBytes =
        typeof payload.size === "number" && Number.isFinite(payload.size)
          ? payload.size
          : bytes.byteLength;
      const sizeKb = Math.max(1, Math.round(totalBytes / 1024));
      setStatusMessage(`Workspace backup downloaded (${sizeKb} KB).`);
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Could not download workspace backup.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="admin-panel"
      aria-labelledby="portable-workspace-backup-heading"
      style={{ marginTop: "20px" }}
    >
      <h2 id="portable-workspace-backup-heading">Portable Workspace Backup</h2>
      <p>
        Download your own portable workspace archive, including your standalone{" "}
        <code>.fossil</code> repository, My Uploads, personal Context memory,
        check-ins, and conversations. Strictly private to your account.
      </p>
      <div className="admin-health-row">
        <div>
          <strong>Full personal snapshot (.zip)</strong>
          <small>
            Contains your standalone workspace.fossil, My Uploads, personal
            memory, check-ins, and conversation transcripts. Zero tokens or
            other accounts&apos; data.
          </small>
        </div>
        <button
          type="button"
          className="workspace-button"
          disabled={busy}
          aria-busy={busy}
          onClick={() => void handleDownload()}
          style={{
            background: "var(--primary)",
            color: "var(--primary-foreground)",
            borderColor: "var(--primary)",
            fontWeight: 500,
            whiteSpace: "nowrap",
          }}
        >
          {busy ? "Preparing backup..." : "Download My Workspace"}
        </button>
      </div>
      {statusMessage && (
        <p
          role="status"
          aria-live="polite"
          style={{
            marginTop: "10px",
            color: "var(--foreground)",
            fontWeight: 500,
          }}
        >
          {statusMessage}
        </p>
      )}
      {errorMessage && (
        <p
          role="alert"
          style={{
            marginTop: "10px",
            color: "var(--destructive, #b91c1c)",
            fontWeight: 500,
          }}
        >
          {errorMessage}
        </p>
      )}
    </section>
  );
}

function ToolTraceSetting() {
  const [showToolTraces, setShowToolTraces] = useShowToolTraces();
  return (
    <div className="admin-health-row settings-toggle-row">
      <div>
        <strong>Show tool traces in chat</strong>
        <small>
          Hide raw tool calls from chat messages while keeping live working
          status visible.
        </small>
      </div>
      <label className="settings-toggle">
        <input
          type="checkbox"
          role="switch"
          aria-label="Show tool traces in chat"
          checked={showToolTraces}
          onChange={(event) => setShowToolTraces(event.target.checked)}
        />
      </label>
    </div>
  );
}

type SettingsModelChoice = {
  id: string;
  provider?: string;
  source?: string;
  model?: string;
  isDefault?: boolean;
};

function readStoredModelId(): string | null {
  try {
    const stored = window.localStorage.getItem("omos.selectedModel");
    if (stored && stored.trim()) return stored.trim();
  } catch {}
  const fromHost = selectedModel();
  return typeof fromHost === "string" && fromHost.trim()
    ? fromHost.trim()
    : null;
}

function ModelsSettings({
  initialModels,
}: {
  initialModels: SettingsModelChoice[];
}) {
  const [models, setModels] = useState<SettingsModelChoice[]>(initialModels);
  const [defaultModelId, setDefaultModelId] = useState<string | null>(null);
  const [activeModelId, setActiveModelId] = useState<string | null>(
    readStoredModelId,
  );
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    const loadModels = async () => {
      try {
        const response = await hostFetch("/api/chat/models", {
          cache: "no-store",
        });
        if (!response.ok) return;
        const payload = await response.json();
        if (!mounted) return;
        const list: SettingsModelChoice[] = Array.isArray(payload?.models)
          ? payload.models
          : initialModels;
        setModels(list);
        const def =
          typeof payload?.defaultModelId === "string" &&
          payload.defaultModelId.trim()
            ? payload.defaultModelId.trim()
            : list.find((m) => m.isDefault)?.id || list[0]?.id || null;
        setDefaultModelId(def);
        setActiveModelId((prev) => {
          const candidate = readStoredModelId() || prev;
          if (candidate && list.some((m) => m.id === candidate))
            return candidate;
          return def;
        });
      } catch {
        // Fallback to initialModels already provided by /api/native/settings.
      } finally {
        if (mounted) setLoading(false);
      }
    };
    void loadModels();

    const onChanged = (event: Event) => {
      const next = (event as CustomEvent<{ modelId?: string | null }>)?.detail
        ?.modelId;
      if (typeof next === "string" && next.trim()) {
        setActiveModelId(next.trim());
      } else {
        const stored = readStoredModelId();
        if (stored) setActiveModelId(stored);
      }
    };
    window.addEventListener("omniseedos:models-changed", onChanged);
    return () => {
      mounted = false;
      window.removeEventListener("omniseedos:models-changed", onChanged);
    };
  }, [initialModels]);

  function chooseModel(id: string) {
    try {
      window.localStorage.setItem("omos.selectedModel", id);
    } catch {}
    saveModel(id);
    setActiveModelId(id);
    setNotice(`Active chat model set to ${id}`);
    window.dispatchEvent(
      new CustomEvent("omniseedos:models-changed", {
        detail: { modelId: id },
      }),
    );
  }

  const effectiveActive = activeModelId || defaultModelId;

  return (
    <section className="admin-panel">
      <h2>Available models</h2>
      <p>
        Select the model used for new messages. Your choice applies immediately
        in the chat composer and stays saved across pages.
      </p>
      {effectiveActive && (
        <div
          className="admin-health-row"
          role="status"
          aria-live="polite"
          style={{
            marginBottom: "12px",
            padding: "10px 12px",
            borderRadius: "8px",
            background: "var(--secondary)",
            border: "1px solid var(--border)",
          }}
        >
          <div>
            <strong>Active model: {effectiveActive}</strong>
            <small>
              {notice ||
                "Used for your next message in chat. You can switch anytime here or in the chat composer."}
            </small>
          </div>
          <span className="admin-console-pill is-active">
            <i aria-hidden="true" />
            Active
          </span>
        </div>
      )}
      {!models.length && !loading && (
        <p role="status">No configured models were reported by the workspace host.</p>
      )}
      {models.map((m) => {
        const providerKey = m.provider || m.source || "";
        const providerLabel =
          providerCatalog.find((p) => p.id === providerKey)?.label ??
          providerKey;
        const isActive = effectiveActive === m.id;
        const isDefault = Boolean(m.isDefault || defaultModelId === m.id);
        return (
          <div className="admin-health-row" key={m.id}>
            <div>
              <strong
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "8px",
                  flexWrap: "wrap",
                }}
              >
                <span>{m.model || m.id}</span>
                {isActive && (
                  <span className="admin-console-pill is-active">
                    <i aria-hidden="true" />
                    Active
                  </span>
                )}
                {isDefault && (
                  <span className="admin-console-pill is-sleeping">
                    Default
                  </span>
                )}
              </strong>
              <small>{providerLabel || "Configured provider"}</small>
            </div>
            <button
              type="button"
              className="workspace-button"
              disabled={isActive}
              aria-pressed={isActive}
              onClick={() => chooseModel(m.id)}
            >
              {isActive ? "In use" : "Use this model"}
            </button>
          </div>
        );
      })}
    </section>
  );
}
