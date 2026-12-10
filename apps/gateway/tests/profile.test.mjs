import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalProfile, WorkspaceProfile } from "../src/local-profile.mjs";
import { spawnSync } from "node:child_process";
import { NativeClient } from "../src/gateway/native-client.mjs";
import { runtimeFixture } from "./runtime-fixture.mjs";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKp0AAAAASUVORK5CYII=";

test("profile photos persist independently of a host instance and can be removed", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omos-profile-"));
  try {
    const profile = new LocalProfile(directory);
    assert.equal(await profile.read(), null);
    const expected = await profile.update(png);
    assert.equal(await new LocalProfile(directory).read(), expected);
    assert.equal((await fs.stat(profile.file)).mode & 0o777, 0o600);
    await new LocalProfile(directory).update(null);
    assert.equal(await profile.read(), null);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("invalid uploads retain the previous photo and corrupted profile data can be repaired", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omos-profile-"));
  try {
    const profile = new LocalProfile(directory);
    const original = await profile.update(png);
    for (const invalid of [
      undefined,
      42,
      "",
      "%%%",
      png + "!",
      Buffer.from("<svg/>").toString("base64"),
      "a".repeat(800000),
    ]) {
      await assert.rejects(profile.update(invalid));
      assert.equal(await profile.read(), original);
    }
    for (const corrupt of [
      "{",
      "null",
      '{"version":"unknown"}',
      '{"version":"omos.ui-profile/v1","photo":"%%%"}',
    ]) {
      await fs.writeFile(profile.file, corrupt);
      assert.equal(await profile.read(), null);
    }
    await profile.update(png);
    assert.equal(await profile.read(), original);
    assert.deepEqual(await fs.readdir(directory), ["local-owner.json"]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("workspace profile imports once and removal cannot resurrect a legacy photo", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "omos-profile-import-"),
  );
  try {
    await new LocalProfile(directory).update(png);
    let record = { exists: false, content: null };
    const calls = [];
    const native = {
      async request(method, params) {
        calls.push(method);
        if (method === "initialize") return { workspace: "original-workspace" };
        if (method === "profile.update")
          record = { exists: true, content: params.content };
        return structuredClone(record);
      },
    };
    const profile = new WorkspaceProfile(native, directory);
    const imported = await profile.read();
    assert.match(imported, /^data:image\/png;base64,/);
    assert.equal(calls.filter((value) => value === "profile.update").length, 1);
    assert.equal(await profile.read(), imported);
    const other = new WorkspaceProfile(
      {
        async request(method) {
          if (method === "initialize")
            return { workspace: "different-workspace" };
          assert.equal(method, "profile.read");
          return { exists: false, content: null };
        },
      },
      directory,
    );
    assert.equal(await other.read(), null);

    await profile.update(null);
    assert.equal(await profile.read(), null);
    assert.equal(await new LocalProfile(directory).read(), imported);
    await assert.rejects(profile.update("bad"));
    assert.equal(record.content, null);
    // A copied canonical record restores without the old profile directory.
    const restored = new WorkspaceProfile(
      native,
      path.join(directory, "fresh"),
    );
    await restored.update(png);
    assert.equal(await restored.read(), imported);
    assert.equal(
      await new LocalProfile(path.join(directory, "fresh")).read(),
      null,
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test(
  "profile uploads use the authenticated host bridge and update the session identity",
  { skip: !process.env.FX_UI_NATIVE_BINARY, timeout: 180000 },
  async () => {
    const fixture = await runtimeFixture({
      binary: process.env.FX_UI_NATIVE_BINARY,
    });
    try {
      const bootstrap = await fetch(fixture.url);
      const html = await bootstrap.text();
      const cookie = bootstrap.headers.get("set-cookie").split(";")[0];
      const csrf = JSON.parse(
        html.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
      ).csrf;
      const headers = {
        cookie,
        origin: fixture.url,
        "x-omos-csrf": csrf,
        "x-omos-client": crypto.randomUUID(),
        "content-type": "application/json",
      };
      const bridge = (url, content) =>
        fetch(fixture.url + "/api/bridge", {
          method: "POST",
          headers,
          body: JSON.stringify({
            url,
            method: content === undefined ? "GET" : "POST",
            body: content === undefined ? null : JSON.stringify(content),
          }),
        });
      assert.equal(
        (
          await fetch(fixture.url + "/api/bridge", {
            method: "POST",
            body: JSON.stringify({
              url: "/api/profile/photo",
              method: "POST",
              body: JSON.stringify({ content: png }),
            }),
          })
        ).status,
        403,
      );
      const saved = await bridge("/api/profile/photo", { content: png });
      assert.equal(saved.status, 200);
      const { avatarUrl } = await saved.json();
      assert.equal(
        (await (await bridge("/api/session")).json()).avatarUrl,
        avatarUrl,
      );
      assert.equal(
        (await (await bridge("/api/native/settings?section=profile")).json())
          .avatarUrl,
        avatarUrl,
      );
      const canonical = await fixture.app.native.request("profile.read");
      assert.equal(canonical.content, png);
      assert.equal(canonical.exists, true);
      assert.equal(
        await new LocalProfile(
          path.join(fixture.home, ".fx/ui-profile"),
        ).read(),
        null,
      );
      const portable = path.join(fixture.home, "profile-export.fossil");
      const exported = spawnSync(
        fixture.binary,
        ["fossil", "export", portable],
        { cwd: fixture.project, env: fixture.env, encoding: "utf8" },
      );
      assert.equal(exported.status, 0, exported.stderr);
      const restoredHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "omos-profile-restored-"),
      );
      const restoredEnv = { ...fixture.env, HOME: restoredHome };
      let restored;
      try {
        const bound = spawnSync(fixture.binary, ["fossil", "use", portable], {
          cwd: fixture.project,
          env: restoredEnv,
          encoding: "utf8",
        });
        assert.equal(bound.status, 0, bound.stderr);
        restored = new NativeClient({
          binary: fixture.binary,
          project: fixture.project,
          env: restoredEnv,
        });
        await restored.request("initialize");
        assert.equal((await restored.request("profile.read")).content, png);
        assert.equal(
          await new LocalProfile(
            path.join(restoredHome, ".fx/ui-profile"),
          ).read(),
          null,
        );
      } finally {
        restored?.close();
        await fs.rm(restoredHome, { recursive: true, force: true });
      }
      assert.equal(
        (await bridge("/api/profile/photo", { content: "bad" })).status,
        400,
      );
      assert.equal(
        (await (await bridge("/api/session")).json()).avatarUrl,
        avatarUrl,
      );
      assert.equal(
        (await bridge("/api/profile/photo", { content: null })).status,
        200,
      );
      assert.equal(
        (await (await bridge("/api/session")).json()).avatarUrl,
        null,
      );
    } finally {
      await fixture.close();
      await fs.rm(fixture.home, { recursive: true, force: true });
    }
  },
);

test(
  "a fresh UI instance automatically creates an empty portable Fossil workspace",
  { skip: !process.env.FX_UI_NATIVE_BINARY, timeout: 180000 },
  async () => {
    const fixture = await runtimeFixture({
      binary: process.env.FX_UI_NATIVE_BINARY,
      initialize: false,
    });
    try {
      const bindingPath = path.join(fixture.home, ".fx/omos-workspace.json");
      const binding = JSON.parse(await fs.readFile(bindingPath, "utf8"));
      assert.equal(
        binding.repository,
        path.join(fixture.home, ".fx/instances/personal.fossil"),
      );
      assert.match(binding.workspace_id, /^[a-f0-9]{64}$/);
      const before = await fs.readFile(bindingPath, "utf8");
      await fixture.app.native.request("initialize");
      assert.equal(await fs.readFile(bindingPath, "utf8"), before);
      const response = await fetch(fixture.url);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /__OMOS_HOST__/);
      const tasks = spawnSync(fixture.binary, ["fossil", "tasks", "--json"], {
        cwd: fixture.project,
        env: fixture.env,
        encoding: "utf8",
      });
      assert.equal(tasks.status, 0, tasks.stderr);
      assert.deepEqual(JSON.parse(tasks.stdout).tasks, []);
      const archive = path.join(fixture.home, "empty-instance.fossil");
      const exported = spawnSync(
        fixture.binary,
        ["fossil", "export", archive, "--json"],
        { cwd: fixture.project, env: fixture.env, encoding: "utf8" },
      );
      assert.equal(exported.status, 0, exported.stderr);
      assert.ok((await fs.stat(archive)).size > 0);
      assert.deepEqual(fixture.calls, []);
    } finally {
      await fixture.close();
      await fs.rm(fixture.home, { recursive: true, force: true });
    }
  },
);
