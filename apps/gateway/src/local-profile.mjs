import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const maxPhotoBytes = 512 * 1024;

function photo(content) {
  if (typeof content !== "string" || content.length > maxPhotoBytes * 1.4)
    throw Error("Choose a photo up to 512 KB");
  const bytes = Buffer.from(content, "base64");
  if (
    !bytes.length ||
    bytes.length > maxPhotoBytes ||
    bytes.toString("base64") !== content
  )
    throw Error("Invalid profile photo");
  let mime;
  if (
    bytes.length >= 24 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    mime = "image/png";
  else if (
    bytes.length >= 4 &&
    bytes[0] === 255 &&
    bytes[1] === 216 &&
    bytes[2] === 255
  )
    mime = "image/jpeg";
  else if (
    bytes.length >= 16 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  )
    mime = "image/webp";
  else throw Error("Choose a PNG, JPEG or WebP photo");
  return `data:${mime};base64,${content}`;
}

// Account appearance is operational profile state, alongside native sessions.
// It is independent of both the editable workspace source and disposable caches.
export class LocalProfile {
  constructor(directory) {
    this.directory = directory;
    this.file = path.join(directory, "local-owner.json");
  }
  async read() {
    let stored;
    try {
      if ((await fs.stat(this.file)).size > maxPhotoBytes * 1.4 + 1024)
        return null;
      stored = JSON.parse(await fs.readFile(this.file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
      throw error;
    }
    if (stored?.version !== "omos.ui-profile/v1" || stored.photo === null)
      return null;
    try {
      return photo(stored.photo);
    } catch {
      return null;
    }
  }
  async update(content) {
    const avatarUrl = content === null ? null : photo(content);
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.directory, randomUUID() + ".tmp");
    try {
      await fs.writeFile(
        temporary,
        JSON.stringify({ version: "omos.ui-profile/v1", photo: content }),
        { flag: "wx", mode: 0o600 },
      );
      await fs.rename(temporary, this.file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return avatarUrl;
  }
}

// The filesystem profile is an import source only. New updates go through the
// native host so exports carry both the record and the content-addressed photo.
export class WorkspaceProfile {
  constructor(native, legacyDirectory) {
    this.native = native;
    this.legacy = new LocalProfile(legacyDirectory);
    this.pendingImport = null;
  }
  async read() {
    const current = await this.native.request("profile.read");
    if (current.exists)
      return current.content === null ? null : photo(current.content);
    // Coalesce simultaneous bootstrap reads. Keep the original file available
    // until a verified portable export has been made by the owner.
    this.pendingImport ??= (async () => {
      const previous = await this.legacy.read();
      if (previous === null) return null;
      const identity = await this.native.request("initialize");
      if (typeof identity.workspace !== "string" || !identity.workspace)
        throw Error("Workspace identity is unavailable for profile migration");
      const marker = path.join(this.legacy.directory, "workspace-import.json");
      const temporary = marker + "." + randomUUID();
      await fs.mkdir(this.legacy.directory, { recursive: true, mode: 0o700 });
      try {
        const file = await fs.open(temporary, "wx", 0o600);
        try {
          await file.writeFile(
            JSON.stringify({ version: 1, workspace: identity.workspace }),
          );
          await file.sync();
        } finally {
          await file.close();
        }
        try {
          await fs.link(temporary, marker);
          const directory = await fs.open(this.legacy.directory, "r");
          try {
            await directory.sync();
          } finally {
            await directory.close();
          }
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
        }
      } finally {
        await fs.rm(temporary, { force: true });
      }
      const destination = JSON.parse(await fs.readFile(marker, "utf8"));
      if (
        destination.version !== 1 ||
        destination.workspace !== identity.workspace
      )
        return null;
      const encoded = previous.slice(previous.indexOf(",") + 1);
      const imported = await this.native.request("profile.update", {
        content: encoded,
      });
      return photo(imported.content);
    })().finally(() => {
      this.pendingImport = null;
    });
    return this.pendingImport;
  }
  async update(content) {
    const avatarUrl = content === null ? null : photo(content);
    await this.native.request("profile.update", { content });
    return avatarUrl;
  }
}
