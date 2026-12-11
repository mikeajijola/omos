import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  computeUiInventoryHash,
  maybeAutoUpgradeUiTemplate,
} from "../src/application.mjs";
import { sha } from "../src/compiler.mjs";
import { buildNativeEnv } from "../src/gateway/native-client.mjs";

const execFileAsync = promisify(execFile);

function makeTemplateFiles(entries) {
  return Object.entries(entries)
    .map(([filePath, text]) => {
      const buf = Buffer.from(text, "utf8");
      return {
        path: filePath,
        content: buf.toString("base64"),
        encoding: "base64",
        sha256: sha(buf),
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function seedPersonalFossil(repoPath, filesMap, commitMessage) {
  await fs.mkdir(path.dirname(repoPath), { recursive: true });
  const checkoutDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "omos-ui-upgrade-seed-"),
  );
  const env = { ...process.env, USER: "omos", HOME: checkoutDir };
  try {
    await execFileAsync("fossil", ["init", "--admin-user", "omos", repoPath], {
      env,
    });
    await execFileAsync("fossil", ["open", repoPath, "--force"], {
      cwd: checkoutDir,
      env,
    });
    for (const [relPath, content] of Object.entries(filesMap)) {
      const target = path.join(checkoutDir, relPath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, "utf8");
      await execFileAsync("fossil", ["add", relPath], {
        cwd: checkoutDir,
        env,
      });
    }
    await execFileAsync(
      "fossil",
      ["commit", "-m", commitMessage, "--user", "omos", "--no-warnings"],
      { cwd: checkoutDir, env },
    );
  } finally {
    await fs.rm(checkoutDir, { recursive: true, force: true });
  }
}

async function commitToFossil(repoPath, filesMap, commitMessage) {
  const checkoutDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "omos-ui-upgrade-edit-"),
  );
  const env = { ...process.env, USER: "omos", HOME: checkoutDir };
  try {
    await execFileAsync("fossil", ["open", repoPath, "trunk", "--force"], {
      cwd: checkoutDir,
      env,
    });
    for (const [relPath, content] of Object.entries(filesMap)) {
      const target = path.join(checkoutDir, relPath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, "utf8");
      await execFileAsync("fossil", ["add", relPath], {
        cwd: checkoutDir,
        env,
      }).catch(() => {});
    }
    await execFileAsync(
      "fossil",
      ["commit", "-m", commitMessage, "--user", "omos", "--no-warnings"],
      { cwd: checkoutDir, env },
    );
  } finally {
    await fs.rm(checkoutDir, { recursive: true, force: true });
  }
}

async function readFossilTrunkUi(repoPath) {
  const env = { ...process.env, USER: "omos", HOME: os.tmpdir() };
  const { stdout: tlOut } = await execFileAsync(
    "fossil",
    [
      "timeline",
      "ancestors",
      "trunk",
      "--type",
      "ci",
      "--limit",
      "1",
      "--format",
      "%H",
      "-R",
      repoPath,
    ],
    { env },
  );
  const revision =
    tlOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^[0-9a-f]{40,64}$/i.test(l))
      ?.toLowerCase() || "";
  const { stdout: lsOut } = await execFileAsync(
    "fossil",
    ["ls", "-r", "trunk", "-R", repoPath],
    { env },
  );
  const uiPaths = lsOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("ui/"))
    .sort();
  const files = [];
  for (const relPath of uiPaths) {
    const { stdout } = await execFileAsync(
      "fossil",
      ["cat", relPath, "-r", "trunk", "-R", repoPath],
      { env, encoding: "buffer" },
    );
    files.push({
      path: relPath,
      sha256: sha(stdout),
      bytes: stdout.length,
      text: stdout.toString("utf8"),
    });
  }
  return { revision, files };
}

