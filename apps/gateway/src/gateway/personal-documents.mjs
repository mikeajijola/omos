import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { send, sendError } from "./http.mjs";

export const DEFAULT_ACTOR_ID = "owner";
export const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB per file
export const MAX_UPLOAD_BODY_BYTES = 50 * 1024 * 1024; // 50 MiB total HTTP payload
const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;
const ACTOR_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const UNSAFE_SEGMENT_CHARS_RE = /[<>:"|?*\x00-\x1f\x7f]/;
const SAFE_MIME_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,63}\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,63}$/;

const EXT_MIME_MAP = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  json: "application/json; charset=utf-8",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  ts: "text/typescript; charset=utf-8",
  tsx: "text/typescript; charset=utf-8",
  py: "text/x-python; charset=utf-8",
  sh: "text/x-shellscript; charset=utf-8",
  sql: "application/sql; charset=utf-8",
  rtf: "application/rtf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
};

const ACTIVE_INLINE_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/javascript",
  "application/javascript",
]);

function httpError(status, message, code = undefined) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

export function normalizeActorId(actorId) {
  if (actorId === undefined || actorId === null || actorId === "") {
    return DEFAULT_ACTOR_ID;
  }
  if (typeof actorId !== "string") {
    throw httpError(400, "Invalid actor identifier");
  }
  const trimmed = actorId.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    !ACTOR_ID_RE.test(trimmed)
  ) {
    throw httpError(400, "Invalid actor identifier");
  }
  return trimmed;
}

function validateSegment(segment, label = "path segment") {
  if (typeof segment !== "string" || !segment.length) {
    throw httpError(400, `Empty ${label} is not allowed`);
  }
  if (segment.length > 200) {
    throw httpError(400, `${label} exceeds maximum length`);
  }
  if (
    segment === "." ||
    segment === ".." ||
    segment.startsWith(".") ||
    segment.endsWith(".") ||
    segment.endsWith(" ") ||
    segment.startsWith(" ")
  ) {
    throw httpError(400, `Invalid ${label}: "${segment}"`);
  }
  if (UNSAFE_SEGMENT_CHARS_RE.test(segment)) {
    throw httpError(400, `Unsafe characters in ${label}`);
  }
  if (segment.includes("/") || segment.includes("\\")) {
    throw httpError(400, `Path separator is not allowed in ${label}`);
  }
  return segment;
}

export function normalizeRelativePath(input, { allowEmpty = false } = {}) {
  if (input === undefined || input === null || input === "") {
    if (allowEmpty) return "";
    throw httpError(400, "Path is required");
  }
  if (typeof input !== "string") {
    throw httpError(400, "Path must be a string");
  }
  if (input.includes("\0") || input.includes("\\")) {
    throw httpError(400, "Invalid path characters");
  }
  const stripped = input.replace(/^\/+|\/+$/g, "");
  if (!stripped) {
    if (allowEmpty) return "";
    throw httpError(400, "Path is required");
  }
  const parts = stripped.split("/");
  if (parts.length > 32) {
    throw httpError(400, "Path nesting exceeds maximum depth");
  }
  const clean = [];
  for (const part of parts) {
    if (!part) throw httpError(400, "Empty path segment is not allowed");
    clean.push(validateSegment(part));
  }
  return clean.join("/");
}

export function normalizeFilename(filename) {
  if (typeof filename !== "string" || !filename.trim()) {
    throw httpError(400, "Filename is required");
  }
  if (filename.includes("\0") || filename.includes("/") || filename.includes("\\")) {
    throw httpError(400, "Invalid filename");
  }
  return validateSegment(filename.trim(), "filename");
}

