"use client";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from "react";
import {
  ArrowLeft,
  ChevronRight,
  Download,
  Eye,
  File as FileIcon,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderInput,
  FolderPlus,
  Lock,
  Pencil,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { companyFetch } from "@/lib/ui/company-fetch";
import { useOrganisationTime } from "../layout/time-context";
import { MessageResponse } from "@/components/ai-elements/message";

export interface PersonalFolderItem {
  path: string;
  name: string;
  parent: string;
  createdAt: string;
  updatedAt: string;
  itemCount?: number;
}

export interface PersonalFileItem {
  path: string;
  name: string;
  folder: string;
  size: number;
  mimeType: string;
  sha256: string | null;
  uploadedAt: string;
  updatedAt: string;
  workspacePath?: string;
}

export interface PersonalDocumentsSummary {
  totalFiles: number;
  totalFolders: number;
  totalBytes: number;
}

interface BreadcrumbItem {
  name: string;
  path: string;
}

interface ListingResponse {
  actorId: string;
  folder: string;
  query: string;
  breadcrumbs: BreadcrumbItem[];
  folders: PersonalFolderItem[];
  files: PersonalFileItem[];
  allFolders: string[];
  summary: PersonalDocumentsSummary;
}

interface PreviewPayload {
  path: string;
  name: string;
  folder: string;
  size: number;
  mimeType: string;
  sha256: string | null;
  uploadedAt: string;
  updatedAt: string;
  contentBase64: string;
  text: string | null;
}

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function baseMime(mime: string): string {
  return String(mime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
}

function fileBadge(file: PersonalFileItem): string {
  const dot = file.name.lastIndexOf(".");
  if (dot > 0 && dot < file.name.length - 1) {
    return file.name.slice(dot + 1).toUpperCase().slice(0, 6);
  }
  const m = baseMime(file.mimeType);
  if (m === "application/pdf") return "PDF";
  if (m.startsWith("image/")) return m.slice(6).toUpperCase().slice(0, 6);
  if (m.startsWith("text/")) return "TXT";
  return "FILE";
}

function isPreviewable(file: PersonalFileItem): boolean {
  const m = baseMime(file.mimeType);
  if (m === "application/pdf" || m.startsWith("image/")) return true;
  if (
    m.startsWith("text/") ||
    m === "application/json" ||
    m === "application/xml" ||
    m === "application/sql"
  ) {
    return true;
  }
  const ext = file.name.split(".").pop()?.toLowerCase() || "";
  return [
    "md",
    "markdown",
    "txt",
    "csv",
    "tsv",
    "json",
    "yaml",
    "yml",
    "xml",
    "log",
    "pdf",
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "svg",
  ].includes(ext);
}

function isMarkdownFile(name: string, mimeType: string): boolean {
  const m = baseMime(mimeType);
  const ext = name.split(".").pop()?.toLowerCase() || "";
  return m === "text/markdown" || ext === "md" || ext === "markdown";
}

function renderFileIcon(file: PersonalFileItem) {
  const m = baseMime(file.mimeType);
  const ext = file.name.split(".").pop()?.toLowerCase() || "";
  if (m.startsWith("image/")) return <FileImage size={18} aria-hidden="true" />;
  if (["csv", "tsv", "xls", "xlsx", "ods"].includes(ext) || m.includes("spreadsheet")) {
    return <FileSpreadsheet size={18} aria-hidden="true" />;
  }
  if (
    ["json", "yaml", "yml", "xml", "js", "ts", "tsx", "py", "sh", "sql", "html", "css"].includes(
      ext,
    )
  ) {
    return <FileCode size={18} aria-hidden="true" />;
  }
  if (m === "application/pdf" || m.startsWith("text/") || ["doc", "docx", "rtf", "md"].includes(ext)) {
    return <FileText size={18} aria-hidden="true" />;
  }
  return <FileIcon size={18} aria-hidden="true" />;
}

function decodeBase64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () =>
      reject(new Error(`Could not read "${file.name}" from your device.`));
    reader.readAsDataURL(file);
  });
}

