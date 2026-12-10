import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Artifacts } from "../src/artifacts.mjs";
import { compilerIdentity, sha, templateFiles } from "../src/compiler.mjs";

async function reached(promise) {
  let timer;
  try {
    await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error("Concurrent UI reads did not start")),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fixture(t) {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omos-ui-reads-"));
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }));
  const contents = new Map(
    Object.entries({
      "ui/manifest.json": JSON.stringify({
        version: "omos.ui-source/v1",
        bridge: "omos.ui-bridge/v1",
        renderer: "omos.react/v1",
        toolchain: await compilerIdentity(),
        entry: "src/main.tsx",
        stylesheet: "src/style.css",
      }),
      "ui/src/main.tsx": 'document.body.textContent = "workspace";',
      "ui/src/style.css": "body{color:#244e40}",
      "ui/src/ui.json": '{"records":[]}',
      ...Object.fromEntries(
        Array.from({ length: 8 }, (_, i) => [
          `ui/documents/${i}.txt`,
          "verified source\n".repeat(1800) + i,
        ]),
      ),
    }).map(([name, text]) => [name, Buffer.from(text)]),
  );
  const source = {
    workspace: "fixture-workspace",
    revision: "a".repeat(40),
    files: [...contents].map(([name, bytes]) => ({
      path: name,
      bytes: bytes.length,
      sha256: sha(bytes),
    })),
  };
  const page = (input) => {
    assert.equal(input.revision, source.revision);
    const bytes = contents.get(input.path);
    assert.ok(bytes);
    const end = Math.min(input.offset + 16384, bytes.length);
    return {
      offset: input.offset,
      bytes: bytes.length,
      sha256: sha(bytes),
      content: bytes.subarray(input.offset, end).toString("base64"),
      next_offset: end < bytes.length ? end : null,
    };
  };
  return { cacheRoot, source, page, contents };
}

