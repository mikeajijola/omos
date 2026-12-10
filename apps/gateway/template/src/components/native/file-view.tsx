import { useEffect, useMemo, useState } from "react";
import { hostFetch } from "../../bridge/client";
import {
  detectBinaryMime,
  resolveDownloadFilename,
  type BinaryMimeInfo,
} from "../../lib/ui/binary-mime";

export { detectBinaryMime, resolveDownloadFilename };

type Page = {
  revision: string;
  path: string;
  sha256: string;
  bytes: number;
  offset: number;
  next_offset: number | null;
  content: string;
  encoding: "utf8" | "base64";
};

const MAX_AUTO_PREVIEW_BYTES = 10 * 1024 * 1024;

function decodeBase64Chunk(content: string): Uint8Array<ArrayBuffer> {
  const binary = atob(content);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function BinaryPreview({
  path,
  pages,
  totalBytes,
  detected,
  complete,
}: {
  path: string;
  pages: Page[];
  totalBytes: number;
  detected: BinaryMimeInfo | null;
  complete: boolean;
}) {
  const [objectUrl, setObjectUrl] = useState<string>("");
  const filename = resolveDownloadFilename(path, detected);

  useEffect(() => {
    if (!complete || !detected || !pages.length) {
      setObjectUrl("");
      return;
    }
    const chunks = pages.map((p) =>
      p.encoding === "utf8"
        ? new TextEncoder().encode(p.content)
        : decodeBase64Chunk(p.content),
    );
    const blob = new Blob(chunks, { type: detected.mime });
    const url = URL.createObjectURL(blob);
    setObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [complete, detected?.mime, pages]);

  if (!detected) {
    return <pre>Binary artifact · {totalBytes.toLocaleString()} bytes</pre>;
  }
  if (!complete) {
    return (
      <p className="workspace-file-loading">
        Loading {detected.ext.toUpperCase()} preview…
      </p>
    );
  }
  if (!objectUrl) return null;
  if (detected.mime.startsWith("image/")) {
    return (
      <div className="workspace-file-preview">
        <img src={objectUrl} alt={filename} className="workspace-file-image" />
      </div>
    );
  }
  if (detected.mime === "application/pdf") {
    return (
      <div className="workspace-file-preview">
        <iframe
          src={objectUrl}
          title={filename}
          className="workspace-file-pdf"
        />
      </div>
    );
  }
  return <pre>Binary artifact · {totalBytes.toLocaleString()} bytes</pre>;
}

export function FileView({ path }: { path: string }) {
  const [pages, setPages] = useState<Page[]>([]),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);

  async function read(offset = 0, revision?: string, signal?: AbortSignal) {
    setBusy(true);
    try {
      const response = await hostFetch(
        "/api/native/content?" +
          new URLSearchParams({
            path,
            offset: String(offset),
            ...(revision ? { revision } : {}),
          }),
        { signal },
      );
      const page: Page = await response.json();
      if (!response.ok) throw Error((page as { error?: string }).error);
      setPages((previous) => (offset ? [...previous, page] : [page]));
    } catch (e: unknown) {
      if (!(e instanceof Error && e.name === "AbortError"))
        setError(e instanceof Error ? e.message : "Could not read file");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    setPages([]);
    setError("");
    void read(0, undefined, controller.signal);
    return () => controller.abort();
  }, [path]);

  const last = pages.at(-1),
    first = pages[0];

  const detected = useMemo(
    () =>
      first?.encoding === "base64"
        ? detectBinaryMime(path, first.content)
        : null,
    [path, first?.encoding, first?.content],
  );

  // Automatically fetch remaining chunks for previewable binary files (images/PDFs)
  // within a reasonable size bound so inline preview renders without manual paging.
  useEffect(() => {
    if (
      !first ||
      !last ||
      busy ||
      error ||
      first.encoding !== "base64" ||
      !detected ||
      last.next_offset === null ||
      first.bytes > MAX_AUTO_PREVIEW_BYTES
    )
      return;
    const controller = new AbortController();
    void read(last.next_offset, first.revision, controller.signal);
    return () => controller.abort();
  }, [first, last, busy, error, detected]);

  async function download() {
    if (!first || last?.next_offset !== null) return;
    const chunks = pages.map((p) =>
      p.encoding === "utf8"
        ? new TextEncoder().encode(p.content)
        : decodeBase64Chunk(p.content),
    );
    const blob = new Blob(chunks, {
      type:
        first.encoding === "utf8"
          ? "text/plain;charset=utf-8"
          : detected?.mime || "application/octet-stream",
    });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = resolveDownloadFilename(path, detected);
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  return (
    <div className="workspace-file">
      {error ? (
        <p role="alert">{error}</p>
      ) : first ? (
        <>
          {first.encoding === "utf8" ? (
            <pre>{pages.map((p) => p.content).join("")}</pre>
          ) : (
            <BinaryPreview
              path={path}
              pages={pages}
              totalBytes={first.bytes}
              detected={detected}
              complete={last?.next_offset === null}
            />
          )}
          <div className="admin-health-row">
            <small>
              {Math.min(
                first.bytes,
                pages.reduce(
                  (n, p) =>
                    n +
                    (p.encoding === "utf8"
                      ? new TextEncoder().encode(p.content).length
                      : atob(p.content).length),
                  0,
                ),
              ).toLocaleString()}{" "}
              / {first.bytes.toLocaleString()} bytes
              {detected ? ` · ${detected.mime}` : ""}
            </small>
            {last?.next_offset !== null ? (
              <button
                disabled={busy}
                onClick={() => void read(last!.next_offset!, first.revision)}
              >
                {busy ? "Loading…" : "Load more"}
              </button>
            ) : (
              <button onClick={() => void download()}>Download</button>
            )}
          </div>
          <details>
            <summary>Source verification</summary>
            <code>SHA-256 {first.sha256}</code>
            <br />
            <code>Revision {first.revision}</code>
          </details>
        </>
      ) : (
        <p>Loading…</p>
      )}
    </div>
  );
}