export function applyDeletedItemToListing(
  prev: ListingResponse | null,
  target: { kind: "file" | "folder"; path: string },
): ListingResponse | null {
  if (!prev) return prev;
  const isMatch = (candidatePath: string) =>
    candidatePath === target.path ||
    (target.kind === "folder" && candidatePath.startsWith(`${target.path}/`));

  const removedFiles = prev.files.filter((file) => isMatch(file.path));
  const nextFiles = prev.files.filter((file) => !isMatch(file.path));
  const nextFolders = prev.folders.filter((item) => !isMatch(item.path));
  const nextAllFolders = (prev.allFolders ?? []).filter((f) => !isMatch(f));

  const removedBytes = removedFiles.reduce(
    (acc, file) => acc + (Number.isFinite(file.size) ? file.size : 0),
    0,
  );
  const removedFolderCount = prev.folders.length - nextFolders.length;
  const nextSummary: PersonalDocumentsSummary = {
    totalFiles: Math.max(
      0,
      (prev.summary?.totalFiles ?? prev.files.length) - removedFiles.length,
    ),
    totalFolders: Math.max(
      0,
      (prev.summary?.totalFolders ?? prev.folders.length) - removedFolderCount,
    ),
    totalBytes: Math.max(
      0,
      (prev.summary?.totalBytes ?? 0) - removedBytes,
    ),
  };

  return {
    ...prev,
    files: nextFiles,
    folders: nextFolders,
    allFolders: nextAllFolders,
    summary: nextSummary,
  };
}

