"use client";
import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, AlertCircle, Loader2 } from "lucide-react";
import { companyFetch } from "@/lib/ui/company-fetch";
import { useShowToolTraces } from "@/lib/ui/tool-trace-pref";
import { MessageResponse } from "@/components/ai-elements/message";
import { Link } from "../../bridge/client";

export type ActivityStepLike = {
  id?: string;
  title?: string;
  name?: string;
  status?: string;
  data?: {
    path?: string;
    action?: string;
    progress?: string;
    summary?: string;
    output?: string;
  };
};

export type HumanizedStep = {
  id: string;
  label: string;
  detail?: string;
  state: "running" | "completed" | "failed" | "pending";
};

function shortBasename(filePath?: string): string | undefined {
  if (!filePath || typeof filePath !== "string") return undefined;
  const clean = filePath.trim().replace(/\/+$/, "");
  if (!clean) return undefined;
  const parts = clean.split("/");
  return parts[parts.length - 1] || clean;
}

export function humanizeActivityStep(
  step: ActivityStepLike,
  index = 0,
): HumanizedStep {
  const rawName = String(step.title || step.name || "").trim();
  const key = rawName.toLowerCase();
  const action = String(step.data?.action || "").trim().toLowerCase();
  const fileLabel = shortBasename(step.data?.path);
  const rawStatus = String(step.status || "completed").toLowerCase();

  let state: HumanizedStep["state"] = "completed";
  if (["running", "in_progress", "starting", "active"].includes(rawStatus)) {
    state = "running";
  } else if (["pending", "queued", "planned"].includes(rawStatus)) {
    state = "pending";
  } else if (
    ["failed", "error", "denied", "cancelled", "canceled"].includes(rawStatus)
  ) {
    state = "failed";
  }

  let label = "Working on step";
  if (/web.?search|search_web/.test(key)) {
    label = "Searching the web";
  } else if (/web.?fetch|fetch_url|http/.test(key)) {
    label = "Reading web page";
  } else if (/browser|navigate|snapshot|screenshot|click|fill/.test(key)) {
    label = "Working in browser";
  } else if (/^(read_file|view_file|read)$/.test(key)) {
    label = "Reading file";
  } else if (/^(write_file|create_file|write)$/.test(key)) {
    label = "Writing file";
  } else if (/^(edit_file|patch_file|apply_patch|edit)$/.test(key)) {
    label = "Editing file";
  } else if (/glob|find_files|list_files|list_dir/.test(key)) {
    label = "Browsing workspace files";
  } else if (/grep|search_files|ripgrep/.test(key)) {
    label = "Searching workspace";
  } else if (key === "fossil_workspace") {
    if (action === "read") label = "Reading workspace";
    else if (action === "write") label = "Updating workspace";
    else if (action === "checkpoint" || action === "commit")
      label = "Saving checkpoint";
    else if (action === "publish") label = "Publishing changes";
    else if (action === "restore_ui") label = "Restoring interface";
    else label = "Updating workspace";
  } else if (key === "workspace_content") {
    label = "Reading workspace content";
  } else if (/shell|bash|exec|run_command|terminal/.test(key)) {
    label = "Running command";
  } else if (/schedule|calendar/.test(key)) {
    label = "Updating schedule";
  } else if (/background|spawn|delegate|worker/.test(key)) {
    label = "Running background task";
  } else if (/verify|test|review|check|audit/.test(key)) {
    label = "Verifying results";
  } else if (rawName) {
    const cleaned = rawName.replace(/[._-]+/g, " ").replace(/\s+/g, " ").trim();
    label = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }

  const progressNote =
    typeof step.data?.progress === "string" && step.data.progress.trim()
      ? step.data.progress.trim().split(/\r?\n/)[0].slice(0, 80)
      : undefined;

  return {
    id: step.id || `step-${index}`,
    label,
    detail: fileLabel || progressNote,
    state,
  };
}

