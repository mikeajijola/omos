import fs from "node:fs/promises";
import path from "node:path";
import { sourceTargets } from "./ui-activity.mjs";
import { EventEmitter } from "node:events";
import {
  compileSource,
  compilerIdentity,
  sha,
  templateFiles,
} from "./compiler.mjs";

// Package bytes become materialization inputs only after matching Fossil's
// authorized inventory. Existing workspaces also load without this template.
const packageSources = new Map();
async function trustedSources(compiler) {
  if (!packageSources.has(compiler)) {
    const pending = templateFiles()
      .then((files) => {
        const sources = new Map();
        let total = 0;
        if (files.length > 512) return sources;
        for (const file of files) {
          const bytes = Buffer.from(file.content, "base64");
          total += bytes.length;
          if (bytes.length > 1024 * 1024 || total > 8 * 1024 * 1024)
            return new Map();
          sources.set(sha(bytes), bytes);
        }
        return sources;
      })
      .catch(() => new Map());
    packageSources.set(compiler, pending);
    while (packageSources.size > 2)
      packageSources.delete(packageSources.keys().next().value);
  }
  return packageSources.get(compiler);
}

export class Artifacts extends EventEmitter {
  constructor({ native, cacheRoot }) {
    super();
    this.native = native;
    this.cacheRoot = cacheRoot;
    this.current = null;
    this.saved = null;
    this.previewError = "";
    this.checkedSource = "";
    this.builds = new Map();
    this.lastTrunk = "";
    this.session = null;
    this.previewSession = null;
    this.polling = false;
    this.previewEnabled = true;
  }
  async start({ install = true } = {}) {
    await fs.mkdir(this.cacheRoot, { recursive: true, mode: 0o700 });
    const status = await this.native.request("snapshot", {
      action: "fossil.status",
    });
    let source;
    try {
      source = await this.native.request("ui.inspect", {
        revision: status.trunk_revision,
      });
    } catch (error) {
      if (error.code !== "UiNotInstalled" || !install) throw error;
      const files = await templateFiles();
      await compileSource(files);
      await this.native.request(
        "ui.install",
        { revision: status.trunk_revision, files },
        { timeout: 60000 },
      );
      const after = await this.native.request("snapshot", {
        action: "fossil.status",
      });
      source = await this.native.request("ui.inspect", {
        revision: after.trunk_revision,
      });
    }
    this.saved = await this.build(source);
    this.current = this.saved;
    this.lastTrunk = this.saved.revision;
    this.timer = setInterval(() => void this.refresh(), 5000);
    this.timer.unref();
    return this.current;
  }
  stop() {
    clearInterval(this.timer);
  }
  async sourceFile(file, revision, packaged) {
    const cache = path.join(this.cacheRoot, "content-" + file.sha256);
    try {
      const bytes = await fs.readFile(cache);
      if (bytes.length === file.bytes && sha(bytes) === file.sha256)
        return bytes;
    } catch {}
    const sources =
      packaged ?? (await trustedSources(await compilerIdentity()));
    const candidate = sources.get(file.sha256);
    if (candidate?.length === file.bytes && sha(candidate) === file.sha256) {
      const bytes = Buffer.from(candidate);
      await fs.writeFile(cache, bytes, { mode: 0o600 });
      return bytes;
    }
    let offset = 0;
    const chunks = [];
    do {
      const page = await this.native.request("ui.read", {
        revision,
        path: file.path,
        offset,
      });
      if (
        page.sha256 !== file.sha256 ||
        page.bytes !== file.bytes ||
        page.offset !== offset
      )
        throw Error("UI source changed during retrieval");
      const bytes = Buffer.from(page.content, "base64");
      chunks.push(bytes);
      if (page.next_offset !== null && page.next_offset <= offset)
        throw Error("Invalid UI byte cursor");
      offset = page.next_offset;
    } while (offset !== null);
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== file.bytes || sha(bytes) !== file.sha256)
      throw Error("UI source failed its content check");
    await fs.writeFile(cache, bytes, { mode: 0o600 });
    return bytes;
  }
  async build(source, { fresh = false } = {}) {
    const compiler = await compilerIdentity();
    const inventory = source.files
      .map(({ path, sha256, bytes }) => ({ path, sha256, bytes }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const inventoryJson = JSON.stringify(inventory);
    const sourceHash = sha(inventoryJson);
    const key = sha(inventoryJson + compiler);
    if (!fresh && this.builds.has(key))
      return { ...(await this.builds.get(key)), revision: source.revision };
    const job = (async () => {
      const cache = path.join(this.cacheRoot, "bundle-" + key + ".json");
      let output;
      try {
        const parsed = fresh
          ? null
          : JSON.parse(await fs.readFile(cache, "utf8"));
        if (
          parsed?.compilerIdentity === compiler &&
          parsed.sourceHash === sourceHash &&
          JSON.stringify(parsed.inventory) === inventoryJson &&
          parsed.bundleHash === sha(parsed.script + "\n" + parsed.css)
        )
          output = parsed;
      } catch {}
      const packaged = await trustedSources(compiler);
      const files = new Array(inventory.length);
      let next = 0,
        failed = false,
        failure;
      await Promise.all(
        Array.from({ length: Math.min(4, inventory.length) }, async () => {
          while (!failed) {
            const index = next++;
            if (index >= inventory.length) return;
            const file = inventory[index];
            try {
              const bytes = await this.sourceFile(
                file,
                source.revision,
                packaged,
              );
              files[index] = {
                path: file.path,
                content: bytes.toString("base64"),
                encoding: "base64",
                sha256: file.sha256,
              };
            } catch (error) {
              if (!failed) failure = error;
              failed = true;
            }
          }
        }),
      );
      if (failed) throw failure;
      const uiContent = files.find((f) => f.path === "ui/src/ui.json");
      const nextProjection = uiContent
        ? JSON.parse(Buffer.from(uiContent.content, "base64").toString())
        : null;
      if (this.current) {
        const previous = new Map(
          this.current.inventory.map((f) => [f.path, f.sha256]),
        );
        const paths = inventory
          .filter((f) => previous.get(f.path) !== f.sha256)
          .map((f) => f.path);
        this.emit("activity", {
          targets: sourceTargets(
            paths,
            this.current.projection,
            nextProjection,
          ),
          phase: "building",
          sourceHash: sha(
            JSON.stringify(
              inventory.map((f) => ({
                path: f.path,
                sha256: f.sha256,
                bytes: f.bytes,
              })),
            ),
          ),
        });
      }
      if (!output) {
        output = await compileSource(files);
        await fs.writeFile(cache, JSON.stringify(output), { mode: 0o600 });
      }
      const uiFile = files.find((f) => f.path === "ui/src/ui.json");
      if (!uiFile) throw Error("Workspace UI definition is missing");
      const projection = JSON.parse(
        Buffer.from(uiFile.content, "base64").toString(),
      );
      return {
        ...output,
        revision: source.revision,
        projection,
        workspace: source.workspace,
      };
    })();
    this.builds.set(key, job);
    while (this.builds.size > 8)
      this.builds.delete(this.builds.keys().next().value);
    try {
      return await job;
    } catch (e) {
      throw e;
    }
  }
  async retry() {
    this.builds.clear();
    this.previewEnabled = true;
    this.checkedSource = "";
    await this.refresh();
  }
  async validate(source) {
    return this.build(source, { fresh: true });
  }
  refresh() {
    if (this.polling) return this.polling;
    this.polling = this.refreshNow().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }
  async refreshNow() {
    let state;
    try {
      state = await this.native.request(
        "ui.current",
        this.previewSession || this.session
          ? { session: this.previewSession || this.session }
          : {},
      );
    } catch (e) {
      // Transient native-host poll timeouts/restarts are not broken UI edits;
      // keep the currently working UI intact and retry on the next tick.
      const msg = String(e?.message || "");
      if (
        /timed out|stopped|closed|offline/i.test(msg) &&
        !this.current?.preview
      ) {
        return;
      }
      if (this.previewError !== msg) {
        this.previewError = msg;
        this.emit("preview-error", { message: msg });
      }
      return;
    }
    try {
      if (state.saved_revision !== this.lastTrunk) {
        const source = await this.native.request("ui.inspect", {
          revision: state.saved_revision,
        });
        const saved = await this.build(source);
        this.lastTrunk = state.saved_revision;
        const changed =
          !this.saved || saved.sourceHash !== this.saved.sourceHash;
        this.saved = { ...saved, preview: false };
        if (changed || !this.current?.preview) {
          this.current = this.saved;
          if (changed) this.emit("projection", this.publicState());
        }
      }
      if (
        this.previewEnabled &&
        state.task &&
        state.revision !== this.checkedSource
      ) {
        this.checkedSource = state.revision;
        const source = await this.native.request("ui.inspect", {
          revision: state.revision,
        });
        const preview = await this.build(source);
        if (preview.sourceHash !== this.current?.sourceHash) {
          this.current = { ...preview, preview: true, task: state.task };
          this.previewError = "";
          this.emit("projection", this.publicState());
        }
      } else if (!state.task && this.previewError) {
        this.previewError = "";
        this.emit("projection", this.publicState());
      }
    } catch (e) {
      if (this.previewError !== e.message) {
        this.previewError = e.message;
        this.emit("preview-error", { message: e.message });
      }
    }
  }
  publicState() {
    return {
      revision: this.current?.revision,
      sourceHash: this.current?.sourceHash,
      bundleHash: this.current?.bundleHash,
      preview: !!this.current?.preview,
      task: this.current?.task || null,
      error: this.previewError,
      savedRevision: this.saved?.revision,
    };
  }
  fallback() {
    this.previewEnabled = false;
    this.current = this.saved;
    this.previewError = "";
    this.emit("projection", this.publicState());
  }
  async history() {
    const value = await this.native.request("ui.history", {
      revision: this.lastTrunk,
    });
    return value.versions;
  }
}
