export type BinaryMimeInfo = {
  mime: string;
  ext: string;
};

const EXT_MAP: Record<string, BinaryMimeInfo> = {
  png: { mime: "image/png", ext: "png" },
  jpg: { mime: "image/jpeg", ext: "jpg" },
  jpeg: { mime: "image/jpeg", ext: "jpg" },
  gif: { mime: "image/gif", ext: "gif" },
  webp: { mime: "image/webp", ext: "webp" },
  svg: { mime: "image/svg+xml", ext: "svg" },
  pdf: { mime: "application/pdf", ext: "pdf" },
};

const MAGIC_PREFIXES: Array<[string, BinaryMimeInfo]> = [
  ["/9j/", { mime: "image/jpeg", ext: "jpg" }],
  ["iVBORw0KGgo", { mime: "image/png", ext: "png" }],
  ["R0lGOD", { mime: "image/gif", ext: "gif" }],
  ["UklGR", { mime: "image/webp", ext: "webp" }],
  ["JVBERi0", { mime: "application/pdf", ext: "pdf" }],
];

export function detectBinaryMime(
  filePath: string,
  base64Prefix = "",
): BinaryMimeInfo | null {
  const base =
    String(filePath || "")
      .split("/")
      .pop() || "";
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) {
    const ext = base.slice(dot + 1).toLowerCase();
    if (ext in EXT_MAP) return EXT_MAP[ext];
  }
  const trimmed = String(base64Prefix || "").trim();
  if (trimmed) {
    for (const [prefix, info] of MAGIC_PREFIXES) {
      if (trimmed.startsWith(prefix)) return info;
    }
  }
  return null;
}

export function resolveDownloadFilename(
  filePath: string,
  detected: BinaryMimeInfo | null,
): string {
  const base =
    String(filePath || "")
      .split("/")
      .pop() || "artifact";
  if (!detected?.ext) return base;
  const dot = base.lastIndexOf(".");
  const hasKnownExt =
    dot > 0 &&
    dot < base.length - 1 &&
    base.slice(dot + 1).toLowerCase() in EXT_MAP;
  return hasKnownExt ? base : `${base}.${detected.ext}`;
}