export function formatElapsedDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${minutes}:${pad(seconds)}`;
}

export function summarizeTaskProgress(
  steps: ActivityStepLike[],
  options: {
    waitingForInput?: boolean;
    statusLabel?: string;
    completed?: boolean;
  } = {},
) {
  const humanized = steps.map((step, index) => humanizeActivityStep(step, index));
  const total = humanized.length;
  const completedCount = humanized.filter((s) => s.state === "completed").length;
  const failedCount = humanized.filter((s) => s.state === "failed").length;
  let activeIndex = -1;
  for (let i = humanized.length - 1; i >= 0; i--) {
    if (humanized[i].state === "running") {
      activeIndex = i;
      break;
    }
  }
  const activeStep = activeIndex >= 0 ? humanized[activeIndex] : null;
  const latestStep = activeStep || humanized[humanized.length - 1] || null;
  const stepNumber =
    activeIndex >= 0 ? activeIndex + 1 : Math.max(total, 1);

  let headline = "Working on your request";
  if (options.waitingForInput) {
    headline = "Waiting for your decision";
  } else if (options.completed) {
    headline =
      total > 0
        ? `Completed ${total} step${total === 1 ? "" : "s"}`
        : "Completed";
  } else if (activeStep) {
    const stepText = activeStep.detail
      ? `${activeStep.label} (${activeStep.detail})`
      : activeStep.label;
    headline = `Working · Step ${stepNumber} · ${stepText}`;
  } else if (latestStep && total > 0) {
    const cleanStatus =
      options.statusLabel &&
      !["running", "working", "completed"].includes(
        options.statusLabel.toLowerCase(),
      )
        ? options.statusLabel
        : latestStep.label;
    headline = `Working · Step ${total} · ${cleanStatus}`;
  } else if (
    options.statusLabel &&
    !["running", "completed"].includes(options.statusLabel.toLowerCase())
  ) {
    headline = options.statusLabel;
  }

  const percent = options.completed
    ? 100
    : total === 0
      ? 18
      : Math.min(
          94,
          Math.max(
            14,
            Math.round(((completedCount + (activeStep ? 0.5 : 0.25)) / Math.max(total, 1)) * 100),
          ),
        );

  return {
    steps: humanized,
    total,
    completedCount,
    failedCount,
    activeStep,
    stepNumber,
    headline,
    percent,
  };
}

function workerStateLabel(state: string, hasPending: boolean): string {
  if (hasPending) return "Waiting on you";
  switch (String(state || "").toLowerCase()) {
    case "completed":
      return "Verified and published";
    case "running":
    case "starting":
      return "In progress";
    case "queued":
      return "Queued";
    case "waiting":
      return "Paused";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return "Needs attention";
    default:
      return state || "Active";
  }
}

function workerPillClass(state: string, hasPending: boolean): string {
  if (hasPending) return "admin-console-pill is-warn";
  switch (String(state || "").toLowerCase()) {
    case "completed":
      return "admin-console-pill is-active";
    case "running":
    case "starting":
    case "queued":
      return "admin-console-pill is-warn";
    case "failed":
    case "cancelled":
      return "admin-console-pill is-revoked";
    default:
      return "admin-console-pill is-sleeping";
  }
}

type Worker = {
  record: {
    task: string;
    state: string;
    generation: number;
    reason: string;
    publication_revision?: string;
    created_at_ms?: number;
    updated_at_ms?: number;
  };
  text: string;
  progress?: string;
  error?: string;
  tools: {
    id: string;
    name: string;
    title?: string;
    status: string;
    data?: { path?: string; action?: string; progress?: string; summary?: string };
  }[];
  pending: {
    kind: string;
    request_id: number;
    prompt?: string;
    questions?: { question: string; options?: { label: string }[] }[];
  }[];
};

export function BackgroundContracts({ session }: { session?: string }) {
  const [showToolTraces] = useShowToolTraces();
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [error, setError] = useState("");
  const [sending, setSending] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const startedAtByTask = useRef(new Map<string, number>());

  const hasActiveWorker = workers.some((w) =>
    ["queued", "starting", "running"].includes(w.record.state),
  );

  useEffect(() => {
    if (!hasActiveWorker) return;
    const interval = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [hasActiveWorker]);

  useEffect(() => {
    if (!session) {
      setWorkers([]);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await companyFetch(
          `/api/background?session=${encodeURIComponent(session!)}`,
        );
        if (response.status === 404) {
          if (active) setWorkers([]);
          return;
        }
        const data = await response.json();
        if (!response.ok)
          throw Error(data.error || "Could not read background work");
        if (active) {
          const list: Worker[] = data.workers || [];
          const observedAt = Date.now();
          for (const item of list) {
            if (!startedAtByTask.current.has(item.record.task)) {
              startedAtByTask.current.set(
                item.record.task,
                item.record.created_at_ms || observedAt,
              );
            }
          }
          setWorkers(list);
          setError("");
        }
      } catch (failure) {
        if (active)
          setError(
            failure instanceof Error
              ? failure.message
              : "Background progress is unavailable",
          );
      } finally {
        if (active) timer = setTimeout(poll, 1000);
      }
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [session]);

  async function control(worker: Worker, action: string, fields: object = {}) {
    setSending(worker.record.task);
    setError("");
    try {
      const response = await companyFetch("/api/background", {
        method: "POST",
        body: JSON.stringify({
          action,
          task: worker.record.task,
          generation: worker.record.generation,
          operation: crypto.randomUUID().replaceAll("-", "").padEnd(64, "0"),
          ...fields,
        }),
      });
      const data = await response.json();
      if (!response.ok)
        throw Error(data.error || "The worker did not accept this control");
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Could not control background work",
      );
    } finally {
      setSending(null);
    }
  }

  if (!workers.length && !error) return null;
  return (
    <aside className="background-contracts" aria-label="Background tasks">
      {error && <p role="alert">{error}</p>}
      {workers.map((worker) => {
        const { record } = worker;
        const busy = sending === record.task;
        const isActive = ["queued", "starting", "running"].includes(
          record.state,
        );
        const hasPending = worker.pending.length > 0;
        const summary = summarizeTaskProgress(worker.tools || [], {
          waitingForInput: hasPending,
          completed: record.state === "completed",
        });
        const startedAt =
          startedAtByTask.current.get(record.task) ||
          record.created_at_ms ||
          nowMs;
        const elapsedSeconds = Math.max(
          0,
          Math.floor((nowMs - startedAt) / 1000),
        );

        return (
          <details
            key={record.task}
            open={isActive || record.state === "waiting" || hasPending}
          >
            <summary
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "10px",
                flexWrap: "wrap",
              }}
            >
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "8px",
                  minWidth: 0,
                  flex: "1 1 200px",
                }}
              >
                <span className={workerPillClass(record.state, hasPending)}>
                  <i aria-hidden="true" />
                  {workerStateLabel(record.state, hasPending)}
                </span>
                <span
                  style={{
                    fontSize: "12px",
                    fontWeight: 500,
                    minWidth: 0,
                    overflowWrap: "anywhere",
                    wordBreak: "break-word",
                  }}
                >
                  {isActive || hasPending
                    ? summary.headline
                    : `Background task · ${summary.total > 0 ? `${summary.completedCount} of ${summary.total} steps done` : record.task.slice(0, 8)}`}
                </span>
              </span>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "10px",
                  fontSize: "11px",
                  color: "var(--muted-foreground)",
                }}
              >
                {isActive && (
                  <span aria-label="Elapsed time">
                    {formatElapsedDuration(elapsedSeconds)}
                  </span>
                )}
                {summary.total > 0 && (
                  <span>
                    {summary.completedCount}/{summary.total} steps
                  </span>
                )}
                <Link
                  href={`/work/${encodeURIComponent(record.task)}`}
                  onClick={(event: any) => event.stopPropagation()}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "3px",
                    fontWeight: 500,
                    color: "var(--primary)",
                    textDecoration: "none",
                  }}
                >
                  Open in Work
                  <ArrowUpRight size={12} aria-hidden="true" />
                </Link>
              </span>
            </summary>

            {(isActive || record.state === "completed") && (
              <div
                aria-hidden="true"
                style={{
                  height: "4px",
                  width: "100%",
                  borderRadius: "999px",
                  background: "var(--border)",
                  overflow: "hidden",
                  margin: "10px 0",
                }}
              >
                <div
                  style={{
                    height: "100%",
                    width: `${summary.percent}%`,
                    borderRadius: "999px",
                    background: "var(--primary)",
                    transition: "width 0.35s ease",
                  }}
                />
              </div>
            )}

            {worker.text && (
              <MessageResponse streaming={record.state === "running"}>
                {worker.text}
              </MessageResponse>
            )}

            {!!summary.steps.length && (
              <div
                style={{
                  margin: "8px 0",
                  display: "grid",
                  gridTemplateColumns: "minmax(0, 1fr)",
                  gap: "5px",
                  fontSize: "12px",
                  minWidth: 0,
                  maxWidth: "100%",
                }}
              >
                {summary.steps.slice(-6).map((step) => (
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
                        size={13}
                        className="admin-console-spin"
                        aria-hidden="true"
                      />
                    ) : step.state === "failed" ? (
                      <AlertCircle size={13} aria-hidden="true" />
                    ) : (
                      <Check size={13} aria-hidden="true" />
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
                      {step.detail ? ` · ${step.detail}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {showToolTraces && worker.progress && <pre>{worker.progress}</pre>}
            {record.reason && <p>{record.reason}</p>}
            {worker.error && <p role="alert">{worker.error}</p>}
            {hasPending && (
              <p>
                Answer the protected worker request beside the workspace. The
                main chat remains available.
              </p>
            )}
            {record.state === "running" && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  const text = String(new FormData(form).get("guidance") || "");
                  void control(worker, "steer", { text });
                }}
              >
                <label>
                  Guide this worker
                  <input name="guidance" required maxLength={65536} />
                </label>
                <button disabled={busy}>Send guidance</button>
              </form>
            )}
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "8px" }}>
              {["queued", "starting", "running", "waiting"].includes(
                record.state,
              ) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void control(worker, "cancel")}
                >
                  Cancel task
                </button>
              )}
              {["waiting", "cancelled"].includes(record.state) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void control(worker, "resume")}
                >
                  Resume retained work
                </button>
              )}
            </div>
            {record.publication_revision && (
              <small>
                Published revision {record.publication_revision.slice(0, 12)}
              </small>
            )}
          </details>
        );
      })}
    </aside>
  );
}
