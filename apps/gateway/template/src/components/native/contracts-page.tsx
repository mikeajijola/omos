import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  CheckCircle2,
  Eye,
  FileCheck2,
  Lock,
  Play,
  Search,
  Send,
  ShieldCheck,
  X,
} from "lucide-react";
import { hostFetch, navigate } from "../../bridge/client";

export type CompanyContractItem = {
  id: string;
  title: string;
  description: string;
  realisationId?: string;
  contributedBy?: string;
  contributedByActorId?: string | null;
  approvedAt?: string | null;
  trunkRevision?: string;
  scope: "company";
  rubricMarkdown?: string;
};

export type LocalDraftItem = {
  id: string;
  title: string;
  description: string;
  scope: "local";
  canPromote?: boolean;
  rubricMarkdown?: string;
};

export type PersonalMemoryItem = {
  path: string;
  title?: string;
  technical?: boolean;
  content?: string;
  bytes?: number;
  scope?: string;
};

export type ContractsPayload = {
  actorId?: string;
  companyContracts?: CompanyContractItem[];
  localDrafts?: LocalDraftItem[];
  personalMemory?: PersonalMemoryItem[];
};

type InspectableContract = CompanyContractItem | LocalDraftItem;

function stripFrontmatter(markdown: string): string {
  return String(markdown || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={`b-${key++}`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(<code key={`c-${key++}`}>{token.slice(1, -1)}</code>);
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function PlaybookMarkdownView({ markdown }: { markdown: string }) {
  const body = stripFrontmatter(markdown).trim();
  if (!body) {
    return (
      <p className="contracts-empty-copy">
        No structured playbook details are attached to this contract yet.
      </p>
    );
  }

  const lines = body.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push(
        <pre key={`code-${key++}`} className="contracts-md-pre">
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Horizontal rule
    if (/^([-*_]){3,}$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${key++}`} className="contracts-md-hr" />);
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = renderInlineMarkdown(headingMatch[2].trim());
      if (level === 1) {
        blocks.push(
          <h3 key={`h-${key++}`} className="contracts-md-h1">
            {content}
          </h3>,
        );
      } else if (level === 2) {
        blocks.push(
          <h4 key={`h-${key++}`} className="contracts-md-h2">
            {content}
          </h4>,
        );
      } else {
        blocks.push(
          <h5 key={`h-${key++}`} className="contracts-md-h3">
            {content}
          </h5>,
        );
      }
      i += 1;
      continue;
    }

    // Checklist items (- [ ] or - [x])
    if (/^[-*+]\s+\[([ xX])\]\s+/.test(trimmed)) {
      const items: Array<{ checked: boolean; text: string }> = [];
      while (i < lines.length) {
        const m = lines[i].trim().match(/^[-*+]\s+\[([ xX])\]\s+(.+)$/);
        if (!m) break;
        items.push({ checked: m[1].toLowerCase() === "x", text: m[2].trim() });
        i += 1;
      }
      blocks.push(
        <ul key={`chk-${key++}`} className="contracts-md-checklist">
          {items.map((item, idx) => (
            <li key={idx}>
              <span
                className={`contracts-check-box ${item.checked ? "is-checked" : ""}`}
                aria-hidden="true"
              >
                {item.checked ? "✓" : ""}
              </span>
              <span>{renderInlineMarkdown(item.text)}</span>
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = lines[i].trim().match(/^[-*+]\s+(.+)$/);
        if (!m) break;
        items.push(m[1].trim());
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${key++}`} className="contracts-md-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = lines[i].trim().match(/^\d+\.\s+(.+)$/);
        if (!m) break;
        items.push(m[1].trim());
        i += 1;
      }
      blocks.push(
        <ol key={`ol-${key++}`} className="contracts-md-olist">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push(
        <blockquote key={`q-${key++}`} className="contracts-md-quote">
          {renderInlineMarkdown(quoteLines.join(" "))}
        </blockquote>,
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const t = lines[i].trim();
      if (
        !t ||
        t.startsWith("#") ||
        t.startsWith("```") ||
        t.startsWith(">") ||
        /^[-*+]\s+/.test(t) ||
        /^\d+\.\s+/.test(t) ||
        /^([-*_]){3,}$/.test(t)
      ) {
        break;
      }
      paraLines.push(t);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push(
        <p key={`p-${key++}`} className="contracts-md-p">
          {renderInlineMarkdown(paraLines.join(" "))}
        </p>,
      );
    }
  }

  return <div className="contracts-md-body">{blocks}</div>;
}

function formatShortDate(iso?: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  try {
    return new Date(ms).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return "";
  }
}

function dispatchPrefillToChat(text: string) {
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage?.setItem("omniseed:pending-chat-prefill", text);
    } catch {}
    window.dispatchEvent(
      new CustomEvent("omniseed:prefill-chat", {
        detail: { text, newConversation: true },
      }),
    );
  }
  navigate("/chat");
}

export function buildRunContractPrompt(contract: CompanyContractItem): string {
  return `Run the approved company contract "${contract.title}" (${contract.id}). Follow every verification gate and mandatory sign-off requirement in the playbook. Ask me for any source material or parameters you need before starting.`;
}

export function buildSubmitDraftPrompt(draft: LocalDraftItem): string {
  return `Distill and promote my private local contract "${draft.title}" (${draft.id}) to Company Capabilities for Fleet Admin approval.`;
}

export function ContractsPage({
  initialData = null,
}: {
  initialData?: ContractsPayload | null;
}) {
  const [data, setData] = useState<ContractsPayload | null>(initialData);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [selectedContributor, setSelectedContributor] = useState<string>("All");
  const [mobileTab, setMobileTab] = useState<"company" | "drafts">("company");
  const [inspected, setInspected] = useState<InspectableContract | null>(null);

  useEffect(() => {
    if (initialData) return;
    const controller = new AbortController();
    hostFetch("/api/contracts", { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) {
          throw new Error(body?.error || "Could not load contracts.");
        }
        setData(body);
      })
      .catch((cause) => {
        if (cause?.name !== "AbortError") {
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not load contracts.",
          );
        }
      });
    return () => controller.abort();
  }, [initialData]);

  useEffect(() => {
    if (!inspected || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setInspected(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inspected]);

  const companyContracts = data?.companyContracts ?? [];
  const localDrafts = data?.localDrafts ?? [];

  const contributors = useMemo(() => {
    const unique = new Set<string>();
    for (const item of companyContracts) {
      const name = String(item.contributedBy || "").trim();
      if (name) unique.add(name);
    }
    return [...unique].sort((a, b) => a.localeCompare(b));
  }, [companyContracts]);

  const normalizedQuery = query.trim().toLowerCase();
  const matchesQuery = (fields: Array<string | undefined | null>) => {
    if (!normalizedQuery) return true;
    return fields.some((value) =>
      String(value ?? "")
        .toLowerCase()
        .includes(normalizedQuery),
    );
  };

  const filteredCompanyContracts = companyContracts.filter((item) => {
    if (
      selectedContributor !== "All" &&
      String(item.contributedBy || "").trim() !== selectedContributor
    ) {
      return false;
    }
    return matchesQuery([
      item.title,
      item.id,
      item.description,
      item.realisationId,
      item.contributedBy,
    ]);
  });

  const filteredLocalDrafts = localDrafts.filter((item) =>
    matchesQuery([item.title, item.id, item.description]),
  );

  return (
    <div
      className="admin-page contracts-page"
      data-ui-source="ui/src/components/native/contracts-page.tsx"
    >
      <div className="admin-topline">YOUR WORKSPACE</div>
      <header className="admin-heading contracts-header">
        <div>
          <h1>Contracts</h1>
          <p>Approved company contracts and your private local drafts.</p>
        </div>
        <div className="contracts-search-box">
          <Search
            size={15}
            className="contracts-search-icon"
            aria-hidden="true"
          />
          <input
            type="search"
            aria-label="Search contracts and drafts"
            placeholder="Search contracts and drafts..."
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </header>

      <div
        className="contracts-mobile-tabs"
        role="tablist"
        aria-label="Contract sections"
      >
        <button
          type="button"
          role="tab"
          id="contracts-tab-company"
          aria-selected={mobileTab === "company"}
          aria-controls="company-contracts-panel"
          className={`contracts-mobile-tab ${mobileTab === "company" ? "is-active" : ""}`}
          onClick={() => setMobileTab("company")}
        >
          <span>Company Contracts</span>{" "}
          <span className="contracts-mobile-tab-count">
            ({filteredCompanyContracts.length})
          </span>
        </button>
        <button
          type="button"
          role="tab"
          id="contracts-tab-drafts"
          aria-selected={mobileTab === "drafts"}
          aria-controls="local-drafts-panel"
          className={`contracts-mobile-tab ${mobileTab === "drafts" ? "is-active" : ""}`}
          onClick={() => setMobileTab("drafts")}
        >
          <span>My Local Drafts</span>{" "}
          <span className="contracts-mobile-tab-count">
            ({filteredLocalDrafts.length})
          </span>
        </button>
      </div>

      {error && (
        <p role="alert" className="contracts-alert">
          {error}
        </p>
      )}

      <div className="contracts-columns" data-mobile-tab={mobileTab}>
        <section
          id="company-contracts-panel"
          className={`contracts-section contracts-section-company ${mobileTab === "company" ? "is-mobile-active" : "is-mobile-hidden"}`}
          aria-labelledby="company-contracts-heading"
        >
          <div className="contracts-section-header">
            <div className="contracts-section-title-group">
              <h2 id="company-contracts-heading">Company Contracts</h2>
              <span
                className="contracts-count-badge"
                aria-label={`${filteredCompanyContracts.length} company contracts`}
              >
                {filteredCompanyContracts.length}
              </span>
              <span className="contracts-pill contracts-pill-canonical">
                <ShieldCheck size={12} aria-hidden="true" />
                Canonical Company Truth
              </span>
            </div>
          </div>

          {contributors.length > 1 && (
            <div
              className="contracts-filter-row"
              role="group"
              aria-label="Filter by contributor"
            >
              {["All", ...contributors].map((name) => {
                const active = selectedContributor === name;
                return (
                  <button
                    key={name}
                    type="button"
                    className={`contracts-filter-pill ${active ? "is-active" : ""}`}
                    aria-pressed={active}
                    onClick={() => setSelectedContributor(name)}
                  >
                    {name}
                  </button>
                );
              })}
            </div>
          )}

          {!data ? (
            <div className="contracts-empty-state">
              <p>Loading company contracts...</p>
            </div>
          ) : filteredCompanyContracts.length === 0 ? (
            <div className="contracts-empty-state">
              <FileCheck2 size={20} aria-hidden="true" />
              <p>
                {normalizedQuery || selectedContributor !== "All"
                  ? "No company contracts match your current search or filter."
                  : "No approved company contracts are published yet. Approved team workflows promoted through Fleet Admin will appear here automatically."}
              </p>
            </div>
          ) : (
            <div className="contracts-grid contracts-grid-company">
              {filteredCompanyContracts.map((contract) => {
                const shortRev = contract.trunkRevision
                  ? contract.trunkRevision.slice(0, 8)
                  : "";
                const approvedDate = formatShortDate(contract.approvedAt);
                return (
                  <article
                    key={contract.id}
                    className="contracts-card contracts-card-company"
                  >
                    <div className="contracts-card-top">
                      <h3 className="contracts-card-title">{contract.title}</h3>
                      <span className="contracts-pill contracts-pill-approved">
                        <CheckCircle2 size={11} aria-hidden="true" />
                        Approved
                      </span>
                    </div>
                    <p className="contracts-card-desc">
                      {contract.description ||
                        "Verified company contract ready to run in chat."}
                    </p>
                    <div className="contracts-card-meta">
                      <span>
                        Contributed by {contract.contributedBy || "Company"}
                      </span>
                      {shortRev && (
                        <span
                          className="contracts-rev-tag"
                          title={contract.trunkRevision}
                        >
                          rev {shortRev}
                        </span>
                      )}
                      {approvedDate && <span>{approvedDate}</span>}
                    </div>
                    <div className="contracts-card-actions">
                      <button
                        type="button"
                        className="contracts-btn contracts-btn-secondary"
                        onClick={() => setInspected(contract)}
                      >
                        <Eye size={14} aria-hidden="true" />
                        Inspect
                      </button>
                      <button
                        type="button"
                        className="contracts-btn contracts-btn-primary"
                        onClick={() =>
                          dispatchPrefillToChat(
                            buildRunContractPrompt(contract),
                          )
                        }
                      >
                        <Play size={14} aria-hidden="true" />
                        Run in Chat
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <section
          id="local-drafts-panel"
          className={`contracts-section contracts-section-drafts ${mobileTab === "drafts" ? "is-mobile-active" : "is-mobile-hidden"}`}
          aria-labelledby="local-drafts-heading"
        >
          <div className="contracts-section-header">
            <div className="contracts-section-title-group">
              <h2 id="local-drafts-heading">My Local Drafts</h2>
              <span
                className="contracts-count-badge"
                aria-label={`${filteredLocalDrafts.length} local drafts`}
              >
                {filteredLocalDrafts.length}
              </span>
              <span className="contracts-pill contracts-pill-private">
                <Lock size={11} aria-hidden="true" />
                Private to you · Local-First
              </span>
            </div>
          </div>

          {!data ? (
            <div className="contracts-empty-state">
              <p>Loading your private drafts...</p>
            </div>
          ) : filteredLocalDrafts.length === 0 ? (
            <div className="contracts-empty-state">
              <Lock size={18} aria-hidden="true" />
              <p>
                {normalizedQuery
                  ? "No local drafts match your search."
                  : "No private local drafts yet. Workflows you refine in your own workspace appear here until you submit them for company approval."}
              </p>
            </div>
          ) : (
            <div className="contracts-drafts-stack">
              {filteredLocalDrafts.map((draft) => (
                <article
                  key={draft.id}
                  className="contracts-card contracts-card-draft"
                >
                  <div className="contracts-card-top">
                    <h3 className="contracts-card-title">{draft.title}</h3>
                    <span className="contracts-pill contracts-pill-draft">
                      Local Draft
                    </span>
                  </div>
                  <p className="contracts-card-desc">
                    {draft.description ||
                      "Private draft workflow stored only in your workspace."}
                  </p>
                  <div className="contracts-card-meta">
                    <span>Private workspace</span>
                    <span className="contracts-rev-tag">{draft.id}</span>
                  </div>
                  <div className="contracts-card-actions">
                    <button
                      type="button"
                      className="contracts-btn contracts-btn-secondary"
                      onClick={() => setInspected(draft)}
                    >
                      <Eye size={14} aria-hidden="true" />
                      Inspect
                    </button>
                    <button
                      type="button"
                      className="contracts-btn contracts-btn-primary"
                      onClick={() =>
                        dispatchPrefillToChat(buildSubmitDraftPrompt(draft))
                      }
                    >
                      <Send size={14} aria-hidden="true" />
                      Submit to Company
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>

      {inspected &&
        (() => {
          const drawerModal = (
            <div
              className="contracts-modal-backdrop contracts-drawer-backdrop"
              role="dialog"
              aria-modal="true"
              aria-labelledby="contract-inspect-title"
              onClick={(event) => {
                if (event.target === event.currentTarget) setInspected(null);
              }}
            >
              <div className="contracts-drawer">
                <header className="contracts-drawer-header">
                  <div className="contracts-drawer-heading">
                    <div className="contracts-drawer-badges">
                      {inspected.scope === "company" ? (
                        <span className="contracts-pill contracts-pill-approved">
                          <CheckCircle2 size={11} aria-hidden="true" />
                          Approved Company Contract
                        </span>
                      ) : (
                        <span className="contracts-pill contracts-pill-private">
                          <Lock size={11} aria-hidden="true" />
                          Private Local Draft
                        </span>
                      )}
                      <span className="contracts-rev-tag">{inspected.id}</span>
                    </div>
                    <h2 id="contract-inspect-title">{inspected.title}</h2>
                    {inspected.description && (
                      <p className="contracts-drawer-subtitle">
                        {inspected.description}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    className="contracts-drawer-close"
                    aria-label="Close contract details"
                    onClick={() => setInspected(null)}
                  >
                    <X size={18} />
                  </button>
                </header>

                {inspected.scope === "company" && (
                  <div className="contracts-drawer-meta">
                    <span>
                      Contributed by {inspected.contributedBy || "Company"}
                    </span>
                    {inspected.realisationId && (
                      <span>Specialist: {inspected.realisationId}</span>
                    )}
                    {inspected.trunkRevision && (
                      <span>Trunk: {inspected.trunkRevision.slice(0, 12)}</span>
                    )}
                    {inspected.approvedAt && (
                      <span>Approved {formatShortDate(inspected.approvedAt)}</span>
                    )}
                  </div>
                )}

                <div className="contracts-drawer-content">
                  <PlaybookMarkdownView markdown={inspected.rubricMarkdown || ""} />
                </div>

                <footer className="contracts-drawer-footer">
                  <button
                    type="button"
                    className="contracts-btn contracts-btn-secondary"
                    onClick={() => setInspected(null)}
                  >
                    Close
                  </button>
                  {inspected.scope === "company" ? (
                    <button
                      type="button"
                      className="contracts-btn contracts-btn-primary"
                      onClick={() => {
                        const prompt = buildRunContractPrompt(inspected);
                        setInspected(null);
                        dispatchPrefillToChat(prompt);
                      }}
                    >
                      <Play size={14} aria-hidden="true" />
                      Run in Chat
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="contracts-btn contracts-btn-primary"
                      onClick={() => {
                        const prompt = buildSubmitDraftPrompt(inspected);
                        setInspected(null);
                        dispatchPrefillToChat(prompt);
                      }}
                    >
                      <Send size={14} aria-hidden="true" />
                      Submit to Company
                    </button>
                  )}
                </footer>
              </div>
            </div>
          );
          return typeof document !== "undefined"
            ? createPortal(drawerModal, document.body)
            : drawerModal;
        })()}
    </div>
  );
}

export const Context = ContractsPage;
export default ContractsPage;
