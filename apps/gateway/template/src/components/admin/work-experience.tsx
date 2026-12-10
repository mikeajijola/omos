"use client";
import { useCompanyChangeVersion } from "@/lib/ui/company-events";
import {
  workQuery,
  workAction,
  workSectionLabel,
  matchesWorkFilter,
  matchesWorkItemId,
  type WorkBindings,
} from "@/lib/ui/work-bindings";
import { companyFetch } from "@/lib/ui/company-fetch";
import { ProjectedElement } from "@/components/generative-ui/projected-element";

import {
  useOrganisationTime,
  recordedTimezoneFor,
} from "../layout/time-context";
import { useEffect, useState, type MouseEvent } from "react";
import { Link, bootstrap } from "../../bridge/client";
import { useSessionIdentity } from "../layout/app-shell";
import { useBranding } from "../../lib/ui/branding";
import {
  ArrowUpRight,
  Check,
  Clock,
  FileText,
  FolderOpen,
  GitBranch,
  Layers,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type { GraphNode, WorkItem } from "@/lib/contracts";
import { FileView } from "../native/file-view";
import {
  PersonalDocuments,
  type PersonalDocumentsSummary,
} from "../native/personal-documents";
import { MessageResponse } from "@/components/ai-elements/message";
export function WorkExperience({
  section,
  bindings,
  id,
}: {
  section: "work" | "artifacts";
  id?: string;
  bindings: WorkBindings;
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
  const changes = useCompanyChangeVersion([
    "activity",
    "documents",
    "authority",
  ]);
  const { format } = useOrganisationTime();
  const [nodes, setNodes] = useState<GraphNode[]>([]),
    [error, setError] = useState(""),
    [filter, setFilter] = useState(bindings.filters[0].id),
    [documentsTab, setDocumentsTab] = useState<"uploads" | "outputs">(
      "uploads",
    ),
    [uploadSummary, setUploadSummary] =
      useState<PersonalDocumentsSummary | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    companyFetch(workQuery(bindings.query, id), { signal: controller.signal })
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw new Error(d.error);
        if (!controller.signal.aborted) setNodes(d.nodes);
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setNodes([]);
          setError(e.message);
        }
      });
    return () => controller.abort();
  }, [id, bindings.query, changes]);
  const items = nodes.filter((n) => n.kind === bindings.kind);
  const selected = items.find((n) =>
    matchesWorkItemId(n.id, id, n.content?.path),
  );
  const work = selected?.content as unknown as WorkItem | undefined;
  const visible = items.filter((n) =>
    matchesWorkFilter(bindings, filter, n.content.status),
  );
  const workEvidencePaths = Array.isArray(work?.evidencePaths)
    ? work.evidencePaths.filter(
        (p): p is string => typeof p === "string" && !!p,
      )
    : [];
  const coveredEvidencePaths = new Set(workEvidencePaths);
  const extraEvidenceRefs = [
    ...(work?.evidence ?? []),
    ...(work?.outcomes ?? []),
  ].filter((ref) => {
    if (!ref || coveredEvidencePaths.has(ref)) return false;
    const matchedNode = nodes.find((n) =>
      matchesWorkItemId(n.id, ref, n.content?.path),
    );
    const matchedPath =
      typeof matchedNode?.content?.path === "string"
        ? matchedNode.content.path
        : "";
    if (matchedPath && coveredEvidencePaths.has(matchedPath)) return false;
    return true;
  });
  return (
    <ProjectedElement
      template="template.admin.work-experience"
      node="n0"
      count={4}
      element={
        <div>
          <ProjectedElement
            template="template.admin.work-experience"
            node="n1"
            count={1}
            element={
              <div>
                <ProjectedElement
                  template="template.admin.work-experience"
                  node="n2"
                  count={3}
                  element={
                    <span>
                      {section === "work" ? (
                        <ProjectedElement
                          template="template.admin.work-experience"
                          node="n3"
                          count={0}
                          element={<Layers size={15} />}
                        />
                      ) : (
                        <ProjectedElement
                          template="template.admin.work-experience"
                          node="n4"
                          count={0}
                          element={<FileText size={15} />}
                        />
                      )}
                      {null}
                      {null}
                    </span>
                  }
                />
              </div>
            }
          />
          <ProjectedElement
            template="template.admin.work-experience"
            node="n5"
            count={2}
            element={
              <header>
                <ProjectedElement
                  template="template.admin.work-experience"
                  node="n6"
                  count={2}
                  element={
                    <div>
                      <ProjectedElement
                        template="template.admin.work-experience"
                        node="n7"
                        count={1}
                        element={<h1>{selected?.title ?? bindings.title}</h1>}
                      />
                      <ProjectedElement
                        template="template.admin.work-experience"
                        node="n8"
                        count={1}
                        element={<p>{bindings.description}</p>}
                      />
                    </div>
                  }
                />
                <ProjectedElement
                  template="template.admin.work-experience"
                  node="n9"
                  count={2}
                  element={
                    <Link href="">
                      {`Ask ${assistantName} `}
                      <ProjectedElement
                        template="template.admin.work-experience"
                        node="n10"
                        count={0}
                        element={<ArrowUpRight size={15} />}
                      />
                    </Link>
                  }
                />
              </header>
            }
          />
          {error &&
            (section === "work" ||
              Boolean(selected) ||
              documentsTab === "outputs") && (
              <ProjectedElement
                template="template.admin.work-experience"
                node="n11"
                count={1}
                element={<div role="alert">{error}</div>}
              />
            )}
          {selected ? (
            <ProjectedElement
              template="template.admin.work-experience"
              node="n12"
              count={2}
              element={
                <div>
                  <ProjectedElement
                    template="template.admin.work-experience"
                    node="n13"
                    count={2}
                    element={
                      <Link href={workAction(bindings.actions.open)}>
                        {null}
                        {workSectionLabel(section)}
                      </Link>
                    }
                  />
                  {section === "work" ? (
                    <ProjectedElement
                      template="template.admin.work-experience"
                      node="n14"
                      count={3}
                      element={
                        <>
                          <ProjectedElement
                            template="template.admin.work-experience"
                            node="n15"
                            count={3}
                            element={
                              <div>
                                <ProjectedElement
                                  template="template.admin.work-experience"
                                  node="n16"
                                  count={0}
                                  element={<ShieldCheck size={22} />}
                                />
                                <ProjectedElement
                                  template="template.admin.work-experience"
                                  node="n17"
                                  count={2}
                                  element={
                                    <div>
                                      <ProjectedElement
                                        template="template.admin.work-experience"
                                        node="n18"
                                        count={1}
                                        element={
                                          <strong>
                                            {String(
                                              selected.content.status,
                                            ).replaceAll("_", " ")}
                                          </strong>
                                        }
                                      />
                                      <ProjectedElement
                                        template="template.admin.work-experience"
                                        node="n19"
                                        count={1}
                                        element={<p>{work?.intent}</p>}
                                      />
                                    </div>
                                  }
                                />
                                <ProjectedElement
                                  template="template.admin.work-experience"
                                  node="n20"
                                  count={2}
                                  element={
                                    <Link
                                      href={`/chat/${work?.conversationId}`}
                                    >
                                      {null}
                                      <ProjectedElement
                                        template="template.admin.work-experience"
                                        node="n21"
                                        count={0}
                                        element={<ArrowUpRight size={15} />}
                                      />
                                    </Link>
                                  }
                                />
                              </div>
                            }
                          />
                          <ProjectedElement
                            template="template.admin.work-experience"
                            node="n22"
                            count={2}
                            element={
                              <div>
                                <ProjectedElement
                                  template="template.admin.work-experience"
                                  node="n23"
                                  count={1}
                                  element={<h2>{null}</h2>}
                                />
                                {work?.steps?.map((s, i) => (
                                  <ProjectedElement
                                    template="template.admin.work-experience"
                                    node="n24"
                                    count={3}
                                    key={i}
                                    element={
                                      <div key={i}>
                                        <ProjectedElement
                                          template="template.admin.work-experience"
                                          node="n25"
                                          count={1}
                                          element={
                                            <span>
                                              {s.status === "completed" ? (
                                                <ProjectedElement
                                                  template="template.admin.work-experience"
                                                  node="n26"
                                                  count={0}
                                                  element={<Check size={17} />}
                                                />
                                              ) : (
                                                <ProjectedElement
                                                  template="template.admin.work-experience"
                                                  node="n27"
                                                  count={0}
                                                  element={<Clock size={17} />}
                                                />
                                              )}
                                            </span>
                                          }
                                        />
                                        <ProjectedElement
                                          template="template.admin.work-experience"
                                          node="n28"
                                          count={1}
                                          element={<strong>{s.label}</strong>}
                                        />
                                        <ProjectedElement
                                          template="template.admin.work-experience"
                                          node="n29"
                                          count={1}
                                          element={<small>{s.status}</small>}
                                        />
                                      </div>
                                    }
                                  />
                                ))}
                              </div>
                            }
                          />
                          <ProjectedElement
                            template="template.admin.work-experience"
                            node="n30"
                            count={3}
                            element={
                              <div>
                                <ProjectedElement
                                  template="template.admin.work-experience"
                                  node="n31"
                                  count={1}
                                  element={<h2>{null}</h2>}
                                />
                                <>
                                  {workEvidencePaths.map((evPath) => (
                                    <EvidenceFileCard
                                      key={evPath}
                                      path={evPath}
                                      artifactNode={nodes.find(
                                        (n) => n.content?.path === evPath,
                                      )}
                                    />
                                  ))}
                                  {extraEvidenceRefs.map((ref) => {
                                    const node = nodes.find((n) =>
                                      matchesWorkItemId(
                                        n.id,
                                        ref,
                                        n.content?.path,
                                      ),
                                    );
                                    if (
                                      typeof node?.content?.path === "string" &&
                                      node.content.path
                                    ) {
                                      return (
                                        <EvidenceFileCard
                                          key={ref}
                                          path={node.content.path}
                                          artifactNode={node}
                                        />
                                      );
                                    }
                                    return (
                                      <ProjectedElement
                                        template="template.admin.work-experience"
                                        node="n32"
                                        count={2}
                                        key={ref}
                                        element={
                                          <div key={ref}>
                                            <ProjectedElement
                                              template="template.admin.work-experience"
                                              node="n33"
                                              count={0}
                                              element={<Check size={17} />}
                                            />
                                            <ProjectedElement
                                              template="template.admin.work-experience"
                                              node="n34"
                                              count={2}
                                              element={
                                                <div>
                                                  <ProjectedElement
                                                    template="template.admin.work-experience"
                                                    node="n35"
                                                    count={1}
                                                    element={
                                                      <strong>
                                                        {node?.title ?? ref}
                                                      </strong>
                                                    }
                                                  />
                                                  <ProjectedElement
                                                    template="template.admin.work-experience"
                                                    node="n36"
                                                    count={1}
                                                    element={
                                                      <small>
                                                        {node?.source ??
                                                          "Company graph"}
                                                      </small>
                                                    }
                                                  />
                                                </div>
                                              }
                                            />
                                          </div>
                                        }
                                      />
                                    );
                                  })}
                                  {!workEvidencePaths.length &&
                                    !extraEvidenceRefs.length && (
                                      <p className="admin-muted">
                                        No evidence files recorded yet.
                                      </p>
                                    )}
                                </>
                                <ProjectedElement
                                  template="template.admin.work-experience"
                                  node="n37"
                                  count={2}
                                  element={
                                    <Link href="">
                                      {null}
                                      <ProjectedElement
                                        template="template.admin.work-experience"
                                        node="n38"
                                        count={0}
                                        element={<GitBranch size={15} />}
                                      />
                                    </Link>
                                  }
                                />
                              </div>
                            }
                          />
                        </>
                      }
                    />
                  ) : (
                    <ProjectedElement
                      template="template.admin.work-experience"
                      node="n39"
                      count={4}
                      element={
                        <div>
                          {selected.subtype === "uploaded_document" ? (
                            <ProjectedElement
                              template="template.admin.work-experience"
                              node="n40"
                              count={2}
                              element={
                                <>
                                  <ProjectedElement
                                    template="template.admin.work-experience"
                                    node="n41"
                                    count={5}
                                    element={
                                      <p>
                                        {String(selected.content.mimeType)}
                                        {null}
                                        {Math.ceil(
                                          Number(selected.content.size) / 1000,
                                        )}
                                        {null}
                                        {String(
                                          selected.content.extractionStatus,
                                        )}
                                      </p>
                                    }
                                  />
                                  <ProjectedElement
                                    template="template.admin.work-experience"
                                    node="n42"
                                    count={1}
                                    element={
                                      <pre
                                        style={{
                                          whiteSpace: "pre-wrap",
                                          overflowWrap: "anywhere",
                                          fontFamily: "inherit",
                                        }}
                                      >
                                        {String(
                                          selected.content.body ||
                                            "No readable text could be extracted. Download the original document below.",
                                        )}
                                      </pre>
                                    }
                                  />
                                </>
                              }
                            />
                          ) : (
                            <ProjectedElement
                              template="template.admin.work-experience"
                              node="n43"
                              count={1}
                              element={
                                <MessageResponse>
                                  {String(
                                    selected.content.markdown ??
                                      selected.content.body ??
                                      selected.content.text ??
                                      selected.content.summary ??
                                      selected.content.description ??
                                      selected.title,
                                  )}
                                </MessageResponse>
                              }
                            />
                          )}
                          <ProjectedElement
                            template="template.admin.work-experience"
                            node="n44"
                            count={5}
                            element={
                              <p>
                                {null}
                                {selected.source || "Workspace"}
                                {null}
                                {null}
                                {format(
                                  selected.createdAt,
                                  { dateStyle: "medium" },
                                  recordedTimezoneFor(selected),
                                )}
                              </p>
                            }
                          />
                          {bindings.actions.download &&
                          typeof selected.content.downloadUrl === "string" ? (
                            <ProjectedElement
                              template="template.admin.work-experience"
                              node="n45"
                              count={1}
                              element={
                                <a
                                  href={
                                    bindings.actions.download
                                      ? workAction(
                                          bindings.actions.download,
                                          selected.id,
                                        )
                                      : undefined
                                  }
                                >
                                  {selected.subtype === "uploaded_document"
                                    ? "Download original document"
                                    : "Download Markdown"}
                                </a>
                              }
                            />
                          ) : (
                            <ProjectedElement
                              template="template.admin.work-experience"
                              node="n46"
                              count={1}
                              element={<p>{null}</p>}
                            />
                          )}
                          {typeof selected.content.path === "string" && (
                            <FileView path={selected.content.path} />
                          )}
                        </div>
                      }
                    />
                  )}
                </div>
              }
            />
          ) : section === "artifacts" ? (
            <div className="documents-workspace">
              <div
                className="documents-mode-tabs"
                role="tablist"
                aria-label="Document libraries"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={documentsTab === "uploads"}
                  className={documentsTab === "uploads" ? "active" : ""}
                  onClick={() => setDocumentsTab("uploads")}
                >
                  <FolderOpen size={14} aria-hidden="true" />
                  <span>My Uploads</span>
                  {uploadSummary !== null && (
                    <span className="documents-tab-count">
                      {uploadSummary.totalFiles}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={documentsTab === "outputs"}
                  className={documentsTab === "outputs" ? "active" : ""}
                  onClick={() => setDocumentsTab("outputs")}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>Agent Outputs</span>
                  <span className="documents-tab-count">{items.length}</span>
                </button>
              </div>
              {documentsTab === "uploads" ? (
                <PersonalDocuments onSummaryChange={setUploadSummary} />
              ) : (
                <ProjectedElement
                  template="template.admin.work-experience"
                  node="n48"
                  count={3}
                  element={
                    <>
                      {bindings.filters.length > 1 && (
                        <ProjectedElement
                          template="template.admin.work-experience"
                          node="n49"
                          count={1}
                          element={
                            <div>
                              {bindings.filters.map((f) => (
                                <ProjectedElement
                                  template="template.admin.work-experience"
                                  node="n50"
                                  count={1}
                                  key={f.id}
                                  element={
                                    <button
                                      className={
                                        filter === f.id ? "active" : ""
                                      }
                                      key={f.id}
                                      onClick={() => setFilter(f.id)}
                                    >
                                      {f.label}
                                    </button>
                                  }
                                />
                              ))}
                            </div>
                          }
                        />
                      )}
                      <ProjectedElement
                        template="template.admin.work-experience"
                        node="n51"
                        count={1}
                        element={
                          <div>
                            {visible.map((n) => (
                              <ProjectedElement
                                template="template.admin.work-experience"
                                node="n52"
                                count={4}
                                key={n.id}
                                element={
                                  <Link
                                    key={n.id}
                                    href={workAction(
                                      bindings.actions.open,
                                      n.id,
                                    )}
                                  >
                                    <ProjectedElement
                                      template="template.admin.work-experience"
                                      node="n53"
                                      count={1}
                                      element={
                                        <span>
                                          <ProjectedElement
                                            template="template.admin.work-experience"
                                            node="n55"
                                            count={0}
                                            element={<FileText size={20} />}
                                          />
                                        </span>
                                      }
                                    />
                                    <ProjectedElement
                                      template="template.admin.work-experience"
                                      node="n56"
                                      count={3}
                                      element={
                                        <div>
                                          <ProjectedElement
                                            template="template.admin.work-experience"
                                            node="n57"
                                            count={1}
                                            element={<h3>{n.title}</h3>}
                                          />
                                          <ProjectedElement
                                            template="template.admin.work-experience"
                                            node="n58"
                                            count={1}
                                            element={
                                              <p>
                                                {String(
                                                  n.content.intent ??
                                                    n.content.description ??
                                                    n.content.summary ??
                                                    "Created by " +
                                                    assistantName +
                                                    " · Connected to your company graph",
                                                )}
                                              </p>
                                            }
                                          />
                                          <ProjectedElement
                                            template="template.admin.work-experience"
                                            node="n59"
                                            count={4}
                                            element={
                                              <small>
                                                {format(
                                                  n.createdAt,
                                                  {
                                                    day: "numeric",
                                                    month: "short",
                                                  },
                                                  recordedTimezoneFor(n),
                                                )}
                                                {null}
                                                {null}
                                                {String(
                                                  n.content.owner ?? assistantName,
                                                )}
                                              </small>
                                            }
                                          />
                                        </div>
                                      }
                                    />
                                    <ProjectedElement
                                      template="template.admin.work-experience"
                                      node="n60"
                                      count={1}
                                      element={
                                        <span>
                                          {String(
                                            n.content.status ??
                                              n.content.type ??
                                              "document",
                                          ).replaceAll("_", " ")}
                                        </span>
                                      }
                                    />
                                    <ProjectedElement
                                      template="template.admin.work-experience"
                                      node="n61"
                                      count={0}
                                      element={<ArrowUpRight size={17} />}
                                    />
                                  </Link>
                                }
                              />
                            ))}
                          </div>
                        }
                      />
                      {!visible.length && (
                        <ProjectedElement
                          template="template.admin.work-experience"
                          node="n62"
                          count={4}
                          element={
                            <div>
                              <ProjectedElement
                                template="template.admin.work-experience"
                                node="n63"
                                count={0}
                                element={<Layers size={30} />}
                              />
                              <ProjectedElement
                                template="template.admin.work-experience"
                                node="n64"
                                count={1}
                                element={<h3>{null}</h3>}
                              />
                              <ProjectedElement
                                template="template.admin.work-experience"
                                node="n65"
                                count={1}
                                element={
                                  <p>{`Ask ${assistantName} to review company health, prepare a report, or deploy a release.`}</p>
                                }
                              />
                              <ProjectedElement
                                template="template.admin.work-experience"
                                node="n66"
                                count={1}
                                element={<Link href="">{null}</Link>}
                              />
                            </div>
                          }
                        />
                      )}
                    </>
                  }
                />
              )}
            </div>
          ) : (
            <ProjectedElement
              template="template.admin.work-experience"
              node="n48"
              count={3}
              element={
                <>
                  {bindings.filters.length > 1 && (
                    <ProjectedElement
                      template="template.admin.work-experience"
                      node="n49"
                      count={1}
                      element={
                        <div>
                          {bindings.filters.map((f) => (
                            <ProjectedElement
                              template="template.admin.work-experience"
                              node="n50"
                              count={1}
                              key={f.id}
                              element={
                                <button
                                  className={filter === f.id ? "active" : ""}
                                  key={f.id}
                                  onClick={() => setFilter(f.id)}
                                >
                                  {f.label}
                                </button>
                              }
                            />
                          ))}
                        </div>
                      }
                    />
                  )}
                  <ProjectedElement
                    template="template.admin.work-experience"
                    node="n51"
                    count={1}
                    element={
                      <div>
                        {visible.map((n) => (
                          <ProjectedElement
                            template="template.admin.work-experience"
                            node="n52"
                            count={4}
                            key={n.id}
                            element={
                              <Link
                                key={n.id}
                                href={workAction(bindings.actions.open, n.id)}
                              >
                                <ProjectedElement
                                  template="template.admin.work-experience"
                                  node="n53"
                                  count={1}
                                  element={
                                    <span>
                                      {section === "work" ? (
                                        <ProjectedElement
                                          template="template.admin.work-experience"
                                          node="n54"
                                          count={0}
                                          element={<Layers size={20} />}
                                        />
                                      ) : (
                                        <ProjectedElement
                                          template="template.admin.work-experience"
                                          node="n55"
                                          count={0}
                                          element={<FileText size={20} />}
                                        />
                                      )}
                                    </span>
                                  }
                                />
                                <ProjectedElement
                                  template="template.admin.work-experience"
                                  node="n56"
                                  count={3}
                                  element={
                                    <div>
                                      <ProjectedElement
                                        template="template.admin.work-experience"
                                        node="n57"
                                        count={1}
                                        element={<h3>{n.title}</h3>}
                                      />
                                      <ProjectedElement
                                        template="template.admin.work-experience"
                                        node="n58"
                                        count={1}
                                        element={
                                          <p>
                                            {String(
                                              n.content.intent ??
                                                n.content.description ??
                                                n.content.summary ??
                                                `Created by ${assistantName} · Connected to your company graph`,
                                            )}
                                          </p>
                                        }
                                      />
                                      <ProjectedElement
                                        template="template.admin.work-experience"
                                        node="n59"
                                        count={4}
                                        element={
                                          <small>
                                            {format(
                                              n.createdAt,
                                              {
                                                day: "numeric",
                                                month: "short",
                                              },
                                              recordedTimezoneFor(n),
                                            )}
                                            {null}
                                            {null}
                                            {String(n.content.owner ?? assistantName)}
                                          </small>
                                        }
                                      />
                                    </div>
                                  }
                                />
                                <ProjectedElement
                                  template="template.admin.work-experience"
                                  node="n60"
                                  count={1}
                                  element={
                                    <span>
                                      {String(
                                        n.content.status ??
                                          n.content.type ??
                                          "document",
                                      ).replaceAll("_", " ")}
                                    </span>
                                  }
                                />
                                <ProjectedElement
                                  template="template.admin.work-experience"
                                  node="n61"
                                  count={0}
                                  element={<ArrowUpRight size={17} />}
                                />
                              </Link>
                            }
                          />
                        ))}
                      </div>
                    }
                  />
                  {!visible.length && (
                    <ProjectedElement
                      template="template.admin.work-experience"
                      node="n62"
                      count={4}
                      element={
                        <div>
                          <ProjectedElement
                            template="template.admin.work-experience"
                            node="n63"
                            count={0}
                            element={<Layers size={30} />}
                          />
                          <ProjectedElement
                            template="template.admin.work-experience"
                            node="n64"
                            count={1}
                            element={<h3>{null}</h3>}
                          />
                          <ProjectedElement
                            template="template.admin.work-experience"
                            node="n65"
                            count={1}
                            element={
                              <p>{`Ask ${assistantName} to review company health, prepare a report, or deploy a release.`}</p>
                            }
                          />
                          <ProjectedElement
                            template="template.admin.work-experience"
                            node="n66"
                            count={1}
                            element={<Link href="">{null}</Link>}
                          />
                        </div>
                      }
                    />
                  )}
                </>
              }
            />
          )}
        </div>
      }
    />
  );
}

function EvidenceFileCard({
  path,
  artifactNode,
}: {
  path: string;
  artifactNode?: GraphNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const label = artifactNode?.title || path.split("/").pop() || path;
  return (
    <details
      className="work-evidence-item"
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="work-evidence-summary">
        <FileText size={16} aria-hidden="true" />
        <div className="work-evidence-meta">
          <strong>{label}</strong>
          <small>{path}</small>
        </div>
        {artifactNode && (
          <Link
            className="admin-text-link"
            href={workAction("artifact.open", artifactNode.id)}
            onClick={(event: MouseEvent) => event.stopPropagation()}
          >
            Open <ArrowUpRight size={13} />
          </Link>
        )}
      </summary>
      {expanded && (
        <div className="work-evidence-body">
          <FileView path={path} />
        </div>
      )}
    </details>
  );
}
