import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { send } from "./http.mjs";

const execFileAsync = promisify(execFile);

const TRUSTED_ACTOR_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const PERSONAL_MEMORY_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

// Precomputed IEEE 802.3 CRC-32 lookup table for PKZIP entries.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function httpError(status, message, code = undefined) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  if (code) err.code = code;
  return err;
}

export function crc32(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

function encodeDosDateTime(dateInput) {
  const d =
    dateInput instanceof Date && !Number.isNaN(dateInput.getTime())
      ? dateInput
      : new Date();
  const year = Math.max(1980, Math.min(2107, d.getUTCFullYear()));
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const minutes = d.getUTCMinutes();
  const seconds = Math.floor(d.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function normalizeZipEntryName(rawName) {
  if (typeof rawName !== "string" || !rawName.trim()) {
    throw new Error("ZIP entry name must be a non-empty string");
  }
  const normalized = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (!parts.length) {
    throw new Error("ZIP entry name must contain a path");
  }
  for (const part of parts) {
    if (part === "." || part === ".." || part.includes("\0")) {
      throw new Error(`Unsafe ZIP entry path: ${rawName}`);
    }
  }
  return parts.join("/");
}

/**
 * Pure-Node standard PKZIP builder (DEFLATE via zlib.deflateRawSync + CRC32 +
 * local file headers + central directory + EOCD). Zero external dependencies.
 */
export function createZipArchive(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError("entries must be an array");
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const seenNames = new Set();

  for (const rawEntry of entries) {
    const name = normalizeZipEntryName(rawEntry.name);
    if (seenNames.has(name)) continue;
    seenNames.add(name);

    const data = Buffer.isBuffer(rawEntry.data)
      ? rawEntry.data
      : rawEntry.data instanceof Uint8Array
        ? Buffer.from(rawEntry.data)
        : Buffer.from(String(rawEntry.data ?? ""), "utf8");
    const nameBuf = Buffer.from(name, "utf8");
    const { dosTime, dosDate } = encodeDosDateTime(rawEntry.mtime);
    const checksum = crc32(data);

    let method = 0; // STORE
    let payload = data;
    if (data.length > 0) {
      const deflated = zlib.deflateRawSync(data, { level: 6 });
      if (deflated.length < data.length) {
        method = 8; // DEFLATE
        payload = deflated;
      }
    }

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // general purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(method, 8); // compression method
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, payload);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by (Unix, 2.0)
    centralHeader.writeUInt16LE(20, 6); // version needed (2.0)
    centralHeader.writeUInt16LE(0x0800, 8); // general purpose bit flag (UTF-8)
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external file attributes (regular file)
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const entryCount = seenNames.size;

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(entryCount, 8); // entries on this disk
  eocd.writeUInt16LE(entryCount, 10); // total entries
  eocd.writeUInt32LE(centralDir.length, 12); // central dir size
  eocd.writeUInt32LE(offset, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Pure-Node PKZIP parser that verifies EOCD, central directory, local headers,
 * and CRC-32 checksums on every entry.
 */
export function parseZipArchive(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 22) {
    throw new Error("Invalid ZIP archive: too short");
  }

  // Locate EOCD signature 0x06054b50 searching backwards (supports comments up to 64 KiB).
  const minPos = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: EOCD record not found");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralSize = buf.readUInt32LE(eocdOffset + 12);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);

  if (centralOffset + centralSize > eocdOffset) {
    throw new Error("Invalid ZIP archive: central directory out of bounds");
  }

  const entries = new Map();
  let cursor = centralOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > centralOffset + centralSize) {
      throw new Error("Invalid ZIP archive: truncated central directory entry");
    }
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: bad central directory signature");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);

    const name = buf
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > centralOffset) {
      throw new Error(`Invalid ZIP archive: local header out of bounds for ${name}`);
    }
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP archive: bad local header signature for ${name}`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > centralOffset) {
      throw new Error(`Invalid ZIP archive: compressed data out of bounds for ${name}`);
    }
    const compressed = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compressed);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    if (data.length !== uncompressedSize) {
      throw new Error(`ZIP size mismatch for ${name}`);
    }
    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(`ZIP CRC-32 mismatch for ${name}`);
    }
    entries.set(name, {
      name,
      method,
      crc32: actualCrc,
      compressedSize,
      uncompressedSize,
      data,
    });
  }

  return entries;
}

export async function resolveFossilBinary(env = process.env) {
  if (env && Object.prototype.hasOwnProperty.call(env, "OMOS_FOSSIL_BINARY")) {
    const explicit = String(env.OMOS_FOSSIL_BINARY ?? "").trim();
    if (!explicit || explicit === "none" || explicit === "false") {
      return null;
    }
    try {
      await fs.access(explicit, fs.constants.X_OK);
      return explicit;
    } catch {
      return null;
    }
  }
  const candidates = ["/usr/local/bin/fossil", "/usr/bin/fossil"];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  const pathEnv = String(env?.PATH || process.env.PATH || "");
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, "fossil");
    try {
      await fs.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function sanitizeSlug(raw) {
  const clean = String(raw || "owner")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return clean || "owner";
}

function utcDateStamp(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

async function readSafeRegularFile(baseDir, candidatePath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(candidatePath);
  if (
    resolvedTarget !== resolvedBase &&
    !resolvedTarget.startsWith(resolvedBase + path.sep)
  ) {
    return null;
  }
  try {
    const st = await fs.lstat(resolvedTarget);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const baseReal = await fs.realpath(resolvedBase);
    const targetReal = await fs.realpath(resolvedTarget);
    if (
      targetReal !== baseReal &&
      !targetReal.startsWith(baseReal + path.sep)
    ) {
      return null;
    }
    const data = await fs.readFile(resolvedTarget);
    return { data, mtime: st.mtime };
  } catch {
    return null;
  }
}

async function walkRegularFiles(rootDir, { maxFiles = 2000, maxTotalBytes = 100 * 1024 * 1024 } = {}) {
  const files = [];
  let totalBytes = 0;
  const resolvedRoot = path.resolve(rootDir);

  let rootReal;
  try {
    const st = await fs.lstat(resolvedRoot);
    if (!st.isDirectory() || st.isSymbolicLink()) return files;
    rootReal = await fs.realpath(resolvedRoot);
  } catch {
    return files;
  }

  async function walk(absDir, relPrefix) {
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) continue;
      const absPath = path.join(absDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const real = await fs.realpath(absPath).catch(() => null);
      if (!real || (real !== rootReal && !real.startsWith(rootReal + path.sep))) {
        continue;
      }
      let st;
      try {
        st = await fs.lstat(absPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(absPath, relPath);
      } else if (st.isFile()) {
        if (totalBytes + st.size > maxTotalBytes) continue;
        const data = await fs.readFile(absPath);
        totalBytes += data.length;
        files.push({ relPath, data, mtime: st.mtime });
      }
    }
  }

  await walk(resolvedRoot, "");
  return files;
}

async function collectPersonalUploads({
  personalDocuments,
  projectDir,
  actorId,
}) {
  let actorRoot = null;
  if (personalDocuments && typeof personalDocuments.actorRoot === "function") {
    actorRoot = personalDocuments.actorRoot(actorId);
  } else if (projectDir) {
    actorRoot = path.join(path.resolve(projectDir), "personal-documents", actorId);
  }
  if (!actorRoot) return [];
  const files = await walkRegularFiles(actorRoot);
  return files.map((file) => ({
    name: `my-uploads/${file.relPath}`,
    data: file.data,
    mtime: file.mtime,
  }));
}

async function collectPersonalContext({
  projectDir,
  canonicalActorId,
  isScopedEmployee,
}) {
  if (!projectDir) return [];
  const baseRoot = path.resolve(projectDir, "personal-context");
  const candidateActors = isScopedEmployee
    ? [canonicalActorId]
    : [canonicalActorId, "owner"];
  const seen = new Set();
  const collected = [];

  for (const id of candidateActors) {
    if (!id || !TRUSTED_ACTOR_ID_RE.test(id)) continue;
    const memDir = path.resolve(baseRoot, id, "memory");
    if (!memDir.startsWith(baseRoot + path.sep)) continue;
    let entries;
    try {
      const dirStat = await fs.lstat(memDir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
      entries = await fs.readdir(memDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (
        !entry.isFile() ||
        entry.isSymbolicLink() ||
        !PERSONAL_MEMORY_FILENAME_RE.test(entry.name)
      ) {
        continue;
      }
      if (seen.has(entry.name)) continue;
      const target = path.resolve(memDir, entry.name);
      const read = await readSafeRegularFile(memDir, target);
      if (!read) continue;
      seen.add(entry.name);
      collected.push({
        name: `personal-context/memory/${entry.name}`,
        data: read.data,
        mtime: read.mtime,
      });
    }
  }

  return collected;
}

async function collectScopedConversations({
  sessions,
  canonicalActorId,
  isScopedEmployee,
}) {
  if (!sessions || typeof sessions.list !== "function") {
    return [];
  }
  const actorQuery = isScopedEmployee ? canonicalActorId : null;
  let listed = [];
  try {
    listed = await sessions.list({ actorId: actorQuery });
  } catch {
    return [];
  }

  // Defense-in-depth: for local owner, strip any session explicitly owned by a
  // different scoped employee so Owner Privacy Lockout holds unconditionally.
  const owned = listed.filter((item) => {
    if (!item?.id) return false;
    const metaOwner =
      sessions.sessionMeta?.get(item.id)?.ownerActorId ||
      sessions.bySession?.get(item.id)?.actorId ||
      null;
    if (isScopedEmployee) {
      return !metaOwner || metaOwner === canonicalActorId;
    }
    if (
      metaOwner &&
      metaOwner !== "local-owner" &&
      metaOwner !== "owner"
    ) {
      return false;
    }
    return true;
  });

  const transcripts = [];
  for (const conv of owned) {
    let messages = [];
    if (typeof sessions.read === "function") {
      try {
        const read = await sessions.read(conv.id, { actorId: actorQuery });
        if (Array.isArray(read?.messages)) {
          messages = read.messages.map((m) => ({
            id: m.id,
            role: m.role,
            text: m.text,
            ...(m.createdAt ? { createdAt: m.createdAt } : {}),
            ...(m.images ? { images: m.images } : {}),
          }));
        }
      } catch {
        // If actor access assertion fails, never include the conversation.
        continue;
      }
    }
    transcripts.push({
      id: conv.id,
      title: conv.title || "Conversation",
      createdAt: conv.createdAt || null,
      updatedAt: conv.updatedAt || null,
      metadata: conv.metadata || {},
      messages,
    });
  }

  return transcripts;
}

function collectScopedCheckins({ checkins, canonicalActorId }) {
  if (!checkins || typeof checkins.listCheckins !== "function") {
    return { preferences: null, checkins: [] };
  }
  const listed = checkins.listCheckins({
    actorId: canonicalActorId,
    scope: "all",
    includeCancelled: true,
  });
  const owned = Array.isArray(listed?.checkins)
    ? listed.checkins.filter((c) => c && c.actorId === canonicalActorId)
    : [];
  const preferences =
    listed?.preferences ||
    (typeof checkins.getPreferences === "function"
      ? checkins.getPreferences(canonicalActorId)
      : null);
  return { preferences, checkins: owned };
}

async function findDedicatedActorFossil({ projectDir, homeDir, canonicalActorId }) {
  if (!canonicalActorId || !TRUSTED_ACTOR_ID_RE.test(canonicalActorId)) {
    return null;
  }
  const candidates = [];
  if (projectDir) {
    const actorFossilsDir = path.resolve(projectDir, "actor-fossils");
    candidates.push({
      baseDir: actorFossilsDir,
      filePath: path.resolve(actorFossilsDir, `${canonicalActorId}.fossil`),
    });
  }
  if (homeDir) {
    const homeActorsDir = path.resolve(homeDir, ".fx", "actors", canonicalActorId);
    candidates.push({
      baseDir: homeActorsDir,
      filePath: path.resolve(homeActorsDir, "workspace.fossil"),
    });
  }
  for (const { baseDir, filePath } of candidates) {
    const found = await readSafeRegularFile(baseDir, filePath);
    if (found && found.data.length > 0) {
      return found;
    }
  }
  return null;
}

async function buildIsolatedPerActorFossil({
  fossilBinary,
  actorId,
  actorSlug,
  files,
  exportedAtIso,
}) {
  const tmpRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), `omos-actor-fossil-${actorSlug}-`),
  );
  const tmpHome = path.join(tmpRoot, "home");
  const tmpWork = path.join(tmpRoot, "work");
  const repoPath = path.join(tmpRoot, "workspace.fossil");

  try {
    await fs.mkdir(tmpHome, { recursive: true, mode: 0o700 });
    await fs.mkdir(tmpWork, { recursive: true, mode: 0o700 });

    const execEnv = {
      ...process.env,
      HOME: tmpHome,
      USER: actorSlug,
      FOSSIL_USER: actorSlug,
    };
    const runFossil = (args, cwd = tmpWork) =>
      execFileAsync(fossilBinary, args, {
        cwd,
        env: execEnv,
        timeout: 30_000,
        maxBuffer: 10 * 1024 * 1024,
      });

    await runFossil(
      [
        "init",
        repoPath,
        "--project-name",
        `omos-workspace-${actorSlug}`,
        "--admin-user",
        actorSlug,
      ],
      tmpRoot,
    );

    await runFossil(["open", repoPath, "--force", "--user", actorSlug], tmpWork);

    for (const file of files) {
      const safeName = normalizeZipEntryName(file.name);
      const dest = path.resolve(tmpWork, safeName);
      if (!dest.startsWith(tmpWork + path.sep)) {
        throw new Error(`Refusing to write outside Fossil staging dir: ${safeName}`);
      }
      await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await fs.writeFile(dest, file.data, { mode: 0o600 });
    }

    if (files.length > 0) {
      await runFossil(["add", "."], tmpWork);
    }
    await runFossil(
      [
        "commit",
        "-m",
        `Portable workspace backup for ${actorId} (${exportedAtIso})`,
        "--user",
        actorSlug,
        "--no-warnings",
        "--allow-empty",
      ],
      tmpWork,
    );
    await runFossil(["close"], tmpWork);

    const data = await fs.readFile(repoPath);
    return data;
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

function resolveExportCompanySlug(companyName) {
  const raw = String(companyName || "").trim();
  if (!raw || raw.toLowerCase() === "omniseed") {
    return "omos";
  }
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || "omos";
}

function resolveExportCompanyName({
  companyName = null,
  branding = null,
  env = process.env,
} = {}) {
  if (typeof companyName === "string" && companyName.trim()) {
    return companyName.trim();
  }
  if (branding) {
    const live =
      typeof branding.getBranding === "function"
        ? branding.getBranding()
        : branding;
    if (typeof live?.companyName === "string" && live.companyName.trim()) {
      return live.companyName.trim();
    }
  }
  if (
    typeof env?.OMOS_COMPANY_NAME === "string" &&
    env.OMOS_COMPANY_NAME.trim()
  ) {
    return env.OMOS_COMPANY_NAME.trim();
  }
  return "OmniSeed";
}

export async function buildWorkspaceExport({
  requestActor,
  projectDir = null,
  homeDir = os.homedir(),
  personalDocuments = null,
  sessions = null,
  checkins = null,
  env = process.env,
  fossilBinary = undefined,
  format = "zip",
  now = new Date(),
  companyName = null,
  branding = null,
} = {}) {
  const isScopedEmployee = Boolean(
    requestActor?.isScopedEmployee && requestActor?.actorId,
  );
  const canonicalActorId = isScopedEmployee
    ? String(requestActor.actorId).trim()
    : "local-owner";
  if (isScopedEmployee && !TRUSTED_ACTOR_ID_RE.test(canonicalActorId)) {
    throw httpError(400, "Invalid actor identity");
  }
  const personalDocsActorId = isScopedEmployee ? canonicalActorId : "owner";
  const displayName =
    typeof requestActor?.name === "string" && requestActor.name.trim()
      ? requestActor.name.trim()
      : isScopedEmployee
        ? canonicalActorId
        : "Workspace owner";
  const role =
    typeof requestActor?.role === "string" && requestActor.role.trim()
      ? requestActor.role.trim()
      : isScopedEmployee
        ? "member"
        : "owner";

  const exportDate = now instanceof Date ? now : new Date(now);
  const exportedAt = exportDate.toISOString();
  const dateStamp = utcDateStamp(exportDate);
  const actorSlug = sanitizeSlug(canonicalActorId);

  const [uploadEntries, contextEntries, conversations] = await Promise.all([
    collectPersonalUploads({
      personalDocuments,
      projectDir,
      actorId: personalDocsActorId,
    }),
    collectPersonalContext({
      projectDir,
      canonicalActorId,
      isScopedEmployee,
    }),
    collectScopedConversations({
      sessions,
      canonicalActorId,
      isScopedEmployee,
    }),
  ]);
  const checkinBundle = collectScopedCheckins({
    checkins,
    canonicalActorId,
  });

  const conversationsPayload = {
    schemaVersion: "omos.workspace-conversations/v1",
    actorId: canonicalActorId,
    exportedAt,
    count: conversations.length,
    conversations,
  };
  const checkinsPayload = {
    schemaVersion: "omos.workspace-checkins/v1",
    actorId: canonicalActorId,
    exportedAt,
    count: checkinBundle.checkins.length,
    preferences: checkinBundle.preferences,
    checkins: checkinBundle.checkins,
  };

  const conversationsBuf = Buffer.from(
    JSON.stringify(conversationsPayload, null, 2) + "\n",
    "utf8",
  );
  const checkinsBuf = Buffer.from(
    JSON.stringify(checkinsPayload, null, 2) + "\n",
    "utf8",
  );

  const exportCompanyName = resolveExportCompanyName({
    companyName,
    branding,
    env,
  });
  const companySlug = resolveExportCompanySlug(exportCompanyName);
  const readmeHeading = `${exportCompanyName} Portable Workspace Backup`;
  const readmeText = [
    readmeHeading,
    "=".repeat(readmeHeading.length),
    "",
    `Account:      ${displayName} (${canonicalActorId})`,
    `Role:         ${role}`,
    `Exported At:  ${exportedAt}`,
    "",
    "Privacy & Isolation",
    "-------------------",
    "This archive was generated strictly for your own account under Owner Privacy Lockout.",
    "It contains ONLY your own uploads, personal context memory, conversations, and check-ins.",
    "Zero API keys, passwords, session cookies, tokens, or other users' data are included.",
    "",
    "Contents",
    "--------",
    "- manifest.json          Checksums (SHA-256) and inventory of exported files",
    "- workspace.fossil       Standalone Fossil repository with your personal workspace snapshot",
    "                         (or workspace-bundle.json if Fossil is unavailable on the host)",
    "- my-uploads/            Your uploaded personal documents and folders",
    "- personal-context/      Your personal context memory files",
    "- conversations.json     Your private conversation history and transcripts",
    "- checkins.json          Your check-ins and notification preferences",
    "",
    "Opening your Fossil repository locally:",
    "  mkdir my-workspace && cd my-workspace",
    "  fossil open ../workspace.fossil",
    "",
  ].join("\n");
  const readmeBuf = Buffer.from(readmeText, "utf8");

  const coreEntries = [
    { name: "README.txt", data: readmeBuf, mtime: exportDate },
    ...uploadEntries,
    ...contextEntries,
    { name: "conversations.json", data: conversationsBuf, mtime: exportDate },
    { name: "checkins.json", data: checkinsBuf, mtime: exportDate },
  ];

  // Resolve or build standalone zero-leak per-actor Fossil repository.
  let fossilData = null;
  let fossilSource = "none";
  const dedicatedFossil = await findDedicatedActorFossil({
    projectDir,
    homeDir,
    canonicalActorId,
  });
  if (dedicatedFossil) {
    fossilData = dedicatedFossil.data;
    fossilSource = "dedicated-actor-fossil";
  } else {
    const resolvedFossilBin =
      fossilBinary !== undefined ? fossilBinary : await resolveFossilBinary(env);
    if (resolvedFossilBin) {
      fossilData = await buildIsolatedPerActorFossil({
        fossilBinary: resolvedFossilBin,
        actorId: canonicalActorId,
        actorSlug,
        files: coreEntries,
        exportedAtIso: exportedAt,
      });
      fossilSource = "generated-per-actor-fossil";
    }
  }

  if (format === "fossil") {
    if (!fossilData) {
      throw httpError(
        503,
        "Fossil binary is not available on this host to build a standalone .fossil backup",
      );
    }
    const filename = `${companySlug}-workspace-${actorSlug}-${dateStamp}.fossil`;
    return {
      format: "fossil",
      actorId: canonicalActorId,
      exportedAt,
      filename,
      mimeType: "application/octet-stream",
      buffer: fossilData,
      size: fossilData.length,
      sha256: sha256Hex(fossilData),
      fossilIncluded: true,
      fossilSource,
      counts: {
        uploads: uploadEntries.length,
        personalContext: contextEntries.length,
        conversations: conversations.length,
        checkins: checkinBundle.checkins.length,
      },
    };
  }

  const archiveEntries = [...coreEntries];
  if (fossilData) {
    archiveEntries.push({
      name: "workspace.fossil",
      data: fossilData,
      mtime: exportDate,
    });
  } else {
    fossilSource = "bundle-fallback";
    const fallbackBundle = {
      schemaVersion: "omos.workspace-bundle/v1",
      actorId: canonicalActorId,
      exportedAt,
      note: "Fossil binary was not available on this host; all workspace data is included in this portable JSON bundle and alongside it in the archive.",
      files: coreEntries.map((entry) => ({
        path: entry.name,
        bytes: entry.data.length,
        sha256: sha256Hex(entry.data),
      })),
    };
    archiveEntries.push({
      name: "workspace-bundle.json",
      data: Buffer.from(JSON.stringify(fallbackBundle, null, 2) + "\n", "utf8"),
      mtime: exportDate,
    });
  }

  const manifest = {
    schemaVersion: "omos.workspace-export/v1",
    actorId: canonicalActorId,
    name: displayName,
    role,
    isScopedEmployee,
    exportedAt,
    format: "zip",
    fossilIncluded: Boolean(fossilData),
    fossilSource,
    counts: {
      uploads: uploadEntries.length,
      personalContext: contextEntries.length,
      conversations: conversations.length,
      checkins: checkinBundle.checkins.length,
      totalFiles: archiveEntries.length + 1,
    },
    files: archiveEntries.map((entry) => ({
      path: entry.name,
      bytes: entry.data.length,
      sha256: sha256Hex(entry.data),
    })),
    privacyNotice:
      "Exported strictly for the authenticated account. Contains zero credentials, API keys, tokens, or other users' data.",
  };

  const manifestBuf = Buffer.from(
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8",
  );

  const finalEntries = [
    { name: "manifest.json", data: manifestBuf, mtime: exportDate },
    ...archiveEntries,
  ];

  const zipBuffer = createZipArchive(finalEntries);
  const filename = `${companySlug}-workspace-${actorSlug}-${dateStamp}.zip`;

  return {
    format: "zip",
    actorId: canonicalActorId,
    exportedAt,
    filename,
    mimeType: "application/zip",
    buffer: zipBuffer,
    size: zipBuffer.length,
    sha256: sha256Hex(zipBuffer),
    fossilIncluded: Boolean(fossilData),
    fossilSource,
    counts: manifest.counts,
    manifest,
  };
}

export async function handleWorkspaceExportRequest(
  req,
  res,
  {
    url = null,
    method = null,
    requestActor = null,
    isAdminOrigin = false,
    projectDir = null,
    homeDir = os.homedir(),
    personalDocuments = null,
    sessions = null,
    checkins = null,
    env = process.env,
    fossilBinary = undefined,
    companyName = null,
    branding = null,
  } = {},
) {
  const parsedUrl =
    url instanceof URL ? url : new URL(req.url || "/", "http://127.0.0.1");
  if (parsedUrl.pathname !== "/api/workspace/export") {
    return false;
  }

  // Owner Privacy Lockout: Fleet Admin origin can NEVER access personal exports.
  if (isAdminOrigin) {
    send(res, 404, {
      error: "Personal workspace routes are disabled on the Admin origin",
    });
    return true;
  }

  const httpMethod = String(method || req.method || "GET").toUpperCase();
  if (httpMethod !== "GET") {
    send(res, 405, { error: "Method not allowed" });
    return true;
  }

  try {
    const actor = requestActor || {
      actorId: null,
      name: "Workspace owner",
      role: "owner",
      isScopedEmployee: false,
    };

    // Strict Actor Scoping: reject any cross-actor ?actorId= attempt with 403.
    const requestedActorId = (
      parsedUrl.searchParams.get("actorId") ??
      parsedUrl.searchParams.get("actor_id") ??
      ""
    ).trim();
    if (requestedActorId) {
      if (actor.isScopedEmployee) {
        if (requestedActorId !== actor.actorId) {
          throw httpError(
            403,
            "Forbidden: you can only export your own workspace",
          );
        }
      } else if (
        requestedActorId !== "local-owner" &&
        requestedActorId !== "owner"
      ) {
        throw httpError(
          403,
          "Forbidden: you can only export your own workspace",
        );
      }
    }

    const format = (parsedUrl.searchParams.get("format") || "zip")
      .trim()
      .toLowerCase();
    if (format !== "zip" && format !== "fossil") {
      throw httpError(400, "Unsupported export format. Use 'zip' or 'fossil'.");
    }

    const encoding = (parsedUrl.searchParams.get("encoding") || "binary")
      .trim()
      .toLowerCase();
    if (encoding !== "binary" && encoding !== "base64") {
      throw httpError(
        400,
        "Unsupported encoding. Use 'binary' or 'base64'.",
      );
    }

    const exported = await buildWorkspaceExport({
      requestActor: actor,
      projectDir,
      homeDir,
      personalDocuments,
      sessions,
      checkins,
      env,
      fossilBinary,
      format,
      companyName,
      branding,
    });

    if (encoding === "base64") {
      send(res, 200, {
        ok: true,
        filename: exported.filename,
        mimeType: exported.mimeType,
        size: exported.size,
        sha256: exported.sha256,
        format: exported.format,
        actorId: exported.actorId,
        exportedAt: exported.exportedAt,
        fossilIncluded: exported.fossilIncluded,
        fossilSource: exported.fossilSource,
        counts: exported.counts,
        contentBase64: exported.buffer.toString("base64"),
      });
      return true;
    }

    const safeFilename = exported.filename.replace(/[\r\n"\\]/g, "_");
    res.writeHead(200, {
      "content-type": exported.mimeType,
      "content-disposition": `attachment; filename="${safeFilename}"`,
      "content-length": String(exported.size),
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "x-workspace-export-sha256": exported.sha256,
    });
    res.end(exported.buffer);
    return true;
  } catch (err) {
    const status = Number.isInteger(err?.status)
      ? err.status
      : Number.isInteger(err?.statusCode)
        ? err.statusCode
        : 500;
    send(res, status, { error: err?.message || "Workspace export failed" });
    return true;
  }
}