export function PersonalDocuments({
  onSummaryChange,
}: {
  onSummaryChange?: (summary: PersonalDocumentsSummary) => void;
}) {
  const { format } = useOrganisationTime();
  const [folder, setFolder] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [listing, setListing] = useState<ListingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dragOver, setDragOver] = useState(false);

  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [submittingFolder, setSubmittingFolder] = useState(false);

  const [moveTarget, setMoveTarget] = useState<{
    kind: "file" | "folder";
    path: string;
    name: string;
    parent: string;
  } | null>(null);
  const [moveName, setMoveName] = useState("");
  const [moveDestination, setMoveDestination] = useState("");
  const [submittingMove, setSubmittingMove] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<{
    kind: "file" | "folder";
    path: string;
    name: string;
  } | null>(null);
  const [submittingDelete, setSubmittingDelete] = useState(false);

  const [previewTarget, setPreviewTarget] = useState<PersonalFileItem | null>(
    null,
  );
  const [previewData, setPreviewData] = useState<PreviewPayload | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [previewObjectUrl, setPreviewObjectUrl] = useState("");
  const [showRawMarkdown, setShowRawMarkdown] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  // Debounce search input slightly for smooth querying
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearchQuery(searchInput.trim());
    }, 180);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const loadListing = useCallback(
    async (targetFolder: string, targetQuery: string, signal?: AbortSignal) => {
      setLoading(true);
      try {
        const params = new URLSearchParams();
        if (targetFolder) params.set("folder", targetFolder);
        if (targetQuery) params.set("q", targetQuery);
        const qs = params.toString();
        const res = await companyFetch(
          `/api/documents/uploads${qs ? `?${qs}` : ""}`,
          { signal },
        );
        const body = await res.json();
        if (!res.ok) {
          throw new Error(body.error || "Could not load your documents");
        }
        if (!signal?.aborted) {
          setListing(body);
          setError("");
          onSummaryChange?.(body.summary);
        }
      } catch (e: unknown) {
        if (e instanceof Error && e.name === "AbortError") return;
        if (!signal?.aborted) {
          setError(
            e instanceof Error ? e.message : "Could not load your documents",
          );
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [onSummaryChange],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadListing(folder, searchQuery, controller.signal);
    return () => controller.abort();
  }, [folder, searchQuery, loadListing]);

  // Manage Blob URL lifecycle for binary previews (images & PDFs)
  useEffect(() => {
    if (!previewData) {
      setPreviewObjectUrl("");
      return;
    }
    const bare = baseMime(previewData.mimeType);
    if (!bare.startsWith("image/") && bare !== "application/pdf") {
      setPreviewObjectUrl("");
      return;
    }
    const bytes = decodeBase64ToBytes(previewData.contentBase64);
    const blob = new Blob([bytes], { type: bare });
    const url = URL.createObjectURL(blob);
    setPreviewObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [previewData]);

  // Close open modals on Escape
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (previewTarget) {
        setPreviewTarget(null);
        setPreviewData(null);
        setPreviewError("");
      } else if (deleteTarget && !submittingDelete) {
        setDeleteTarget(null);
      } else if (moveTarget && !submittingMove) {
        setMoveTarget(null);
      } else if (newFolderOpen && !submittingFolder) {
        setNewFolderOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    previewTarget,
    deleteTarget,
    submittingDelete,
    moveTarget,
    submittingMove,
    newFolderOpen,
    submittingFolder,
  ]);

  async function uploadFiles(selected: FileList | File[]) {
    const list = Array.from(selected);
    if (!list.length) return;
    setError("");
    setNotice("");

    const oversized = list.find((f) => f.size > MAX_UPLOAD_BYTES);
    if (oversized) {
      setError(
        `"${oversized.name}" exceeds the 25 MB limit per file (${formatBytes(oversized.size)}).`,
      );
      return;
    }

    setUploading(true);
    setUploadStatus(
      list.length === 1
        ? `Uploading ${list[0].name}…`
        : `Uploading ${list.length} files…`,
    );
    try {
      const payloadFiles = await Promise.all(
        list.map(async (f) => ({
          filename: f.name,
          mimeType: f.type || "",
          contentBase64: await readFileAsBase64(f),
        })),
      );
      const res = await companyFetch("/api/documents/uploads", {
        method: "POST",
        body: JSON.stringify({
          folder,
          files: payloadFiles,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.error || "Upload failed");
      }
      const count = Array.isArray(body.files) ? body.files.length : list.length;
      setNotice(
        count === 1
          ? `Uploaded "${payloadFiles[0].filename}" to ${folder || "My Uploads"}.`
          : `Uploaded ${count} files to ${folder || "My Uploads"}.`,
      );
      await loadListing(folder, searchQuery);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setUploading(false);
      setUploadStatus("");
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current += 1;
    if (event.dataTransfer?.types?.includes("Files")) {
      setDragOver(true);
    }
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragOver(false);
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setDragOver(false);
    const dropped = event.dataTransfer?.files;
    if (dropped && dropped.length > 0) {
      void uploadFiles(dropped);
    }
  }

  async function handleCreateFolder(event: FormEvent) {
    event.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    setSubmittingFolder(true);
    setError("");
    setNotice("");
    try {
      const targetPath = folder ? `${folder}/${trimmed}` : trimmed;
      const res = await companyFetch("/api/documents/uploads/folders", {
        method: "POST",
        body: JSON.stringify({ path: targetPath }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Could not create folder");
      setNewFolderOpen(false);
      setNewFolderName("");
      setNotice(`Created folder "${trimmed}".`);
      await loadListing(folder, searchQuery);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Could not create folder");
    } finally {
      setSubmittingFolder(false);
    }
  }

  function openMoveModal(target: {
    kind: "file" | "folder";
    path: string;
    name: string;
    parent: string;
  }) {
    setMoveTarget(target);
    setMoveName(target.name);
    setMoveDestination(target.parent);
  }

  async function handleMoveSubmit(event: FormEvent) {
    event.preventDefault();
    if (!moveTarget) return;
    const cleanName = moveName.trim();
    if (!cleanName) return;
    const toPath = moveDestination
      ? `${moveDestination}/${cleanName}`
      : cleanName;
    if (toPath === moveTarget.path) {
      setMoveTarget(null);
      return;
    }
    setSubmittingMove(true);
    setError("");
    setNotice("");
    try {
      const res = await companyFetch("/api/documents/uploads", {
        method: "PATCH",
        body: JSON.stringify({
          fromPath: moveTarget.path,
          toPath,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Could not move item");
      setMoveTarget(null);
      setNotice(`Updated "${moveTarget.name}" to "${toPath}".`);
      await loadListing(folder, searchQuery);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Could not move item");
    } finally {
      setSubmittingMove(false);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setSubmittingDelete(true);
    setError("");
    setNotice("");
    setUploadStatus("");
    try {
      const res = await companyFetch(
        `/api/documents/uploads?path=${encodeURIComponent(target.path)}`,
        { method: "DELETE" },
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Could not delete item");
      const matchesDeleted = (candidatePath?: string | null) =>
        Boolean(
          candidatePath &&
            (candidatePath === target.path ||
              (target.kind === "folder" &&
                candidatePath.startsWith(`${target.path}/`))),
        );
      setDeleteTarget(null);
      if (matchesDeleted(previewTarget?.path)) {
        setPreviewTarget(null);
        setPreviewData(null);
        setPreviewError("");
      }
      if (matchesDeleted(moveTarget?.path)) {
        setMoveTarget(null);
      }
      setListing((prev) => {
        const next = applyDeletedItemToListing(prev, target);
        if (next?.summary) {
          onSummaryChange?.(next.summary);
        }
        return next;
      });
      setNotice(
        target.kind === "folder" ? "Folder deleted." : "File deleted.",
      );
      await loadListing(folder, searchQuery);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Could not delete item");
    } finally {
      setSubmittingDelete(false);
    }
  }

  async function openPreview(file: PersonalFileItem) {
    setPreviewTarget(file);
    setPreviewData(null);
    setPreviewError("");
    setShowRawMarkdown(false);
    setPreviewLoading(true);
    try {
      const res = await companyFetch(
        `/api/documents/uploads/file?path=${encodeURIComponent(file.path)}&encoding=base64`,
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Could not load file preview");
      setPreviewData(body);
    } catch (e: unknown) {
      setPreviewError(
        e instanceof Error ? e.message : "Could not load file preview",
      );
    } finally {
      setPreviewLoading(false);
    }
  }

  async function downloadFile(file: PersonalFileItem) {
    setError("");
    try {
      const res = await companyFetch(
        `/api/documents/uploads/file?path=${encodeURIComponent(file.path)}&encoding=base64`,
      );
      const body: PreviewPayload & { error?: string } = await res.json();
      if (!res.ok) throw new Error(body.error || "Could not download file");
      const bytes = decodeBase64ToBytes(body.contentBase64);
      const blob = new Blob([bytes], {
        type: baseMime(body.mimeType) || "application/octet-stream",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = body.name;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Could not download file");
    }
  }

  const validMoveDestinations = useMemo(() => {
    const all = listing?.allFolders ?? [];
    if (!moveTarget || moveTarget.kind === "file") return all;
    return all.filter(
      (f) => f !== moveTarget.path && !f.startsWith(`${moveTarget.path}/`),
    );
  }, [listing?.allFolders, moveTarget]);

  const breadcrumbs = listing?.breadcrumbs ?? [{ name: "My Uploads", path: "" }];
  const folders = listing?.folders ?? [];
  const files = listing?.files ?? [];
  const summary = listing?.summary ?? {
    totalFiles: 0,
    totalFolders: 0,
    totalBytes: 0,
  };
  const isEmptyView = !loading && folders.length === 0 && files.length === 0;
  const parentFolderPath =
    folder && folder.includes("/")
      ? folder.slice(0, folder.lastIndexOf("/"))
      : "";

  return (
    <div
      className={`personal-docs ${dragOver ? "is-drag-over" : ""}`}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="personal-docs-file-input"
        aria-label="Upload files to personal workspace"
        onChange={(event) => {
          if (event.target.files?.length) {
            void uploadFiles(event.target.files);
          }
        }}
      />

      {dragOver && (
        <div className="personal-docs-drop-overlay" aria-live="polite">
          <Upload size={26} aria-hidden="true" />
          <strong>
            Drop files to upload into {folder ? `"${folder}"` : "My Uploads"}
          </strong>
          <span>Up to 25 MB per file · multiple files supported</span>
        </div>
      )}

      <div className="personal-docs-privacy" role="note">
        <Lock size={14} aria-hidden="true" />
        <span>
          Files uploaded here stay private to your personal workspace and are
          available to your agent across conversations without re-attaching.
        </span>
      </div>

      <div className="personal-docs-toolbar">
        <div className="admin-search personal-docs-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Search your files and folders…"
            aria-label="Search personal documents"
          />
          {searchInput && (
            <button
              type="button"
              className="personal-docs-clear-search"
              aria-label="Clear search"
              onClick={() => {
                setSearchInput("");
                setSearchQuery("");
              }}
            >
              <X size={13} />
            </button>
          )}
        </div>
        <div className="personal-docs-toolbar-actions">
          <button
            type="button"
            className="admin-secondary"
            onClick={() => {
              setNewFolderName("");
              setNewFolderOpen(true);
            }}
            disabled={uploading}
          >
            <FolderPlus size={14} aria-hidden="true" />
            New Folder
          </button>
          <button
            type="button"
            className="admin-primary"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
          >
            <Upload size={14} aria-hidden="true" />
            {uploading ? uploadStatus || "Uploading…" : "Upload Files"}
          </button>
        </div>
      </div>

      <div className="personal-docs-bar">
        <nav
          className="personal-docs-breadcrumbs"
          aria-label="Folder navigation"
        >
          {folder && (
            <button
              type="button"
              className="personal-docs-up-btn"
              onClick={() => {
                setFolder(parentFolderPath);
                setSearchInput("");
                setSearchQuery("");
              }}
              aria-label="Go to parent folder"
            >
              <ArrowLeft size={13} />
            </button>
          )}
          {breadcrumbs.map((crumb, index) => {
            const isCurrent = index === breadcrumbs.length - 1;
            return (
              <span key={crumb.path || "root"} className="personal-docs-crumb">
                {index > 0 && (
                  <ChevronRight
                    size={13}
                    className="personal-docs-crumb-sep"
                    aria-hidden="true"
                  />
                )}
                {isCurrent ? (
                  <strong aria-current="page">{crumb.name}</strong>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setFolder(crumb.path);
                      setSearchInput("");
                      setSearchQuery("");
                    }}
                  >
                    {crumb.name}
                  </button>
                )}
              </span>
            );
          })}
        </nav>
        <div className="personal-docs-stats">
          {summary.totalFiles} {summary.totalFiles === 1 ? "file" : "files"} ·{" "}
          {summary.totalFolders}{" "}
          {summary.totalFolders === 1 ? "folder" : "folders"} ·{" "}
          {formatBytes(summary.totalBytes)}
        </div>
      </div>

      {error && (
        <div className="admin-alert" role="alert">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError("")}
            aria-label="Dismiss error"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {notice && (
        <div className="admin-notice" role="status">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice("")}
            aria-label="Dismiss notice"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {!isEmptyView && !searchQuery && (
        <button
          type="button"
          className="personal-docs-dropstrip"
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading}
        >
          <Upload size={15} aria-hidden="true" />
          <span>
            Drag and drop files here, or click to upload into{" "}
            <strong>{folder || "My Uploads"}</strong>
          </span>
          <small>PDF, Word, Excel, Markdown, images · up to 25 MB each</small>
        </button>
      )}

      {loading && !listing ? (
        <div className="personal-docs-loading" role="status">
          Loading your personal workspace…
        </div>
      ) : isEmptyView ? (
        <div className="personal-docs-empty">
          <div className="personal-docs-empty-icon">
            {searchQuery ? (
              <Search size={24} aria-hidden="true" />
            ) : (
              <Upload size={24} aria-hidden="true" />
            )}
          </div>
          <h3>
            {searchQuery
              ? `No matches for "${searchQuery}"`
              : folder
                ? `"${folder.split("/").pop()}" is empty`
                : "Your personal document library"}
          </h3>
          <p>
            {searchQuery
              ? "Try a different filename, file type, or clear your search filter."
              : "Drop templates, briefs, or reference docs here once so your agent can reuse them anytime without re-attaching."}
          </p>
          <div className="personal-docs-empty-actions">
            {searchQuery ? (
              <button
                type="button"
                className="admin-secondary"
                onClick={() => {
                  setSearchInput("");
                  setSearchQuery("");
                }}
              >
                Clear search
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="admin-primary"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                >
                  <Upload size={14} aria-hidden="true" />
                  Upload Files
                </button>
                <button
                  type="button"
                  className="admin-secondary"
                  onClick={() => {
                    setNewFolderName("");
                    setNewFolderOpen(true);
                  }}
                >
                  <FolderPlus size={14} aria-hidden="true" />
                  New Folder
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <>
          {folders.length > 0 && (
            <section className="personal-docs-section" aria-label="Folders">
              <h2 className="personal-docs-section-title">
                Folders ({folders.length})
              </h2>
              <div className="personal-docs-folder-grid">
                {folders.map((item) => (
                  <div
                    key={item.path}
                    className="personal-docs-folder-card"
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      setFolder(item.path);
                      setSearchInput("");
                      setSearchQuery("");
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setFolder(item.path);
                        setSearchInput("");
                        setSearchQuery("");
                      }
                    }}
                  >
                    <div className="personal-docs-folder-icon">
                      <Folder size={19} aria-hidden="true" />
                    </div>
                    <div className="personal-docs-folder-meta">
                      <strong>{item.name}</strong>
                      <small>
                        {searchQuery && item.parent
                          ? `${item.parent} · `
                          : ""}
                        {item.itemCount ?? 0}{" "}
                        {(item.itemCount ?? 0) === 1 ? "item" : "items"}
                      </small>
                    </div>
                    <div
                      className="personal-docs-row-actions"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="personal-docs-icon-btn"
                        title="Rename or move folder"
                        aria-label={`Rename or move folder ${item.name}`}
                        onClick={() =>
                          openMoveModal({
                            kind: "folder",
                            path: item.path,
                            name: item.name,
                            parent: item.parent,
                          })
                        }
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        type="button"
                        className="personal-docs-icon-btn is-danger"
                        title="Delete folder"
                        aria-label={`Delete folder ${item.name}`}
                        onClick={() =>
                          setDeleteTarget({
                            kind: "folder",
                            path: item.path,
                            name: item.name,
                          })
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {files.length > 0 && (
            <section className="personal-docs-section" aria-label="Files">
              <h2 className="personal-docs-section-title">
                Files ({files.length})
              </h2>
              <div className="personal-docs-file-list">
                {files.map((file) => {
                  const canPreview = isPreviewable(file);
                  return (
                    <div key={file.path} className="personal-docs-file-row">
                      <div className="personal-docs-file-icon">
                        {renderFileIcon(file)}
                      </div>
                      <div className="personal-docs-file-main">
                        <button
                          type="button"
                          className="personal-docs-file-name"
                          onClick={() => void openPreview(file)}
                        >
                          {file.name}
                        </button>
                        <div className="personal-docs-file-meta">
                          {searchQuery && file.folder && (
                            <span className="personal-docs-folder-pill">
                              {file.folder}
                            </span>
                          )}
                          <span>{formatBytes(file.size)}</span>
                          <span>·</span>
                          <span>
                            Uploaded{" "}
                            {format(file.uploadedAt, {
                              day: "numeric",
                              month: "short",
                              year: "numeric",
                            })}
                          </span>
                        </div>
                      </div>
                      <span className="admin-tag personal-docs-type-badge">
                        {fileBadge(file)}
                      </span>
                      <div className="personal-docs-row-actions">
                        <button
                          type="button"
                          className="personal-docs-icon-btn"
                          title={canPreview ? "Preview file" : "Inspect details"}
                          aria-label={`Preview ${file.name}`}
                          onClick={() => void openPreview(file)}
                        >
                          <Eye size={14} />
                        </button>
                        <button
                          type="button"
                          className="personal-docs-icon-btn"
                          title="Download original file"
                          aria-label={`Download ${file.name}`}
                          onClick={() => void downloadFile(file)}
                        >
                          <Download size={14} />
                        </button>
                        <button
                          type="button"
                          className="personal-docs-icon-btn"
                          title="Rename or move file"
                          aria-label={`Rename or move ${file.name}`}
                          onClick={() =>
                            openMoveModal({
                              kind: "file",
                              path: file.path,
                              name: file.name,
                              parent: file.folder,
                            })
                          }
                        >
                          <FolderInput size={14} />
                        </button>
                        <button
                          type="button"
                          className="personal-docs-icon-btn is-danger"
                          title="Delete file"
                          aria-label={`Delete ${file.name}`}
                          onClick={() =>
                            setDeleteTarget({
                              kind: "file",
                              path: file.path,
                              name: file.name,
                            })
                          }
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}

      {/* New Folder Modal */}
      {newFolderOpen && (
        <div
          className="admin-modal-backdrop"
          onClick={() => {
            if (!submittingFolder) setNewFolderOpen(false);
          }}
        >
          <div
            className="admin-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-folder-title"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="admin-modal-close"
              aria-label="Close dialog"
              onClick={() => setNewFolderOpen(false)}
              disabled={submittingFolder}
            >
              <X size={18} />
            </button>
            <h2 id="new-folder-title">New Folder</h2>
            <form onSubmit={(event) => void handleCreateFolder(event)}>
              <label>
                Folder name
                <input
                  type="text"
                  value={newFolderName}
                  onChange={(event) => setNewFolderName(event.target.value)}
                  placeholder="e.g. Legal Templates, GDPR SAR, Client Briefs"
                  autoFocus
                  required
                />
              </label>
              <p className="admin-muted">
                Will be created inside{" "}
                <strong>{folder || "My Uploads"}</strong>. Use slashes for
                nested folders (e.g. <code>Client Briefs/2026</code>).
              </p>
              <div className="personal-docs-modal-actions">
                <button
                  type="button"
                  className="admin-secondary"
                  onClick={() => setNewFolderOpen(false)}
                  disabled={submittingFolder}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="admin-primary"
                  disabled={submittingFolder || !newFolderName.trim()}
                >
                  {submittingFolder ? "Creating…" : "Create Folder"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Move / Rename Modal */}
      {moveTarget && (
        <div
          className="admin-modal-backdrop"
          onClick={() => {
            if (!submittingMove) setMoveTarget(null);
          }}
        >
          <div
            className="admin-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="move-item-title"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="admin-modal-close"
              aria-label="Close dialog"
              onClick={() => setMoveTarget(null)}
              disabled={submittingMove}
            >
              <X size={18} />
            </button>
            <h2 id="move-item-title">
              Rename or Move {moveTarget.kind === "folder" ? "Folder" : "File"}
            </h2>
            <form onSubmit={(event) => void handleMoveSubmit(event)}>
              <label>
                Name
                <input
                  type="text"
                  value={moveName}
                  onChange={(event) => setMoveName(event.target.value)}
                  autoFocus
                  required
                />
              </label>
              <label>
                Folder
                <select
                  value={moveDestination}
                  onChange={(event) => setMoveDestination(event.target.value)}
                >
                  <option value="">My Uploads (root)</option>
                  {validMoveDestinations.map((dest) => (
                    <option key={dest} value={dest}>
                      My Uploads / {dest.replaceAll("/", " / ")}
                    </option>
                  ))}
                </select>
              </label>
              <div className="personal-docs-modal-actions">
                <button
                  type="button"
                  className="admin-secondary"
                  onClick={() => setMoveTarget(null)}
                  disabled={submittingMove}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="admin-primary"
                  disabled={submittingMove || !moveName.trim()}
                >
                  {submittingMove ? "Saving…" : "Save Changes"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div
          className="admin-modal-backdrop"
          onClick={() => {
            if (!submittingDelete) setDeleteTarget(null);
          }}
        >
          <div
            className="admin-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-item-title"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="admin-modal-close"
              aria-label="Close dialog"
              onClick={() => setDeleteTarget(null)}
              disabled={submittingDelete}
            >
              <X size={18} />
            </button>
            <h2 id="delete-item-title">
              Delete {deleteTarget.kind === "folder" ? "Folder" : "File"}?
            </h2>
            <p className="personal-docs-confirm-copy">
              Are you sure you want to permanently delete{" "}
              <strong>{deleteTarget.name}</strong>?
              {deleteTarget.kind === "folder"
                ? " All files and subfolders inside it will also be deleted."
                : " This action cannot be undone."}
            </p>
            <div className="personal-docs-modal-actions">
              <button
                type="button"
                className="admin-secondary"
                onClick={() => setDeleteTarget(null)}
                disabled={submittingDelete}
              >
                Cancel
              </button>
              <button
                type="button"
                className="personal-docs-danger-btn"
                onClick={() => void handleConfirmDelete()}
                disabled={submittingDelete}
              >
                {submittingDelete ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Inline Preview Modal */}
      {previewTarget && (
        <div
          className="admin-modal-backdrop"
          onClick={() => {
            setPreviewTarget(null);
            setPreviewData(null);
            setPreviewError("");
          }}
        >
          <div
            className="admin-modal personal-docs-preview-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="preview-file-title"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="admin-modal-close"
              aria-label="Close preview"
              onClick={() => {
                setPreviewTarget(null);
                setPreviewData(null);
                setPreviewError("");
              }}
            >
              <X size={18} />
            </button>
            <div className="personal-docs-preview-header">
              <h2 id="preview-file-title">{previewTarget.name}</h2>
              <p className="admin-muted">
                {baseMime(previewTarget.mimeType)} ·{" "}
                {formatBytes(previewTarget.size)} · Uploaded{" "}
                {format(previewTarget.uploadedAt, { dateStyle: "medium" })}
              </p>
            </div>

            {previewLoading ? (
              <div className="personal-docs-loading">Loading preview…</div>
            ) : previewError ? (
              <div className="admin-alert" role="alert">
                {previewError}
              </div>
            ) : previewData ? (
              <div className="personal-docs-preview-body">
                {baseMime(previewData.mimeType).startsWith("image/") &&
                previewObjectUrl ? (
                  <div className="personal-docs-preview-media">
                    <img
                      src={previewObjectUrl}
                      alt={previewData.name}
                      className="workspace-file-image"
                    />
                  </div>
                ) : baseMime(previewData.mimeType) === "application/pdf" &&
                  previewObjectUrl ? (
                  <div className="personal-docs-preview-media">
                    <iframe
                      src={previewObjectUrl}
                      title={previewData.name}
                      className="workspace-file-pdf"
                    />
                  </div>
                ) : previewData.text !== null ? (
                  <>
                    {isMarkdownFile(
                      previewData.name,
                      previewData.mimeType,
                    ) && (
                      <div className="personal-docs-preview-toggle">
                        <button
                          type="button"
                          className={!showRawMarkdown ? "active" : ""}
                          onClick={() => setShowRawMarkdown(false)}
                        >
                          Formatted
                        </button>
                        <button
                          type="button"
                          className={showRawMarkdown ? "active" : ""}
                          onClick={() => setShowRawMarkdown(true)}
                        >
                          Raw text
                        </button>
                      </div>
                    )}
                    {isMarkdownFile(previewData.name, previewData.mimeType) &&
                    !showRawMarkdown ? (
                      <div className="personal-docs-markdown-preview">
                        <MessageResponse>{previewData.text}</MessageResponse>
                      </div>
                    ) : (
                      <pre className="personal-docs-text-preview">
                        {previewData.text}
                      </pre>
                    )}
                  </>
                ) : (
                  <div className="personal-docs-binary-fallback">
                    <FileIcon size={28} aria-hidden="true" />
                    <p>
                      Inline preview is not available for{" "}
                      <strong>{fileBadge(previewTarget)}</strong> files.
                      Download the original document to open it locally.
                    </p>
                  </div>
                )}
                {previewData.sha256 && (
                  <details className="personal-docs-checksum">
                    <summary>File verification</summary>
                    <code>SHA-256 {previewData.sha256}</code>
                    <br />
                    <code>Path {previewData.path}</code>
                  </details>
                )}
              </div>
            ) : null}

            <div className="personal-docs-modal-actions">
              <button
                type="button"
                className="admin-secondary"
                onClick={() => {
                  setPreviewTarget(null);
                  setPreviewData(null);
                }}
              >
                Close
              </button>
              <button
                type="button"
                className="admin-primary"
                onClick={() => void downloadFile(previewTarget)}
              >
                <Download size={14} aria-hidden="true" />
                Download
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