test("an authorized Fossil inventory reuses matching package bytes without remote source reads", async (t) => {
  const { cacheRoot } = await fixture(t);
  const files = await templateFiles();
  const source = {
    workspace: "fixture-company",
    revision: "b".repeat(64),
    files: files.map((file) => ({
      path: file.path,
      sha256: file.sha256,
      bytes: Buffer.from(file.content, "base64").length,
      artifact: "c".repeat(64),
    })),
  };
  let reads = 0;
  const artifacts = new Artifacts({
    cacheRoot,
    native: {
      async request() {
        reads++;
        throw Error("Matching package source must not be downloaded again");
      },
    },
  });
  const built = await artifacts.build(source);
  const inventory = source.files
    .map(({ path, sha256, bytes }) => ({ path, sha256, bytes }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  assert.equal(reads, 0);
  assert.deepEqual(built.inventory, inventory);
  assert.equal(built.sourceHash, sha(JSON.stringify(inventory)));
  assert.equal(built.revision, source.revision);
  assert.equal(built.bundleHash, sha(built.script + "\n" + built.css));
});

test("a workspace edit fetches its pinned bytes and rejects a mismatched package size", async (t) => {
  const { cacheRoot } = await fixture(t);
  const template = (await templateFiles()).find(
    (file) => file.path === "ui/manifest.json",
  );
  const original = Buffer.from(template.content, "base64");
  const modified = Buffer.concat([original, Buffer.from("\n")]);
  let remote = modified,
    reads = 0;
  const revision = "d".repeat(64);
  const artifacts = new Artifacts({
    cacheRoot,
    native: {
      async request(method, input) {
        reads++;
        assert.equal(method, "ui.read");
        assert.equal(input.revision, revision);
        assert.equal(input.path, template.path);
        assert.equal(input.offset, 0);
        return {
          offset: 0,
          bytes: remote.length,
          sha256: sha(remote),
          content: remote.toString("base64"),
          next_offset: null,
        };
      },
    },
  });
  assert.deepEqual(
    await artifacts.sourceFile(
      { path: template.path, sha256: sha(modified), bytes: modified.length },
      revision,
    ),
    modified,
  );
  assert.equal(reads, 1);
  remote = original;
  await assert.rejects(
    artifacts.sourceFile(
      {
        path: template.path,
        sha256: sha(original),
        bytes: original.length + 1,
      },
      revision,
    ),
    /UI source changed during retrieval/,
  );
  assert.equal(reads, 2);
});

test("a self-consistent cached bundle from another source cannot replace the pinned UI", async (t) => {
  const { cacheRoot, source, page, contents } = await fixture(t);
  source.files = source.files.map(({ path, sha256, bytes }) => ({
    path,
    sha256,
    bytes,
  }));
  const artifacts = new Artifacts({
    cacheRoot,
    native: {
      async request(_method, input) {
        return page(input);
      },
    },
  });
  const previous = await artifacts.build(source);
  const updated = Buffer.from(
    'document.body.textContent = "replacement interface";',
  );
  contents.set("ui/src/main.tsx", updated);
  Object.assign(
    source.files.find((file) => file.path === "ui/src/main.tsx"),
    { bytes: updated.length, sha256: sha(updated) },
  );
  const inventory = [...source.files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const compiler = await compilerIdentity();
  const cache = path.join(
    cacheRoot,
    "bundle-" + sha(JSON.stringify(inventory) + compiler) + ".json",
  );
  await fs.writeFile(cache, JSON.stringify(previous));
  const built = await artifacts.build(source);
  assert.match(built.script, /replacement interface/);
  assert.notEqual(built.sourceHash, previous.sourceHash);
  assert.equal(built.sourceHash, sha(JSON.stringify(inventory)));
  assert.deepEqual(built.inventory, inventory);
});

test("cold UI retrieval overlaps bounded reads and verifies every pinned source page", async (t) => {
  const { cacheRoot, source, page } = await fixture(t);
  const overlap = Promise.withResolvers(),
    release = Promise.withResolvers();
  let active = 0,
    maximum = 0,
    pages = 0;
  const artifacts = new Artifacts({
    cacheRoot,
    native: {
      async request(method, input) {
        assert.equal(method, "ui.read");
        active++;
        maximum = Math.max(maximum, active);
        if (active > 1) overlap.resolve();
        try {
          await release.promise;
          await setImmediate();
          pages++;
          return page(input);
        } finally {
          active--;
        }
      },
    },
  });
  const building = artifacts.build(source);
  try {
    await reached(overlap.promise);
    assert.ok(
      active > 1,
      "independent files must not wait for a serial reader",
    );
    assert.ok(active <= 4, "source retrieval must retain its request bound");
  } finally {
    release.resolve();
    await building;
  }
  const built = await building;
  assert.equal(active, 0);
  assert.ok(maximum <= 4);
  assert.ok(pages > source.files.length, "larger files require bounded pages");
  assert.equal(built.revision, source.revision);
  assert.deepEqual(
    built.inventory,
    [...source.files].sort((a, b) => a.path.localeCompare(b.path)),
  );
  assert.equal(built.bundleHash, sha(built.script + "\n" + built.css));
});

test("a failed UI source stops queued retrieval and joins reads before rejecting the build", async (t) => {
  const { cacheRoot, source, page } = await fixture(t);
  const batch = Promise.withResolvers(),
    release = Promise.withResolvers(),
    blocked = Promise.withResolvers();
  let started = 0,
    active = 0,
    settled = false;
  const requestedFiles = new Set();
  const artifacts = new Artifacts({
    cacheRoot,
    native: {
      async request(_method, input) {
        const index = started++;
        requestedFiles.add(input.path);
        active++;
        if (active === 4) batch.resolve();
        try {
          await release.promise;
          if (index === 0) return { ...page(input), sha256: "0".repeat(64) };
          await blocked.promise;
          return page(input);
        } finally {
          active--;
        }
      },
    },
  });
  const building = artifacts.build(source);
  const rejected = assert.rejects(
    building,
    /UI source changed during retrieval/,
  );
  void building.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  try {
    await reached(batch.promise);
    assert.ok(active > 1);
    release.resolve();
    await setImmediate();
    await setImmediate();
    assert.equal(settled, false, "a failed build must join outstanding reads");
    assert.equal(requestedFiles.size, 4, "failure must not start queued files");
  } finally {
    release.resolve();
    blocked.resolve();
    await rejected;
  }
  assert.equal(active, 0);
  assert.equal(requestedFiles.size, 4);
  assert.equal(artifacts.current, null);
  assert.equal(
    (await fs.readdir(cacheRoot)).some((name) => name.startsWith("bundle-")),
    false,
  );
});

test("worker previews do not retarget the main conversation", async () => {
  const calls = [];
  const native = {
    request: async (method, params) => {
      calls.push({ method, params });
      return { saved_revision: "accepted", task: null };
    },
  };
  const artifacts = new Artifacts({ native, cacheRoot: "unused" });
  artifacts.session = "main-conversation";
  artifacts.previewSession = "independent-worker";
  artifacts.lastTrunk = "accepted";
  await artifacts.refresh();
  assert.deepEqual(calls, [
    { method: "ui.current", params: { session: "independent-worker" } },
  ]);
  assert.equal(artifacts.session, "main-conversation");
});