function createFossilBackedNative(repoPath) {
  return {
    async request(method, params) {
      if (method === "snapshot" && params?.action === "fossil.status") {
        const { revision } = await readFossilTrunkUi(repoPath);
        return {
          repository: repoPath,
          trunk_revision: revision,
          tasks: [],
          files: [],
        };
      }
      if (method === "ui.inspect") {
        const { revision, files } = await readFossilTrunkUi(repoPath);
        if (files.length === 0) {
          throw Object.assign(Error("UI not installed"), {
            code: "UiNotInstalled",
          });
        }
        return {
          workspace: "test-workspace",
          revision,
          files: files.map(({ path: p, sha256, bytes }) => ({
            path: p,
            sha256,
            bytes,
          })),
        };
      }
      return {};
    },
  };
}

test("1. Auto-upgrades ui/ on trunk when template hash advances and updates ui-template-version.json", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-auto-up-1-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const repoPath = path.join(tmp, ".fx", "instances", "personal.fossil");
  const stateDir = path.join(tmp, "state");

  const v1Map = {
    "ui/manifest.json": JSON.stringify({
      version: "omos.ui-source/v1",
      toolchain: "a".repeat(64),
    }),
    "ui/src/main.tsx": 'export const version = "v1";\n',
    "ui/src/obsolete.css": ".old { color: red; }\n",
  };
  await seedPersonalFossil(
    repoPath,
    v1Map,
    "Install verified workspace UI source",
  );

  const v1Files = makeTemplateFiles(v1Map);
  const v1Hash = computeUiInventoryHash(v1Files);
  const before = await readFossilTrunkUi(repoPath);

  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(
    path.join(stateDir, "ui-template-version.json"),
    JSON.stringify({
      templateHash: v1Hash,
      fossilRevision: before.revision,
      upgradedAt: "2026-12-10T00:00:00.000Z",
    }),
  );

  const v2Map = {
    "ui/manifest.json": JSON.stringify({
      version: "omos.ui-source/v1",
      toolchain: "b".repeat(64),
    }),
    "ui/src/main.tsx": 'export const version = "v2";\n',
    "ui/src/new-drawer.css": ".contracts-drawer-backdrop { z-index: 2147483500; }\n",
  };
  const v2Files = makeTemplateFiles(v2Map);
  const v2Hash = computeUiInventoryHash(v2Files);

  const native = createFossilBackedNative(repoPath);
  const logs = [];
  const res = await maybeAutoUpgradeUiTemplate({
    native,
    stateDir,
    env: { ...process.env, HOME: tmp, OMOS_UI_AUTO_UPGRADE: "1" },
    loadTemplateFiles: async () => v2Files,
    validateTemplate: async () => ({ ok: true }),
    logger: { log: (msg) => logs.push(msg) },
  });

  assert.equal(res.status, "upgraded");
  assert.equal(res.templateHash, v2Hash);
  assert.notEqual(res.fossilRevision, before.revision);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /"action":"upgraded"/);

  // Verify Fossil trunk now holds exact v2 files (and removed obsolete.css)
  const after = await readFossilTrunkUi(repoPath);
  assert.equal(after.revision, res.fossilRevision);
  assert.deepEqual(
    after.files.map((f) => f.path),
    ["ui/manifest.json", "ui/src/main.tsx", "ui/src/new-drawer.css"],
  );
  assert.match(
    after.files.find((f) => f.path === "ui/src/main.tsx").text,
    /version = "v2"/,
  );

  // Verify ui-template-version.json was updated
  const recorded = JSON.parse(
    await fs.readFile(path.join(stateDir, "ui-template-version.json"), "utf8"),
  );
  assert.equal(recorded.templateHash, v2Hash);
  assert.equal(recorded.fossilRevision, after.revision);
  assert.ok(recorded.upgradedAt);

  // Subsequent boot with same v2 template is an instant no-op
  const second = await maybeAutoUpgradeUiTemplate({
    native,
    stateDir,
    env: { ...process.env, HOME: tmp, OMOS_UI_AUTO_UPGRADE: "1" },
    loadTemplateFiles: async () => v2Files,
    validateTemplate: async () => {
      throw Error("validateTemplate must not run when already up-to-date");
    },
    logger: { log: () => {} },
  });
  assert.equal(second.status, "up-to-date");
  assert.equal(second.fossilRevision, after.revision);
});

