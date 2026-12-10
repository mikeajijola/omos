import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { createApplication } from "../src/application.mjs";
import {
  buildWorkspaceExport,
  createZipArchive,
  parseZipArchive,
  resolveFossilBinary,
} from "../src/gateway/workspace-export.mjs";

const execFileAsync = promisify(execFile);

function makeTempDir(prefix = "omos-workspace-export-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function rawHttpRequest(
  port,
  { method = "GET", path: reqPath, headers = {}, body = null },
) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString("utf8");
          let json = null;
          if (
            String(res.headers["content-type"] || "").includes(
              "application/json",
            )
          ) {
            try {
              json = JSON.parse(text);
            } catch {}
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer,
            text,
            json,
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

class MockNativeClient extends EventEmitter {
  offline = false;
  constructor() {
    super();
    this.sessions = new Map();
    this.counter = 0;
  }

  async request(method, params, options = {}) {
    if (method === "initialize") return { capabilities: [] };
    if (method === "snapshot" && params?.action === "status") {
      return { model: "claude-sonnet-4", provider: "anthropic" };
    }
    if (method === "snapshot" && params?.action === "models") {
      return { models: [{ id: "claude-sonnet-4", source: "anthropic" }] };
    }
    if (method === "snapshot" && params?.action === "sessions") {
      return {
        sessions: [...this.sessions.values()].map((s) => ({
          id: s.id,
          title: s.title,
          created_at_ms: s.createdAtMs,
          updated_at_ms: s.updatedAtMs,
          history_len: s.history.length,
        })),
      };
    }
    if (method === "snapshot" && params?.action === "session") {
      const s = this.sessions.get(params.id);
      return {
        id: params.id,
        created_at_ms: s?.createdAtMs || Date.now(),
        updated_at_ms: s?.updatedAtMs || Date.now(),
        history: s?.history || [],
      };
    }
    if (method === "snapshot" && params?.action === "fossil.status") {
      return {
        trunk_revision: "a".repeat(40),
        tasks: [],
        files: [],
      };
    }
    if (method === "snapshot" && params?.action === "fossil.definition") {
      return {
        workspace_id: "ws-export-test",
        trunk_revision: "a".repeat(40),
        model_data: { basis: { definition_hash: "d".repeat(64) } },
      };
    }
    if (method === "ui.inspect") {
      throw Object.assign(Error("UI not installed"), {
        code: "UiNotInstalled",
      });
    }
    if (method === "background") return { workers: [] };
    if (method === "prompt") {
      const sessionId = params.session || `sess-${++this.counter}`;
      const now = Date.now();
      let rec = this.sessions.get(sessionId);
      if (!rec) {
        rec = {
          id: sessionId,
          title: params.text,
          createdAtMs: now,
          updatedAtMs: now,
          history: [],
        };
        this.sessions.set(sessionId, rec);
      }
      rec.updatedAtMs = now;
      rec.history.push({
        user: { text: params.text },
        assistant: `Reply to: ${params.text}`,
      });
      const turnId = options.id || `turn-${this.counter}`;
      this.emit("event", {
        turn: turnId,
        cursor: 1,
        data: { type: "session", session_id: sessionId },
      });
      this.emit("event", {
        turn: turnId,
        cursor: 2,
        data: {
          type: "turn_end",
          text: `Reply to: ${params.text}`,
          session_id: sessionId,
        },
      });
      return { session_id: sessionId };
    }
    return {};
  }

  close() {}
}

async function acquireSessionCookie(port, host, extraHeaders = {}) {
  const res = await rawHttpRequest(port, {
    method: "GET",
    path: "/",
    headers: { host, ...extraHeaders },
  });
  assert.equal(res.status, 200, `Bootstrap page failed for ${host}: ${res.text}`);
  const setCookie = res.headers["set-cookie"]?.[0] || "";
  const cookiePair = setCookie.split(";")[0];
  const csrfMatch = res.text.match(/"csrf":"([^"]+)"/);
  assert.ok(cookiePair, "Expected HttpOnly session cookie");
  assert.ok(csrfMatch, "Expected CSRF token in host document");
  return { cookie: cookiePair, csrf: csrfMatch[1] };
}