function baseMime(mime) {
  return String(mime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
}

export function detectMimeType(filename, buffer = null, hint = "") {
  if (buffer && buffer.length >= 4) {
    if (
      buffer[0] === 0x25 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x44 &&
      buffer[3] === 0x46
    ) {
      return "application/pdf";
    }
    if (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return "image/png";
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return "image/jpeg";
    }
    if (
      buffer.length >= 6 &&
      buffer.subarray(0, 6).toString("ascii").startsWith("GIF8")
    ) {
      return "image/gif";
    }
    if (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
  }
  const base = path.posix.basename(String(filename || ""));
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) {
    const ext = base.slice(dot + 1).toLowerCase();
    if (ext in EXT_MIME_MAP) return EXT_MIME_MAP[ext];
  }
  const cleanHint = baseMime(hint);
  if (cleanHint && SAFE_MIME_RE.test(cleanHint)) {
    return cleanHint;
  }
  return "application/octet-stream";
}

function isTextMime(mime) {
  const m = baseMime(mime);
  return (
    m.startsWith("text/") ||
    m === "application/json" ||
    m === "application/xml" ||
    m === "application/sql"
  );
}

function encodeContentDisposition(filename, disposition = "inline") {
  const safeAscii = String(filename || "document")
    .replace(/[\r\n"\\]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_");
  const encoded = encodeURIComponent(String(filename || "document"));
  return `${disposition}; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

function computeSha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function decodeBase64Payload(raw) {
  if (typeof raw !== "string") {
    throw httpError(400, "contentBase64 must be a string");
  }
  let payload = raw.trim();
  const dataUriMatch = payload.match(/^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s);
  let detectedHint = "";
  if (dataUriMatch) {
    detectedHint = dataUriMatch[1] || "";
    payload = dataUriMatch[2].trim();
  }
  payload = payload.replace(/\s+/g, "");
  if (payload.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) {
    throw httpError(400, "Invalid base64 content");
  }
  if (payload.length % 4 === 1) {
    throw httpError(400, "Invalid base64 content");
  }
  return {
    buffer: Buffer.from(payload, "base64"),
    mimeHint: detectedHint,
  };
}

function buildBreadcrumbs(folderPath) {
  const crumbs = [{ name: "My Uploads", path: "" }];
  if (!folderPath) return crumbs;
  const parts = folderPath.split("/");
  let acc = "";
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    crumbs.push({ name: part, path: acc });
  }
  return crumbs;
}

function formatByteSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function readRawBuffer(req, maxBytes = MAX_UPLOAD_BODY_BYTES) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw httpError(413, "Upload request exceeds maximum allowed size");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function parseMultipartFormData(rawBuffer, contentType) {
  const boundaryMatch = String(contentType || "").match(
    /boundary=(?:"([^"]+)"|([^\s;]+))/i,
  );
  if (!boundaryMatch) {
    throw httpError(400, "Missing multipart boundary");
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSeparator = Buffer.from("\r\n\r\n");

  const fields = {};
  const files = [];

  let cursor = rawBuffer.indexOf(delimiter);
  if (cursor === -1) {
    throw httpError(400, "Malformed multipart payload");
  }

  while (cursor !== -1) {
    cursor += delimiter.length;
    // Closing delimiter `--`
    if (
      cursor + 1 < rawBuffer.length &&
      rawBuffer[cursor] === 0x2d &&
      rawBuffer[cursor + 1] === 0x2d
    ) {
      break;
    }
    if (
      cursor + 1 < rawBuffer.length &&
      rawBuffer[cursor] === 0x0d &&
      rawBuffer[cursor + 1] === 0x0a
    ) {
      cursor += 2;
    }
    const nextBoundary = rawBuffer.indexOf(delimiter, cursor);
    if (nextBoundary === -1) break;

    let partEnd = nextBoundary;
    if (
      partEnd >= 2 &&
      rawBuffer[partEnd - 2] === 0x0d &&
      rawBuffer[partEnd - 1] === 0x0a
    ) {
      partEnd -= 2;
    }

    const part = rawBuffer.subarray(cursor, partEnd);
    const sepIndex = part.indexOf(headerSeparator);
    if (sepIndex !== -1) {
      const headerText = part.subarray(0, sepIndex).toString("utf8");
      const bodyBuf = part.subarray(sepIndex + 4);
      const headers = {};
      for (const line of headerText.split(/\r?\n/)) {
        const idx = line.indexOf(":");
        if (idx !== -1) {
          headers[line.slice(0, idx).trim().toLowerCase()] = line
            .slice(idx + 1)
            .trim();
        }
      }
      const disp = headers["content-disposition"] || "";
      const nameMatch = disp.match(/\bname="([^"]*)"/i);
      const filenameStarMatch = disp.match(
        /\bfilename\*=(?:UTF-8''|utf-8'')([^;\s]+)/i,
      );
      const filenameMatch = disp.match(/\bfilename="([^"]*)"/i);
      const fieldName = nameMatch ? nameMatch[1] : "";
      let filename = "";
      if (filenameStarMatch) {
        try {
          filename = decodeURIComponent(filenameStarMatch[1]);
        } catch {
          filename = filenameStarMatch[1];
        }
      } else if (filenameMatch) {
        filename = filenameMatch[1];
      }

      if (filename) {
        files.push({
          fieldName,
          filename: path.posix.basename(filename.replace(/\\/g, "/")),
          content: Buffer.from(bodyBuf),
          mimeType: headers["content-type"] || "",
        });
      } else if (fieldName) {
        fields[fieldName] = bodyBuf.toString("utf8");
      }
    }
    cursor = nextBoundary;
  }

  return { fields, files };
}

function resolveBaseStorageDir({ rootDir, dataDir } = {}) {
  const input =
    rootDir ||
    dataDir ||
    process.env.OMOS_PERSONAL_DOCUMENTS_DIR ||
    path.join(process.env.HOME || os.homedir(), ".fx");
  const resolved = path.resolve(input);
  return path.basename(resolved) === "personal-documents"
    ? resolved
    : path.join(resolved, "personal-documents");
}

let defaultStore = null;

export function createPersonalDocumentStore({
  rootDir = null,
  dataDir = null,
  maxFileBytes = MAX_FILE_BYTES,
} = {}) {
  const baseDir = resolveBaseStorageDir({ rootDir, dataDir });
  const metaDir = path.join(baseDir, ".meta");

  function actorDirPath(actorId) {
    const id = normalizeActorId(actorId);
    const dir = path.resolve(baseDir, id);
    if (dir !== path.join(baseDir, id)) {
      throw httpError(400, "Invalid actor root");
    }
    return { id, dir };
  }

  async function ensureActorRoot(actorId) {
    const { id, dir } = actorDirPath(actorId);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    return { id, dir };
  }

  async function assertNoSymlinkEscape(actorRoot, relPath) {
    const resolvedRoot = path.resolve(actorRoot);
    const fullPath = relPath
      ? path.resolve(resolvedRoot, relPath)
      : resolvedRoot;
    if (
      fullPath !== resolvedRoot &&
      !fullPath.startsWith(resolvedRoot + path.sep)
    ) {
      throw httpError(400, "Path escapes actor workspace");
    }

    let rootReal = null;
    try {
      const rootStat = await fs.lstat(resolvedRoot);
      if (rootStat.isSymbolicLink()) {
        throw httpError(400, "Symlink actor root is not permitted");
      }
      rootReal = await fs.realpath(resolvedRoot);
    } catch (err) {
      if (err?.code === "ENOENT") return fullPath;
      throw err;
    }

    if (!relPath) return fullPath;
    const segments = relPath.split("/");
    let current = resolvedRoot;
    for (const seg of segments) {
      current = path.join(current, seg);
      let st;
      try {
        st = await fs.lstat(current);
      } catch (err) {
        if (err?.code === "ENOENT") break;
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw httpError(400, "Symbolic links are not permitted in personal workspace");
      }
      const real = await fs.realpath(current);
      if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
        throw httpError(400, "Path escapes actor workspace");
      }
    }
    return fullPath;
  }

  function metaFilePath(actorId) {
    return path.join(metaDir, `${actorId}.json`);
  }

  async function loadMeta(actorId) {
    try {
      const raw = await fs.readFile(metaFilePath(actorId), "utf8");
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && parsed.files
        ? parsed
        : { version: 1, files: {} };
    } catch {
      return { version: 1, files: {} };
    }
  }

  async function saveMeta(actorId, meta) {
    await fs.mkdir(metaDir, { recursive: true, mode: 0o700 });
    const target = metaFilePath(actorId);
    const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    await fs.writeFile(temp, JSON.stringify(meta, null, 2), { mode: 0o600 });
    await fs.rename(temp, target);
  }

  async function buildFileRecord({
    actorId,
    actorRoot,
    relPath,
    stat,
    metaEntry = null,
    computeHashIfMissing = false,
  }) {
    const name = path.posix.basename(relPath);
    const folder =
      path.posix.dirname(relPath) === "." ? "" : path.posix.dirname(relPath);
    const absolutePath = path.join(actorRoot, ...relPath.split("/"));
    let sha256 = metaEntry?.sha256 || null;
    let mimeType = metaEntry?.mimeType || null;
    if (!sha256 && computeHashIfMissing) {
      const buf = await fs.readFile(absolutePath);
      sha256 = computeSha256(buf);
      if (!mimeType) mimeType = detectMimeType(name, buf);
    }
    if (!mimeType) {
      mimeType = detectMimeType(name);
    }
    const uploadedAt =
      metaEntry?.uploadedAt ||
      (stat.birthtimeMs ? new Date(stat.birthtimeMs).toISOString() : stat.mtime.toISOString());
    const updatedAt = stat.mtime.toISOString();
    return {
      path: relPath,
      name,
      folder,
      size: stat.size,
      mimeType,
      sha256,
      uploadedAt,
      updatedAt,
      absolutePath,
      workspacePath: `personal-documents/${actorId}/${relPath}`,
    };
  }

  async function scanTree(actorId, actorRoot, meta) {
    const folders = [];
    const files = [];
    let totalBytes = 0;

    let rootReal;
    try {
      const st = await fs.lstat(actorRoot);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { folders, files, totalBytes };
      }
      rootReal = await fs.realpath(actorRoot);
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { folders, files, totalBytes };
      }
      throw err;
    }

    async function walk(absDir, relPrefix) {
      const entries = await fs.readdir(absDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        if (entry.isSymbolicLink()) continue;
        const entryAbs = path.join(absDir, entry.name);
        const entryRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const real = await fs.realpath(entryAbs).catch(() => null);
        if (!real || (real !== rootReal && !real.startsWith(rootReal + path.sep))) {
          continue;
        }
        const st = await fs.lstat(entryAbs);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          folders.push({
            path: entryRel,
            name: entry.name,
            parent: relPrefix,
            createdAt: st.birthtimeMs
              ? new Date(st.birthtimeMs).toISOString()
              : st.mtime.toISOString(),
            updatedAt: st.mtime.toISOString(),
          });
          await walk(entryAbs, entryRel);
        } else if (st.isFile()) {
          totalBytes += st.size;
          files.push(
            await buildFileRecord({
              actorId,
              actorRoot,
              relPath: entryRel,
              stat: st,
              metaEntry: meta.files?.[entryRel] || null,
            }),
          );
        }
      }
    }

    await walk(actorRoot, "");
    folders.sort((a, b) => a.path.localeCompare(b.path));
    files.sort((a, b) => {
      const t = b.updatedAt.localeCompare(a.updatedAt);
      return t !== 0 ? t : a.name.localeCompare(b.name);
    });
    return { folders, files, totalBytes };
  }

  async function list(actorId, { folder = "", q = "" } = {}) {
    const { id, dir } = actorDirPath(actorId);
    const normFolder = normalizeRelativePath(folder, { allowEmpty: true });
    if (normFolder) {
      const targetDir = await assertNoSymlinkEscape(dir, normFolder);
      let st;
      try {
        st = await fs.lstat(targetDir);
      } catch (err) {
        if (err?.code === "ENOENT") {
          throw httpError(404, `Folder not found: ${normFolder}`);
        }
        throw err;
      }
      if (!st.isDirectory()) {
        throw httpError(400, `Not a folder: ${normFolder}`);
      }
    }

    const meta = await loadMeta(id);
    const tree = await scanTree(id, dir, meta);
    const query = String(q || "").trim().toLowerCase();

    const childCountByFolder = new Map();
    for (const f of tree.folders) {
      childCountByFolder.set(
        f.parent,
        (childCountByFolder.get(f.parent) || 0) + 1,
      );
    }
    for (const f of tree.files) {
      childCountByFolder.set(
        f.folder,
        (childCountByFolder.get(f.folder) || 0) + 1,
      );
    }

    const enrichFolder = (f) => ({
      ...f,
      itemCount: childCountByFolder.get(f.path) || 0,
    });

    let visibleFolders;
    let visibleFiles;
    if (query) {
      const inScope = (relPath) =>
        !normFolder ||
        relPath === normFolder ||
        relPath.startsWith(`${normFolder}/`);
      visibleFolders = tree.folders
        .filter(
          (f) =>
            inScope(f.path) &&
            f.path !== normFolder &&
            (f.name.toLowerCase().includes(query) ||
              f.path.toLowerCase().includes(query)),
        )
        .map(enrichFolder);
      visibleFiles = tree.files.filter(
        (f) =>
          inScope(f.path) &&
          (f.name.toLowerCase().includes(query) ||
            f.path.toLowerCase().includes(query) ||
            f.mimeType.toLowerCase().includes(query)),
      );
    } else {
      visibleFolders = tree.folders
        .filter((f) => f.parent === normFolder)
        .map(enrichFolder);
      visibleFiles = tree.files.filter((f) => f.folder === normFolder);
    }

    return {
      actorId: id,
      folder: normFolder,
      query: String(q || "").trim(),
      breadcrumbs: buildBreadcrumbs(normFolder),
      folders: visibleFolders,
      files: visibleFiles,
      allFolders: tree.folders.map((f) => f.path),
      summary: {
        totalFiles: tree.files.length,
        totalFolders: tree.folders.length,
        totalBytes: tree.totalBytes,
      },
    };
  }

  async function createFolder(actorId, folderPath) {
    const { id, dir } = await ensureActorRoot(actorId);
    const normPath = normalizeRelativePath(folderPath, { allowEmpty: false });
    const fullPath = await assertNoSymlinkEscape(dir, normPath);

    // Ensure no ancestor along the path is an existing regular file
    const parts = normPath.split("/");
    let cur = dir;
    for (const seg of parts) {
      cur = path.join(cur, seg);
      try {
        const st = await fs.lstat(cur);
        if (st.isSymbolicLink()) {
          throw httpError(400, "Symbolic links are not permitted");
        }
        if (!st.isDirectory()) {
          throw httpError(409, `A file already exists at "${seg}"`);
        }
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
    }

    await fs.mkdir(fullPath, { recursive: true, mode: 0o700 });
    const st = await fs.stat(fullPath);
    return {
      path: normPath,
      name: path.posix.basename(normPath),
      parent:
        path.posix.dirname(normPath) === "." ? "" : path.posix.dirname(normPath),
      createdAt: st.birthtimeMs
        ? new Date(st.birthtimeMs).toISOString()
        : st.mtime.toISOString(),
      updatedAt: st.mtime.toISOString(),
      itemCount: 0,
    };
  }

  async function saveFile(
    actorId,
    { folder = "", filename, content = null, contentBase64 = null, mimeType = "" },
  ) {
    const { id, dir } = await ensureActorRoot(actorId);
    const normFolder = normalizeRelativePath(folder, { allowEmpty: true });
    const safeName = normalizeFilename(filename);
    const relPath = normFolder ? `${normFolder}/${safeName}` : safeName;

    let buffer;
    let mimeHint = mimeType || "";
    if (content !== null && content !== undefined) {
      buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
    } else if (contentBase64 !== null && contentBase64 !== undefined) {
      const decoded = decodeBase64Payload(contentBase64);
      buffer = decoded.buffer;
      if (!mimeHint && decoded.mimeHint) mimeHint = decoded.mimeHint;
    } else {
      throw httpError(400, "File content is required");
    }

    if (buffer.length > maxFileBytes) {
      throw httpError(
        413,
        `File "${safeName}" exceeds the ${Math.round(maxFileBytes / (1024 * 1024))} MB limit`,
      );
    }

    const targetDir = normFolder
      ? await assertNoSymlinkEscape(dir, normFolder)
      : dir;
    if (normFolder) {
      await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
    }
    const targetPath = await assertNoSymlinkEscape(dir, relPath);

    try {
      const existing = await fs.lstat(targetPath);
      if (existing.isDirectory()) {
        throw httpError(409, `A folder already exists at "${relPath}"`);
      }
      if (existing.isSymbolicLink()) {
        throw httpError(400, "Symbolic links are not permitted");
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }

    const detectedMime = detectMimeType(safeName, buffer, mimeHint);
    const sha256 = computeSha256(buffer);
    const uploadedAt = new Date().toISOString();

    const tempPath = path.join(
      targetDir,
      `.upload-${randomBytes(8).toString("hex")}.tmp`,
    );
    try {
      await fs.writeFile(tempPath, buffer, { mode: 0o600 });
      await fs.rename(tempPath, targetPath);
    } catch (err) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
      throw err;
    }

    const meta = await loadMeta(id);
    meta.files[relPath] = {
      mimeType: detectedMime,
      sha256,
      uploadedAt,
      size: buffer.length,
    };
    await saveMeta(id, meta);

    const st = await fs.stat(targetPath);
    return buildFileRecord({
      actorId: id,
      actorRoot: dir,
      relPath,
      stat: st,
      metaEntry: meta.files[relPath],
    });
  }

  async function saveFiles(actorId, entries, { folder = "" } = {}) {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw httpError(400, "At least one file is required");
    }
    const saved = [];
    for (const entry of entries) {
      const itemFolder =
        entry.folder !== undefined && entry.folder !== null
          ? entry.folder
          : folder;
      const record = await saveFile(actorId, {
        folder: itemFolder,
        filename: entry.filename || entry.name,
        content: entry.content,
        contentBase64: entry.contentBase64,
        mimeType: entry.mimeType || entry.type || "",
      });
      saved.push(record);
    }
    return saved;
  }

  async function readFile(actorId, relPath) {
    const { id, dir } = actorDirPath(actorId);
    const normPath = normalizeRelativePath(relPath, { allowEmpty: false });
    const fullPath = await assertNoSymlinkEscape(dir, normPath);

    let st;
    try {
      st = await fs.lstat(fullPath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw httpError(404, `File not found: ${normPath}`);
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw httpError(400, "Symbolic links are not permitted");
    }
    if (!st.isFile()) {
      throw httpError(400, `Path is not a file: ${normPath}`);
    }

    const buffer = await fs.readFile(fullPath);
    const meta = await loadMeta(id);
    const existingMeta = meta.files?.[normPath] || null;
    const sha256 = existingMeta?.sha256 || computeSha256(buffer);
    const mimeType =
      existingMeta?.mimeType ||
      detectMimeType(path.posix.basename(normPath), buffer);

    const metadata = await buildFileRecord({
      actorId: id,
      actorRoot: dir,
      relPath: normPath,
      stat: st,
      metaEntry: {
        ...(existingMeta || {}),
        sha256,
        mimeType,
      },
    });
    return { ...metadata, buffer };
  }

  async function move(actorId, { fromPath, toPath }) {
    const { id, dir } = await ensureActorRoot(actorId);
    const normFrom = normalizeRelativePath(fromPath, { allowEmpty: false });
    const normTo = normalizeRelativePath(toPath, { allowEmpty: false });

    if (normFrom === normTo) {
      throw httpError(400, "Source and destination paths are identical");
    }
    if (normTo.startsWith(`${normFrom}/`)) {
      throw httpError(400, "Cannot move a folder into itself");
    }

    const fullFrom = await assertNoSymlinkEscape(dir, normFrom);
    const fullTo = await assertNoSymlinkEscape(dir, normTo);

    let fromStat;
    try {
      fromStat = await fs.lstat(fullFrom);
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw httpError(404, `Path not found: ${normFrom}`);
      }
      throw err;
    }
    if (fromStat.isSymbolicLink()) {
      throw httpError(400, "Symbolic links are not permitted");
    }

    try {
      await fs.lstat(fullTo);
      throw httpError(409, `Destination already exists: ${normTo}`);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }

    const destParentRel =
      path.posix.dirname(normTo) === "." ? "" : path.posix.dirname(normTo);
    if (destParentRel) {
      const destParentAbs = await assertNoSymlinkEscape(dir, destParentRel);
      await fs.mkdir(destParentAbs, { recursive: true, mode: 0o700 });
    }

    await fs.rename(fullFrom, fullTo);

    const meta = await loadMeta(id);
    const kind = fromStat.isDirectory() ? "folder" : "file";
    if (kind === "file") {
      if (meta.files[normFrom]) {
        meta.files[normTo] = {
          ...meta.files[normFrom],
          mimeType: detectMimeType(
            path.posix.basename(normTo),
            null,
            meta.files[normFrom].mimeType,
          ),
        };
        delete meta.files[normFrom];
      }
    } else {
      const prefix = `${normFrom}/`;
      const updated = {};
      for (const [k, v] of Object.entries(meta.files)) {
        if (k.startsWith(prefix)) {
          updated[`${normTo}/${k.slice(prefix.length)}`] = v;
        } else {
          updated[k] = v;
        }
      }
      meta.files = updated;
    }
    await saveMeta(id, meta);

    const toStat = await fs.stat(fullTo);
    const item =
      kind === "file"
        ? await buildFileRecord({
            actorId: id,
            actorRoot: dir,
            relPath: normTo,
            stat: toStat,
            metaEntry: meta.files[normTo] || null,
          })
        : {
            path: normTo,
            name: path.posix.basename(normTo),
            parent: destParentRel,
            updatedAt: toStat.mtime.toISOString(),
          };

    return {
      moved: true,
      fromPath: normFrom,
      toPath: normTo,
      kind,
      item,
    };
  }

  async function remove(actorId, relPath) {
    const { id, dir } = actorDirPath(actorId);
    const normPath = normalizeRelativePath(relPath, { allowEmpty: false });
    const fullPath = await assertNoSymlinkEscape(dir, normPath);

    let st;
    try {
      st = await fs.lstat(fullPath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw httpError(404, `Path not found: ${normPath}`);
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw httpError(400, "Symbolic links are not permitted");
    }

    const kind = st.isDirectory() ? "folder" : "file";
    if (kind === "folder") {
      await fs.rm(fullPath, { recursive: true, force: false });
    } else {
      await fs.unlink(fullPath);
    }

    const meta = await loadMeta(id);
    if (kind === "file") {
      delete meta.files[normPath];
    } else {
      const prefix = `${normPath}/`;
      for (const key of Object.keys(meta.files)) {
        if (key === normPath || key.startsWith(prefix)) {
          delete meta.files[key];
        }
      }
    }
    await saveMeta(id, meta);

    return {
      deleted: true,
      path: normPath,
      kind,
    };
  }

  async function summarize(actorId, { maxFiles = 100 } = {}) {
    const { id, dir } = actorDirPath(actorId);
    const meta = await loadMeta(id);
    const tree = await scanTree(id, dir, meta);
    const listedFiles = tree.files.slice(0, maxFiles);
    const folderPaths = tree.folders.map((f) => f.path);

    const lines = [];
    if (tree.files.length === 0 && folderPaths.length === 0) {
      lines.push(
        `Personal Workspace (${id}): empty (root: ${dir}).`,
      );
    } else {
      lines.push(
        `Personal Workspace (${id}) at ${dir}: ${tree.files.length} file(s), ${folderPaths.length} folder(s), ${formatByteSize(tree.totalBytes)}.`,
      );
      if (folderPaths.length > 0) {
        lines.push(`Folders: ${folderPaths.join(", ")}`);
      }
      for (const file of listedFiles) {
        lines.push(
          `- ${file.path} (${baseMime(file.mimeType)}, ${formatByteSize(file.size)}) -> ${file.absolutePath}`,
        );
      }
      if (tree.files.length > listedFiles.length) {
        lines.push(
          `... and ${tree.files.length - listedFiles.length} more file(s).`,
        );
      }
    }

    return {
      actorId: id,
      rootPath: dir,
      totalFiles: tree.files.length,
      totalFolders: folderPaths.length,
      totalBytes: tree.totalBytes,
      folders: folderPaths,
      files: listedFiles.map((f) => ({
        path: f.path,
        name: f.name,
        folder: f.folder,
        size: f.size,
        mimeType: f.mimeType,
        uploadedAt: f.uploadedAt,
        absolutePath: f.absolutePath,
        workspacePath: f.workspacePath,
      })),
      promptText: lines.join("\n"),
    };
  }

  const store = {
    baseDir,
    maxFileBytes,
    actorRoot: (actorId) => actorDirPath(actorId).dir,
    list,
    createFolder,
    saveFile,
    saveFiles,
    readFile,
    move,
    remove,
    summarizePersonalWorkspace: summarize,
    handleRequest: (req, res, options = {}) =>
      handlePersonalDocumentsRequest(req, res, { ...options, store }),
  };

  if (!defaultStore) {
    defaultStore = store;
  }
  return store;
}

export async function summarizePersonalWorkspace(
  actorId = DEFAULT_ACTOR_ID,
  { store = null, rootDir = null, dataDir = null, maxFiles = 100 } = {},
) {
  const targetStore =
    store ||
    (rootDir || dataDir
      ? createPersonalDocumentStore({ rootDir, dataDir })
      : defaultStore || createPersonalDocumentStore());
  return targetStore.summarizePersonalWorkspace(actorId, { maxFiles });
}

export async function handlePersonalDocumentsRequest(
  req,
  res,
  {
    url = null,
    method = null,
    actorId = DEFAULT_ACTOR_ID,
    readBody = null,
    data = undefined,
    store = null,
    rootDir = null,
    dataDir = null,
  } = {},
) {
  const parsedUrl =
    url instanceof URL
      ? url
      : new URL(req.url || "/", "http://127.0.0.1");
  const pathname = parsedUrl.pathname;

  if (
    pathname !== "/api/documents/uploads" &&
    !pathname.startsWith("/api/documents/uploads/")
  ) {
    return false;
  }

  const httpMethod = String(method || req.method || "GET").toUpperCase();
  const activeStore =
    store ||
    (rootDir || dataDir
      ? createPersonalDocumentStore({ rootDir, dataDir })
      : defaultStore || createPersonalDocumentStore());

  async function parseJsonPayload() {
    if (data !== undefined) {
      return data && typeof data === "object" ? data : {};
    }
    if (typeof readBody === "function") {
      return (await readBody(req, MAX_UPLOAD_BODY_BYTES)) || {};
    }
    const raw = await readRawBuffer(req, MAX_UPLOAD_BODY_BYTES);
    if (!raw.length) return {};
    try {
      return JSON.parse(raw.toString("utf8"));
    } catch {
      throw httpError(400, "Invalid JSON payload");
    }
  }

  try {
    // GET /api/documents/uploads?folder=<path>&q=<search>
    if (httpMethod === "GET" && pathname === "/api/documents/uploads") {
      const folder = parsedUrl.searchParams.get("folder") || "";
      const q = parsedUrl.searchParams.get("q") || "";
      const listing = await activeStore.list(actorId, { folder, q });
      send(res, 200, listing);
      return true;
    }

    // GET /api/documents/uploads/file?path=<relPath>&download=1[&encoding=base64]
    if (httpMethod === "GET" && pathname === "/api/documents/uploads/file") {
      const relPath = parsedUrl.searchParams.get("path") || "";
      const download =
        parsedUrl.searchParams.get("download") === "1" ||
        parsedUrl.searchParams.get("download") === "true";
      const encoding = parsedUrl.searchParams.get("encoding") || "";

      const record = await activeStore.readFile(actorId, relPath);
      if (encoding === "base64") {
        const text =
          isTextMime(record.mimeType) && record.size <= MAX_TEXT_PREVIEW_BYTES
            ? record.buffer.toString("utf8")
            : null;
        send(res, 200, {
          path: record.path,
          name: record.name,
          folder: record.folder,
          size: record.size,
          mimeType: record.mimeType,
          sha256: record.sha256,
          uploadedAt: record.uploadedAt,
          updatedAt: record.updatedAt,
          contentBase64: record.buffer.toString("base64"),
          text,
        });
        return true;
      }

      const bareMime = baseMime(record.mimeType);
      const mustForceAttachment = download || ACTIVE_INLINE_TYPES.has(bareMime);
      const disposition = mustForceAttachment ? "attachment" : "inline";
      const headers = {
        "content-type": record.mimeType,
        "content-length": String(record.size),
        "content-disposition": encodeContentDisposition(
          record.name,
          disposition,
        ),
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
        etag: `"${record.sha256}"`,
      };
      if (ACTIVE_INLINE_TYPES.has(bareMime)) {
        headers["content-security-policy"] = "default-src 'none'; sandbox";
      }

      res.writeHead(200, headers);
      await new Promise((resolve, reject) => {
        const stream = createReadStream(record.absolutePath);
        stream.on("error", reject);
        res.on("finish", resolve);
        res.on("close", resolve);
        stream.pipe(res);
      });
      return true;
    }

    // POST /api/documents/uploads/folders
    if (
      httpMethod === "POST" &&
      pathname === "/api/documents/uploads/folders"
    ) {
      const body = await parseJsonPayload();
      const targetPath =
        typeof body.path === "string" && body.path.trim()
          ? body.path
          : body.folder && body.name
            ? `${body.folder}/${body.name}`
            : body.name || "";
      const created = await activeStore.createFolder(actorId, targetPath);
      send(res, 201, { folder: created });
      return true;
    }

    // POST /api/documents/uploads
    if (httpMethod === "POST" && pathname === "/api/documents/uploads") {
      const contentType = String(req.headers?.["content-type"] || "").toLowerCase();

      if (data === undefined && contentType.startsWith("multipart/form-data")) {
        const raw = await readRawBuffer(req, MAX_UPLOAD_BODY_BYTES);
        const parsed = parseMultipartFormData(
          raw,
          req.headers?.["content-type"] || "",
        );
        const folder =
          parsed.fields.folder || parsedUrl.searchParams.get("folder") || "";
        const saved = await activeStore.saveFiles(actorId, parsed.files, {
          folder,
        });
        send(res, 201, {
          file: saved[0] || null,
          files: saved,
        });
        return true;
      }

      if (
        data === undefined &&
        contentType &&
        !contentType.includes("application/json")
      ) {
        const raw = await readRawBuffer(req, MAX_UPLOAD_BODY_BYTES);
        const rawFilename =
          req.headers?.["x-filename"] ||
          parsedUrl.searchParams.get("filename") ||
          "";
        const folder =
          req.headers?.["x-folder"] ||
          parsedUrl.searchParams.get("folder") ||
          "";
        const saved = await activeStore.saveFile(actorId, {
          folder: String(folder || ""),
          filename: String(rawFilename || ""),
          content: raw,
          mimeType: contentType,
        });
        send(res, 201, { file: saved, files: [saved] });
        return true;
      }

      const body = await parseJsonPayload();
      const folder = typeof body.folder === "string" ? body.folder : "";
      if (Array.isArray(body.files)) {
        const saved = await activeStore.saveFiles(actorId, body.files, {
          folder,
        });
        send(res, 201, {
          file: saved[0] || null,
          files: saved,
        });
        return true;
      }

      const saved = await activeStore.saveFile(actorId, {
        folder,
        filename: body.filename || body.name,
        contentBase64: body.contentBase64,
        mimeType: body.mimeType || body.type || "",
      });
      send(res, 201, { file: saved, files: [saved] });
      return true;
    }

    // PATCH /api/documents/uploads
    if (httpMethod === "PATCH" && pathname === "/api/documents/uploads") {
      const body = await parseJsonPayload();
      const result = await activeStore.move(actorId, {
        fromPath: body.fromPath,
        toPath: body.toPath,
      });
      send(res, 200, result);
      return true;
    }

    // DELETE /api/documents/uploads?path=<relPath>
    if (httpMethod === "DELETE" && pathname === "/api/documents/uploads") {
      let targetPath = parsedUrl.searchParams.get("path") || "";
      if (!targetPath) {
        const body = await parseJsonPayload().catch(() => ({}));
        if (typeof body?.path === "string") targetPath = body.path;
      }
      const result = await activeStore.remove(actorId, targetPath);
      send(res, 200, result);
      return true;
    }

    send(res, 405, { error: "Method not allowed" });
    return true;
  } catch (error) {
    sendError(res, error);
    return true;
  }
}