test("2. Preserves user-customized UI files when trunk differs from recorded template hash", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-auto-up-2-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const repoPath = path.join(tmp, ".fx", "instances", "personal.fossil");
  const stateDir = path.join(tmp, "state");

  const v1Map = {
    "ui/manifest.json": JSON.stringify({
      version: "omos.ui-source/v1",
      toolchain: "a".repeat(64),
    }),
    "ui/src/main.tsx": 'export const version = "v1";\n',
  };
  await seedPersonalFossil(
    repoPath,
    v1Map,
    "Install verified workspace UI source",
  );
  const v1Files = makeTemplateFiles(v1Map);
  const v1Hash = computeUiInventoryHash(v1Files);
  const initial = await readFossilTrunkUi(repoPath);

  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(
    path.join(stateDir, "ui-template-version.json"),
    JSON.stringify({
      templateHash: v1Hash,
      fossilRevision: initial.revision,
      upgradedAt: "2026-12-10T00:00:00.000Z",
    }),
  );

  // User/agent customizes ui/src/main.tsx on trunk
  await commitToFossil(
    repoPath,
    {
      "ui/src/main.tsx": 'export const version = "custom-user-dashboard";\n',
    },
    "Accept verified task custom-ui-123 operation publish",
  );
  const customized = await readFossilTrunkUi(repoPath);

  const v2Files = makeTemplateFiles({
    "ui/manifest.json": JSON.stringify({
      version: "omos.ui-source/v1",
      toolchain: "b".repeat(64),
    }),
    "ui/src/main.tsx": 'export const version = "v2-stock";\n',
  });

  const native = createFossilBackedNative(repoPath);
  const res = await maybeAutoUpgradeUiTemplate({
    native,
    stateDir,
    env: { ...process.env, HOME: tmp, OMOS_UI_AUTO_UPGRADE: "1" },
    loadTemplateFiles: async () => v2Files,
    validateTemplate: async () => {
      throw Error("must not compile or overwrite customized UI");
    },
    logger: { log: () => {} },
  });

  assert.equal(res.status, "skipped-customized");

  // Confirm user's custom UI is 100% preserved
  const after = await readFossilTrunkUi(repoPath);
  assert.equal(after.revision, customized.revision);
  assert.match(
    after.files.find((f) => f.path === "ui/src/main.tsx").text,
    /custom-user-dashboard/,
  );
});