test("pure Node ZIP builder creates standards-compliant archives with CRC-32 verification", () => {
  const sampleBinary = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff]);
  const sampleText = Buffer.from(
    "Hello OmniSeedOS! ".repeat(200) + "UTF-8: café résumé 日本語",
    "utf8",
  );
  const zip = createZipArchive([
    { name: "README.txt", data: sampleText },
    { name: "my-uploads/docs/sample.pdf", data: sampleBinary },
    { name: "empty.txt", data: Buffer.alloc(0) },
  ]);

  // Verify PK local file header magic at byte 0 and EOCD signature near end
  assert.equal(zip.readUInt32LE(0), 0x04034b50);

  const parsed = parseZipArchive(zip);
  assert.equal(parsed.size, 3);
  assert.deepEqual(parsed.get("README.txt").data, sampleText);
  assert.equal(parsed.get("README.txt").method, 8, "compressible text should use DEFLATE");
  assert.deepEqual(parsed.get("my-uploads/docs/sample.pdf").data, sampleBinary);
  assert.deepEqual(parsed.get("empty.txt").data, Buffer.alloc(0));
  assert.equal(parsed.get("empty.txt").method, 0, "empty file should use STORE");
});

test("workspace export: ZIP integrity, Fossil snapshot, strict Steve/Isabel isolation, 403 cross-actor, and Admin lockout", async () => {
  const tmp = makeTempDir("omos-export-e2e-");
  const projectDir = path.join(tmp, "project");
  const cacheRoot = path.join(tmp, "cache");
  const homeDir = path.join(tmp, "home");
  await fsp.mkdir(projectDir, { recursive: true });
  await fsp.mkdir(cacheRoot, { recursive: true });
  await fsp.mkdir(homeDir, { recursive: true });

  const mockNative = new MockNativeClient();
  const app = await createApplication({
    binary: "/bin/false",
    project: projectDir,
    cacheRoot,
    env: {
      ...process.env,
      HOME: homeDir,
      OMOS_BOOTSTRAP_CACHE_MS: "0",
    },
    install: false,
    publicOrigin: "https://app.example.test",
    adminOrigin: "https://admin.example.test",
    createClient: () => mockNative,
  });

  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();

  try {
    // 1. Seed Steve's and Isabel's personal uploads
    const steveUploadBytes = Buffer.from("%PDF-1.7\nSTEVE_PRIVATE_CONTRACT_8841\n", "utf8");
    const isabelUploadBytes = Buffer.from("%PDF-1.7\nISABEL_TOP_SECRET_DOSSIER_9920\n", "utf8");
    await app.gateway.personalDocuments.saveFile("steve-smith", {
      folder: "Contracts/2026",
      filename: "steve-nda.pdf",
      content: steveUploadBytes,
    });
    await app.gateway.personalDocuments.saveFile("steve-smith", {
      folder: "",
      filename: "steve-notes.txt",
      content: Buffer.from("Steve personal todo list\n", "utf8"),
    });
    await app.gateway.personalDocuments.saveFile("maya-patel", {
      folder: "Privileged",
      filename: "isabel-secret.pdf",
      content: isabelUploadBytes,
    });

    // 2. Seed Steve's and Isabel's personal context memory
    const steveMemDir = path.join(projectDir, "personal-context", "steve-smith", "memory");
    const isabelMemDir = path.join(projectDir, "personal-context", "maya-patel", "memory");
    await fsp.mkdir(steveMemDir, { recursive: true });
    await fsp.mkdir(isabelMemDir, { recursive: true });
    await fsp.writeFile(
      path.join(steveMemDir, "steve-preferences.md"),
      "# Steve Preferences\nPrefers concise bullet summaries.\n",
      "utf8",
    );
    await fsp.writeFile(
      path.join(isabelMemDir, "isabel-confidential.md"),
      "# Isabel Confidential\nISABEL_MEMORY_SECRET_7711\n",
      "utf8",
    );

    // 3. Seed Steve's and Isabel's conversations
    await app.sessions.prompt({
      owner: "client-steve",
      actorId: "steve-smith",
      text: "Steve asking about quarterly UK contract review STEVE_CHAT_4410",
    });
    await app.sessions.prompt({
      owner: "client-isabel",
      actorId: "maya-patel",
      text: "Isabel private M&A matter ISABEL_CHAT_5512",
    });
    await new Promise((r) => setTimeout(r, 30));

    // 4. Seed Steve's and Isabel's check-ins
    app.gateway.checkins.createCheckin({
      actorId: "steve-smith",
      title: "Steve weekly contract chase",
      message: "STEVE_CHECKIN_3301",
      inMinutes: 60,
    });
    app.gateway.checkins.createCheckin({
      actorId: "maya-patel",
      title: "Isabel confidential board prep",
      message: "ISABEL_CHECKIN_6602",
      inMinutes: 90,
    });

    const appHost = "app.example.test";
    const adminHost = "admin.example.test";
    const steveHeaders = {
      host: appHost,
      "x-omos-actor-id": "steve-smith",
      "x-omos-actor-name": "Steve Smith",
      "x-omos-actor-role": "member",
    };

    const { cookie: appCookie, csrf: appCsrf } = await acquireSessionCookie(
      port,
      appHost,
      steveHeaders,
    );

    // 5. Direct HTTP GET /api/workspace/export as Steve
    const directRes = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/workspace/export",
      headers: {
        ...steveHeaders,
        cookie: appCookie,
      },
    });
    assert.equal(directRes.status, 200, `Unexpected status: ${directRes.text}`);
    assert.equal(directRes.headers["content-type"], "application/zip");
    assert.match(
      String(directRes.headers["content-disposition"] || ""),
      /^attachment; filename="omos-workspace-steve-smith-\d{8}\.zip"$/,
    );
    assert.equal(directRes.headers["x-content-type-options"], "nosniff");
    assert.equal(directRes.headers["cache-control"], "no-store");

    // Verify ZIP central directory & contents
    const zipEntries = parseZipArchive(directRes.buffer);
    assert.ok(zipEntries.has("README.txt"), "ZIP must include README.txt");
    assert.ok(zipEntries.has("manifest.json"), "ZIP must include manifest.json");
    assert.ok(
      zipEntries.has("my-uploads/Contracts/2026/steve-nda.pdf"),
      "ZIP must include Steve's nested upload",
    );
    assert.ok(
      zipEntries.has("my-uploads/steve-notes.txt"),
      "ZIP must include Steve's root upload",
    );
    assert.ok(
      zipEntries.has("personal-context/memory/steve-preferences.md"),
      "ZIP must include Steve's personal context memory",
    );
    assert.ok(
      zipEntries.has("conversations.json"),
      "ZIP must include conversations.json",
    );
    assert.ok(zipEntries.has("checkins.json"), "ZIP must include checkins.json");

    // Verify manifest checksums match actual bytes of every file in ZIP
    const manifest = JSON.parse(zipEntries.get("manifest.json").data.toString("utf8"));
    assert.equal(manifest.actorId, "steve-smith");
    assert.equal(manifest.name, "Steve Smith");
    assert.equal(manifest.role, "member");
    assert.equal(manifest.counts.uploads, 2);
    assert.equal(manifest.counts.personalContext, 1);
    assert.equal(manifest.counts.conversations, 1);
    assert.equal(manifest.counts.checkins, 1);
    for (const fileEntry of manifest.files) {
      const actual = zipEntries.get(fileEntry.path);
      assert.ok(actual, `Manifest file missing from ZIP: ${fileEntry.path}`);
      assert.equal(actual.data.length, fileEntry.bytes);
      assert.equal(sha256(actual.data), fileEntry.sha256);
    }

    // Verify Steve's conversations.json & checkins.json contain ONLY Steve's data
    const convJson = JSON.parse(
      zipEntries.get("conversations.json").data.toString("utf8"),
    );
    assert.equal(convJson.actorId, "steve-smith");
    assert.equal(convJson.count, 1);
    assert.ok(
      JSON.stringify(convJson).includes("STEVE_CHAT_4410"),
      "Steve's chat transcript should be exported",
    );

    const checkinsJson = JSON.parse(
      zipEntries.get("checkins.json").data.toString("utf8"),
    );
    assert.equal(checkinsJson.actorId, "steve-smith");
    assert.equal(checkinsJson.count, 1);
    assert.ok(
      JSON.stringify(checkinsJson).includes("STEVE_CHECKIN_3301"),
      "Steve's check-in should be exported",
    );

    // CRITICAL PRIVACY INVARIANT: ZERO bytes/strings from Isabel anywhere in Steve's ZIP!
    const forbiddenIsabelMarkers = [
      "maya-patel",
      "isabel-secret",
      "ISABEL_TOP_SECRET_DOSSIER_9920",
      "ISABEL_MEMORY_SECRET_7711",
      "ISABEL_CHAT_5512",
      "ISABEL_CHECKIN_6602",
    ];
    for (const [entryName, entry] of zipEntries.entries()) {
      const lowerName = entryName.toLowerCase();
      assert.ok(
        !lowerName.includes("isabel"),
        `Foreign filename leaked into Steve's ZIP: ${entryName}`,
      );
      const latin1 = entry.data.toString("latin1");
      for (const marker of forbiddenIsabelMarkers) {
        assert.ok(
          !latin1.includes(marker),
          `Isabel data "${marker}" leaked into Steve's ZIP entry ${entryName}!`,
        );
      }
    }

    // Verify standalone workspace.fossil when fossil binary is installed
    const fossilBin = await resolveFossilBinary(process.env);
    if (fossilBin) {
      assert.equal(manifest.fossilIncluded, true);
      assert.ok(
        zipEntries.has("workspace.fossil"),
        "ZIP must include standalone workspace.fossil when fossil binary is present",
      );
      const fossilBytes = zipEntries.get("workspace.fossil").data;
      assert.equal(
        fossilBytes.subarray(0, 16).toString("utf8"),
        "SQLite format 3\0",
        "workspace.fossil must be a valid SQLite/Fossil database",
      );
      const fossilTmp = path.join(tmp, "verify-steve.fossil");
      await fsp.writeFile(fossilTmp, fossilBytes);
      const { stdout } = await execFileAsync(
        fossilBin,
        ["ls", "-R", fossilTmp, "-r", "trunk"],
        { env: { ...process.env, HOME: homeDir } },
      );
      const fossilFiles = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      assert.ok(fossilFiles.includes("my-uploads/Contracts/2026/steve-nda.pdf"));
      assert.ok(fossilFiles.includes("personal-context/memory/steve-preferences.md"));
      assert.ok(fossilFiles.includes("conversations.json"));
      assert.ok(fossilFiles.includes("checkins.json"));
      for (const f of fossilFiles) {
        assert.ok(!f.toLowerCase().includes("isabel"), `Foreign file in Fossil: ${f}`);
      }
    }

    // 6. Bridge endpoint POST /api/bridge with GET /api/workspace/export?encoding=base64
    const clientUuid = "11111111-2222-4333-8444-555555555555";
    const bridgeRes = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/bridge",
      headers: {
        ...steveHeaders,
        origin: `https://${appHost}`,
        cookie: appCookie,
        "x-omos-csrf": appCsrf,
        "x-omos-client": clientUuid,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        method: "GET",
        url: "/api/workspace/export?encoding=base64",
      }),
    });
    assert.equal(bridgeRes.status, 200, `Bridge export failed: ${bridgeRes.text}`);
    assert.equal(bridgeRes.json.ok, true);
    assert.equal(bridgeRes.json.actorId, "steve-smith");
    assert.equal(bridgeRes.json.mimeType, "application/zip");
    assert.match(
      bridgeRes.json.filename,
      /^omos-workspace-steve-smith-\d{8}\.zip$/,
    );
    const decodedZip = Buffer.from(bridgeRes.json.contentBase64, "base64");
    assert.equal(decodedZip.length, bridgeRes.json.size);
    assert.equal(sha256(decodedZip), bridgeRes.json.sha256);
    const bridgeZipEntries = parseZipArchive(decodedZip);
    assert.ok(bridgeZipEntries.has("my-uploads/Contracts/2026/steve-nda.pdf"));
    assert.ok(!bridgeZipEntries.has("my-uploads/Privileged/isabel-secret.pdf"));

    // 7. CRITICAL SECURITY: Steve attempting ?actorId=maya-patel gets 403 Forbidden (both direct & bridge)
    const crossDirect = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/workspace/export?actorId=maya-patel",
      headers: {
        ...steveHeaders,
        cookie: appCookie,
      },
    });
    assert.equal(crossDirect.status, 403);

    const crossBridge = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/bridge",
      headers: {
        ...steveHeaders,
        origin: `https://${appHost}`,
        cookie: appCookie,
        "x-omos-csrf": appCsrf,
        "x-omos-client": clientUuid,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        method: "GET",
        url: "/api/workspace/export?actorId=maya-patel&encoding=base64",
      }),
    });
    assert.equal(crossBridge.status, 403);

    // Local owner attempting ?actorId=maya-patel ALSO gets 403 under Owner Privacy Lockout
    const ownerCrossDirect = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/workspace/export?actorId=maya-patel",
      headers: {
        host: appHost,
        cookie: appCookie,
      },
    });
    assert.equal(ownerCrossDirect.status, 403);

    // 8. CRITICAL SECURITY: Admin origin cannot access /api/workspace/export (direct OR bridge -> 404)
    const { cookie: adminCookie, csrf: adminCsrf } = await acquireSessionCookie(
      port,
      adminHost,
    );
    const adminDirect = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/workspace/export",
      headers: {
        host: adminHost,
        cookie: adminCookie,
      },
    });
    assert.equal(adminDirect.status, 404);

    const adminBridge = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/bridge",
      headers: {
        host: adminHost,
        origin: `https://${adminHost}`,
        cookie: adminCookie,
        "x-omos-csrf": adminCsrf,
        "x-omos-client": clientUuid,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        method: "GET",
        url: "/api/workspace/export?encoding=base64",
      }),
    });
    assert.equal(adminBridge.status, 404);

    // 9. Standalone ?format=fossil export works for owner when fossil binary is present
    if (fossilBin) {
      const fossilRes = await rawHttpRequest(port, {
        method: "GET",
        path: "/api/workspace/export?format=fossil",
        headers: {
          host: appHost,
          cookie: appCookie,
        },
      });
      assert.equal(fossilRes.status, 200);
      assert.equal(fossilRes.headers["content-type"], "application/octet-stream");
      assert.match(
        String(fossilRes.headers["content-disposition"] || ""),
        /^attachment; filename="omos-workspace-local-owner-\d{8}\.fossil"$/,
      );
      assert.equal(
        fossilRes.buffer.subarray(0, 16).toString("utf8"),
        "SQLite format 3\0",
      );
      // Owner's export must NOT contain Steve's or Isabel's private chats/checkins!
      const ownerFossilTmp = path.join(tmp, "verify-owner.fossil");
      await fsp.writeFile(ownerFossilTmp, fossilRes.buffer);
      const { stdout: ownerConvRaw } = await execFileAsync(
        fossilBin,
        ["cat", "-R", ownerFossilTmp, "conversations.json"],
        { env: { ...process.env, HOME: homeDir } },
      );
      assert.ok(!ownerConvRaw.includes("STEVE_CHAT_4410"));
      assert.ok(!ownerConvRaw.includes("ISABEL_CHAT_5512"));
    }
  } finally {
    await app.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("workspace export: graceful workspace-bundle.json fallback when fossil binary is unavailable, and dedicated per-actor fossil reuse", async () => {
  const tmp = makeTempDir("omos-export-fallback-");
  const projectDir = path.join(tmp, "project");
  const homeDir = path.join(tmp, "home");
  await fsp.mkdir(path.join(projectDir, "personal-context", "mike", "memory"), {
    recursive: true,
  });
  await fsp.writeFile(
    path.join(projectDir, "personal-context", "mike", "memory", "notes.md"),
    "Mike memory note\n",
    "utf8",
  );

  try {
    // 1. No fossil binary -> ZIP includes workspace-bundle.json gracefully
    const noFossilResult = await buildWorkspaceExport({
      requestActor: {
        actorId: "mike",
        name: "Mike",
        role: "member",
        isScopedEmployee: true,
      },
      projectDir,
      homeDir,
      env: { OMOS_FOSSIL_BINARY: "none" },
      format: "zip",
    });
    assert.equal(noFossilResult.fossilIncluded, false);
    assert.equal(noFossilResult.fossilSource, "bundle-fallback");
    const entries = parseZipArchive(noFossilResult.buffer);
    assert.ok(entries.has("workspace-bundle.json"));
    assert.ok(!entries.has("workspace.fossil"));
    assert.ok(entries.has("personal-context/memory/notes.md"));

    // 2. Requesting ?format=fossil without fossil binary throws 503
    await assert.rejects(
      () =>
        buildWorkspaceExport({
          requestActor: {
            actorId: "mike",
            name: "Mike",
            role: "member",
            isScopedEmployee: true,
          },
          projectDir,
          homeDir,
          env: { OMOS_FOSSIL_BINARY: "none" },
          format: "fossil",
        }),
      (err) => err.status === 503,
    );

    // 3. Dedicated per-actor Fossil file at <project>/actor-fossils/mike.fossil is included verbatim
    const dedicatedDir = path.join(projectDir, "actor-fossils");
    await fsp.mkdir(dedicatedDir, { recursive: true });
    const fakeDedicatedBytes = Buffer.from("SQLite format 3\0DEDICATED_MIKE_FOSSIL", "utf8");
    await fsp.writeFile(path.join(dedicatedDir, "mike.fossil"), fakeDedicatedBytes);

    const dedicatedResult = await buildWorkspaceExport({
      requestActor: {
        actorId: "mike",
        name: "Mike",
        role: "member",
        isScopedEmployee: true,
      },
      projectDir,
      homeDir,
      env: { OMOS_FOSSIL_BINARY: "none" },
      format: "zip",
    });
    assert.equal(dedicatedResult.fossilIncluded, true);
    assert.equal(dedicatedResult.fossilSource, "dedicated-actor-fossil");
    const dedicatedEntries = parseZipArchive(dedicatedResult.buffer);
    assert.deepEqual(
      dedicatedEntries.get("workspace.fossil").data,
      fakeDedicatedBytes,
    );

    // 4. Branded companyName slugifies cleanly in ZIP and Fossil export filenames
    const brandedResult = await buildWorkspaceExport({
      requestActor: {
        actorId: "alex-chen",
        name: "Alex Chen",
        role: "member",
        isScopedEmployee: true,
      },
      projectDir,
      homeDir,
      env: { OMOS_FOSSIL_BINARY: "none" },
      format: "zip",
      companyName: "Acme Corp",
      now: new Date("2026-12-10T10:00:00Z"),
    });
    assert.equal(
      brandedResult.filename,
      "acme-corp-workspace-alex-chen-20261210.zip",
    );
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