test("3. First rollout without ui-template-version.json upgrades clean host-seeded repos and preserves customized repos", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-auto-up-3-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const v2Files = makeTemplateFiles({
    "ui/manifest.json": JSON.stringify({
      version: "omos.ui-source/v1",
      toolchain: "c".repeat(64),
    }),
    "ui/src/main.tsx": 'export const version = "v2-fresh";\n',
  });

  // Case A: Repo with only host install + operator template upgrade commits (no tracker file yet)
  const cleanRepo = path.join(tmp, "clean", "personal.fossil");
  const cleanState = path.join(tmp, "clean-state");
  await seedPersonalFossil(
    cleanRepo,
    {
      "ui/manifest.json": JSON.stringify({
        version: "omos.ui-source/v1",
        toolchain: "a".repeat(64),
      }),
      "ui/src/main.tsx": 'export const version = "v1";\n',
    },
    "Install verified workspace UI source",
  );
  await commitToFossil(
    cleanRepo,
    { "ui/src/main.tsx": 'export const version = "v1.5";\n' },
    "Upgrade UI template to commit abcdef12",
  );

  const cleanRes = await maybeAutoUpgradeUiTemplate({
    native: createFossilBackedNative(cleanRepo),
    stateDir: cleanState,
    env: { ...process.env, HOME: tmp, OMOS_UI_AUTO_UPGRADE: "1" },
    loadTemplateFiles: async () => v2Files,
    validateTemplate: async () => ({ ok: true }),
    logger: { log: () => {} },
  });
  assert.equal(cleanRes.status, "upgraded");
  const cleanAfter = await readFossilTrunkUi(cleanRepo);
  assert.match(
    cleanAfter.files.find((f) => f.path === "ui/src/main.tsx").text,
    /v2-fresh/,
  );

  // Case B: Repo with a user/agent UI customization commit (no tracker file yet)
  const customRepo = path.join(tmp, "custom", "personal.fossil");
  const customState = path.join(tmp, "custom-state");
  await seedPersonalFossil(
    customRepo,
    {
      "ui/manifest.json": JSON.stringify({
        version: "omos.ui-source/v1",
        toolchain: "a".repeat(64),
      }),
      "ui/src/main.tsx": 'export const version = "v1";\n',
    },
    "Install verified workspace UI source",
  );
  await commitToFossil(
    customRepo,
    { "ui/src/main.tsx": 'export const version = "handcrafted-ui";\n' },
    "Accept verified task custom-layout operation publish",
  );

  const customRes = await maybeAutoUpgradeUiTemplate({
    native: createFossilBackedNative(customRepo),
    stateDir: customState,
    env: { ...process.env, HOME: tmp, OMOS_UI_AUTO_UPGRADE: "1" },
    loadTemplateFiles: async () => v2Files,
    validateTemplate: async () => ({ ok: true }),
    logger: { log: () => {} },
  });
  assert.equal(customRes.status, "skipped-customized");
  const customAfter = await readFossilTrunkUi(customRepo);
  assert.match(
    customAfter.files.find((f) => f.path === "ui/src/main.tsx").text,
    /handcrafted-ui/,
  );
});

test("4. OMOS_UI_AUTO_UPGRADE=0 disables automatic template upgrades cleanly", async () => {
  const res = await maybeAutoUpgradeUiTemplate({
    native: {
      async request() {
        throw Error("native.request must not be called when disabled");
      },
    },
    stateDir: "/nonexistent",
    env: { OMOS_UI_AUTO_UPGRADE: "0" },
  });
  assert.equal(res.status, "disabled");
});

test("5. buildNativeEnv cleanly trims OMOS_MODEL, OMOS_REVIEW_MODEL, OMOS_CONTRACT_REVIEW_MODEL and omits empty strings", () => {
  const emptyEnv = buildNativeEnv({
    OMOS_MODEL: "",
    OMOS_REVIEW_MODEL: "   ",
    OMOS_CONTRACT_REVIEW_MODEL: "",
    OMOS_TRUNK_CONTRACT_REVIEW: "1",
  });
  assert.equal(Object.prototype.hasOwnProperty.call(emptyEnv, "OMOS_MODEL"), false);
  assert.equal(
    Object.prototype.hasOwnProperty.call(emptyEnv, "OMOS_REVIEW_MODEL"),
    false,
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(emptyEnv, "OMOS_CONTRACT_REVIEW_MODEL"),
    false,
  );
  assert.equal(emptyEnv.OMOS_CONTRACT_REVIEW, "1");
  assert.equal(emptyEnv.FX_CONTRACT_REVIEW, "1");

  const pinnedEnv = buildNativeEnv({
    OMOS_MODEL: "  gemini-2.5-pro  ",
    OMOS_REVIEW_MODEL: " gemini-2.5-pro ",
    OMOS_CONTRACT_REVIEW_MODEL: "\tgemini-2.5-pro\n",
    OMOS_TRUNK_CONTRACT_REVIEW: "0",
  });
  assert.equal(pinnedEnv.OMOS_MODEL, "gemini-2.5-pro");
  assert.equal(pinnedEnv.OMOS_REVIEW_MODEL, "gemini-2.5-pro");
  assert.equal(pinnedEnv.OMOS_CONTRACT_REVIEW_MODEL, "gemini-2.5-pro");
  assert.equal(pinnedEnv.OMOS_CONTRACT_REVIEW, "0");
  assert.equal(pinnedEnv.FX_CONTRACT_REVIEW, "0");
});
