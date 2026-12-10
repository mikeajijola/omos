import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  createPersonalDocumentStore,
  handlePersonalDocumentsRequest,
  summarizePersonalWorkspace,
} from "../src/gateway/personal-documents.mjs";
import { readBody } from "../src/gateway/http.mjs";

function startTestServer(store) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const actorId = req.headers["x-test-actor"] || undefined;
      const handled = await handlePersonalDocumentsRequest(req, res, {
        url,
        actorId,
        readBody,
        store,
      });
      if (!handled) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(done);
          }),
      });
    });
  });
}

function httpReq(
  port,
  { method = "GET", path: reqPath, headers = {}, body = null },
) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString("utf8");
          let json = null;
          if ((res.headers["content-type"] || "").includes("application/json")) {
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

test("single & multi-file JSON uploads, folders, nested folders, summary stats, and metadata", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-pdocs-crud-"));
  const store = createPersonalDocumentStore({ rootDir: tmp });
  const srv = await startTestServer(store);
  try {
    // Empty workspace starts clean
    const emptyRes = await httpReq(srv.port, {
      path: "/api/documents/uploads",
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.json.actorId, "isabel");
    assert.deepEqual(emptyRes.json.folders, []);
    assert.deepEqual(emptyRes.json.files, []);
    assert.deepEqual(emptyRes.json.summary, {
      totalFiles: 0,
      totalFolders: 0,
      totalBytes: 0,
    });

    // Create folder and nested folder
    const f1 = await httpReq(srv.port, {
      method: "POST",
      path: "/api/documents/uploads/folders",
      headers: {
        "x-test-actor": "isabel",
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: "Legal Templates" }),
    });
    assert.equal(f1.status, 201);
    assert.equal(f1.json.folder.path, "Legal Templates");

    const f2 = await httpReq(srv.port, {
      method: "POST",
      path: "/api/documents/uploads/folders",
      headers: {
        "x-test-actor": "isabel",
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: "GDPR SAR/2026/Templates" }),
    });
    assert.equal(f2.status, 201);
    assert.equal(f2.json.folder.path, "GDPR SAR/2026/Templates");

    // Single JSON base64 upload (PDF magic header)
    const pdfBytes = Buffer.from("%PDF-1.4\n%test-content\n%%EOF\n", "utf8");
    const expectedSha = createHash("sha256").update(pdfBytes).digest("hex");
    const up1 = await httpReq(srv.port, {
      method: "POST",
      path: "/api/documents/uploads",
      headers: {
        "x-test-actor": "isabel",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        folder: "Legal Templates",
        filename: "Standard-NDA.pdf",
        contentBase64: pdfBytes.toString("base64"),
      }),
    });
    assert.equal(up1.status, 201);
    assert.equal(up1.json.file.path, "Legal Templates/Standard-NDA.pdf");
    assert.equal(up1.json.file.mimeType, "application/pdf");
    assert.equal(up1.json.file.sha256, expectedSha);
    assert.equal(up1.json.file.size, pdfBytes.length);
    assert.ok(up1.json.file.uploadedAt);

    // Multi-file JSON upload into nested folder
    const multi = await httpReq(srv.port, {
      method: "POST",
      path: "/api/documents/uploads",
      headers: {
        "x-test-actor": "isabel",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        folder: "GDPR SAR/2026/Templates",
        files: [
          {
            filename: "sar-response.md",
            contentBase64: Buffer.from("# SAR Response\nHello").toString(
              "base64",
            ),
          },
          {
            filename: "checklist.csv",
            contentBase64: Buffer.from("step,done\nverify-id,true\n").toString(
              "base64",
            ),
          },
        ],
      }),
    });
    assert.equal(multi.status, 201);
    assert.equal(multi.json.files.length, 2);
    assert.equal(
      multi.json.files[0].path,
      "GDPR SAR/2026/Templates/sar-response.md",
    );
    assert.match(multi.json.files[0].mimeType, /^text\/markdown/);
    assert.match(multi.json.files[1].mimeType, /^text\/csv/);

    // Verify nested listing, breadcrumbs, and summary totals
    const nestedList = await httpReq(srv.port, {
      path:
        "/api/documents/uploads?folder=" +
        encodeURIComponent("GDPR SAR/2026/Templates"),
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(nestedList.status, 200);
    assert.equal(nestedList.json.files.length, 2);
    assert.deepEqual(nestedList.json.breadcrumbs, [
      { name: "My Uploads", path: "" },
      { name: "GDPR SAR", path: "GDPR SAR" },
      { name: "2026", path: "GDPR SAR/2026" },
      { name: "Templates", path: "GDPR SAR/2026/Templates" },
    ]);
    assert.equal(nestedList.json.summary.totalFiles, 3);
    assert.equal(nestedList.json.summary.totalFolders, 4);
    assert.ok(nestedList.json.summary.totalBytes > pdfBytes.length);

    // Verify file actually stored under <rootDir>/personal-documents/isabel/...
    const onDisk = await fs.readFile(
      path.join(
        tmp,
        "personal-documents",
        "isabel",
        "Legal Templates",
        "Standard-NDA.pdf",
      ),
    );
    assert.deepEqual(onDisk, pdfBytes);
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("multipart/form-data and raw binary uploads work accurately", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-pdocs-mp-"));
  const store = createPersonalDocumentStore({ rootDir: tmp });
  const srv = await startTestServer(store);
  try {
    // Multipart upload with folder field + 2 files (including binary PNG header)
    const boundary = "----OmosBoundaryTest123";
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const multipartBody = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="folder"\r\n\r\nClient Briefs\r\n`,
      ),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      pngBytes,
      Buffer.from(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="brief.txt"\r\nContent-Type: text/plain\r\n\r\nProject brief text\r\n--${boundary}--\r\n`,
      ),
    ]);

    const mpRes = await httpReq(srv.port, {
      method: "POST",
      path: "/api/documents/uploads",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "content-length": String(multipartBody.length),
      },
      body: multipartBody,
    });
    assert.equal(mpRes.status, 201);
    assert.equal(mpRes.json.files.length, 2);
    assert.equal(mpRes.json.files[0].path, "Client Briefs/logo.png");
    assert.equal(mpRes.json.files[0].mimeType, "image/png");
    assert.equal(mpRes.json.files[1].path, "Client Briefs/brief.txt");

    // Raw binary upload with x-filename header (default actor = "owner")
    const rawContent = Buffer.from("raw binary payload 123", "utf8");
    const rawRes = await httpReq(srv.port, {
      method: "POST",
      path: "/api/documents/uploads?folder=Client%20Briefs",
      headers: {
        "content-type": "application/octet-stream",
        "x-filename": "attachment.bin",
      },
      body: rawContent,
    });
    assert.equal(rawRes.status, 201);
    assert.equal(rawRes.json.file.path, "Client Briefs/attachment.bin");
    assert.equal(rawRes.json.file.size, rawContent.length);

    // Download binary PNG and verify exact bytes
    const dl = await httpReq(srv.port, {
      path:
        "/api/documents/uploads/file?path=" +
        encodeURIComponent("Client Briefs/logo.png") +
        "&download=1",
    });
    assert.equal(dl.status, 200);
    assert.deepEqual(dl.buffer, pngBytes);
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("rename/move files and folders, search, delete, and download headers", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-pdocs-ops-"));
  const store = createPersonalDocumentStore({ rootDir: tmp });
  const srv = await startTestServer(store);
  try {
    await store.createFolder("isabel", "Drafts");
    await store.createFolder("isabel", "Approved");
    await store.saveFile("isabel", {
      folder: "Drafts",
      filename: "policy-v1.md",
      content: Buffer.from("# Privacy Policy\nVersion 1", "utf8"),
    });
    await store.saveFile("isabel", {
      folder: "Drafts",
      filename: "diagram.svg",
      content: Buffer.from("<svg><script>alert(1)</script></svg>", "utf8"),
    });

    // Move & rename file from Drafts to Approved
    const mvFile = await httpReq(srv.port, {
      method: "PATCH",
      path: "/api/documents/uploads",
      headers: {
        "x-test-actor": "isabel",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        fromPath: "Drafts/policy-v1.md",
        toPath: "Approved/privacy-policy-final.md",
      }),
    });
    assert.equal(mvFile.status, 200);
    assert.equal(mvFile.json.kind, "file");
    assert.equal(mvFile.json.toPath, "Approved/privacy-policy-final.md");

    // Rename folder with nested content
    const mvFolder = await httpReq(srv.port, {
      method: "PATCH",
      path: "/api/documents/uploads",
      headers: {
        "x-test-actor": "isabel",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        fromPath: "Approved",
        toPath: "Published Policies",
      }),
    });
    assert.equal(mvFolder.status, 200);
    assert.equal(mvFolder.json.kind, "folder");

    // Reject moving folder into itself
    const selfMove = await httpReq(srv.port, {
      method: "PATCH",
      path: "/api/documents/uploads",
      headers: {
        "x-test-actor": "isabel",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        fromPath: "Published Policies",
        toPath: "Published Policies/Sub",
      }),
    });
    assert.equal(selfMove.status, 400);

    // Search across folders
    const search = await httpReq(srv.port, {
      path: "/api/documents/uploads?q=privacy",
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(search.status, 200);
    assert.equal(search.json.files.length, 1);
    assert.equal(
      search.json.files[0].path,
      "Published Policies/privacy-policy-final.md",
    );

    // Download headers: attachment when download=1, inline otherwise, always nosniff
    const dlAttach = await httpReq(srv.port, {
      path:
        "/api/documents/uploads/file?path=" +
        encodeURIComponent("Published Policies/privacy-policy-final.md") +
        "&download=1",
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(dlAttach.status, 200);
    assert.equal(dlAttach.headers["x-content-type-options"], "nosniff");
    assert.match(dlAttach.headers["content-type"], /^text\/markdown/);
    assert.match(
      dlAttach.headers["content-disposition"],
      /^attachment; filename="privacy-policy-final\.md"/,
    );
    assert.equal(dlAttach.text, "# Privacy Policy\nVersion 1");

    const dlInline = await httpReq(srv.port, {
      path:
        "/api/documents/uploads/file?path=" +
        encodeURIComponent("Published Policies/privacy-policy-final.md"),
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(dlInline.status, 200);
    assert.match(dlInline.headers["content-disposition"], /^inline;/);

    // Active SVG forces attachment + sandbox CSP for XSS protection
    const dlSvg = await httpReq(srv.port, {
      path:
        "/api/documents/uploads/file?path=" +
        encodeURIComponent("Drafts/diagram.svg"),
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(dlSvg.status, 200);
    assert.equal(dlSvg.headers["x-content-type-options"], "nosniff");
    assert.match(dlSvg.headers["content-disposition"], /^attachment;/);
    assert.equal(
      dlSvg.headers["content-security-policy"],
      "default-src 'none'; sandbox",
    );

    // Base64 JSON mode for sandboxed iframe preview
    const b64Preview = await httpReq(srv.port, {
      path:
        "/api/documents/uploads/file?path=" +
        encodeURIComponent("Published Policies/privacy-policy-final.md") +
        "&encoding=base64",
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(b64Preview.status, 200);
    assert.equal(b64Preview.json.text, "# Privacy Policy\nVersion 1");
    assert.equal(
      Buffer.from(b64Preview.json.contentBase64, "base64").toString("utf8"),
      "# Privacy Policy\nVersion 1",
    );

    // Delete file
    const delFile = await httpReq(srv.port, {
      method: "DELETE",
      path:
        "/api/documents/uploads?path=" +
        encodeURIComponent("Drafts/diagram.svg"),
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(delFile.status, 200);
    assert.equal(delFile.json.deleted, true);
    assert.equal(delFile.json.kind, "file");

    // Delete folder recursively
    const delFolder = await httpReq(srv.port, {
      method: "DELETE",
      path:
        "/api/documents/uploads?path=" +
        encodeURIComponent("Published Policies"),
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(delFolder.status, 200);
    assert.equal(delFolder.json.deleted, true);
    assert.equal(delFolder.json.kind, "folder");

    // Confirm deleted file returns 404
    const missing = await httpReq(srv.port, {
      path:
        "/api/documents/uploads/file?path=" +
        encodeURIComponent("Published Policies/privacy-policy-final.md"),
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(missing.status, 404);
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("strict actor isolation: Steve cannot read, list, search, move, or delete Isabel's files", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-pdocs-iso-"));
  const store = createPersonalDocumentStore({ rootDir: tmp });
  const srv = await startTestServer(store);
  try {
    await store.saveFile("isabel", {
      folder: "Confidential",
      filename: "board-memo.txt",
      content: Buffer.from("Isabel private board memo", "utf8"),
    });
    await store.saveFile("steve", {
      folder: "Engineering",
      filename: "architecture.md",
      content: Buffer.from("Steve architecture notes", "utf8"),
    });

    // Steve only sees his own files
    const steveList = await httpReq(srv.port, {
      path: "/api/documents/uploads",
      headers: { "x-test-actor": "steve" },
    });
    assert.equal(steveList.status, 200);
    assert.equal(steveList.json.summary.totalFiles, 1);
    assert.deepEqual(
      steveList.json.folders.map((f) => f.name),
      ["Engineering"],
    );

    // Steve searching for Isabel's memo gets 0 results
    const steveSearch = await httpReq(srv.port, {
      path: "/api/documents/uploads?q=board-memo",
      headers: { "x-test-actor": "steve" },
    });
    assert.equal(steveSearch.status, 200);
    assert.equal(steveSearch.json.files.length, 0);

    // Steve attempting to download Isabel's file gets 404
    const steveRead = await httpReq(srv.port, {
      path:
        "/api/documents/uploads/file?path=" +
        encodeURIComponent("Confidential/board-memo.txt"),
      headers: { "x-test-actor": "steve" },
    });
    assert.equal(steveRead.status, 404);

    // Steve attempting to escape into Isabel's actor directory via traversal gets 400
    const steveTraversal = await httpReq(srv.port, {
      path:
        "/api/documents/uploads/file?path=" +
        encodeURIComponent("../isabel/Confidential/board-memo.txt"),
      headers: { "x-test-actor": "steve" },
    });
    assert.equal(steveTraversal.status, 400);

    // Steve attempting to delete Isabel's file gets 404
    const steveDelete = await httpReq(srv.port, {
      method: "DELETE",
      path:
        "/api/documents/uploads?path=" +
        encodeURIComponent("Confidential/board-memo.txt"),
      headers: { "x-test-actor": "steve" },
    });
    assert.equal(steveDelete.status, 404);

    // Isabel's file is untouched
    const isabelRead = await httpReq(srv.port, {
      path:
        "/api/documents/uploads/file?path=" +
        encodeURIComponent("Confidential/board-memo.txt"),
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(isabelRead.status, 200);
    assert.equal(isabelRead.text, "Isabel private board memo");
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("security: rejects path traversal, null bytes, dot-segments, unsafe names, symlinks, invalid actors, and oversize uploads", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-pdocs-sec-"));
  const store = createPersonalDocumentStore({
    rootDir: tmp,
    maxFileBytes: 1024, // small cap for fast oversize test
  });
  const srv = await startTestServer(store);
  try {
    const badPaths = [
      "../secret.txt",
      "Legal/../../etc/passwd",
      "folder\0evil/a.txt",
      "folder\\evil.txt",
      ".env",
      "Legal/.git/config",
      "bad<name>.txt",
      "trailing-dot.",
      "trailing-space ",
    ];

    for (const bad of badPaths) {
      const res = await httpReq(srv.port, {
        method: "POST",
        path: "/api/documents/uploads/folders",
        headers: {
          "x-test-actor": "isabel",
          "content-type": "application/json",
        },
        body: JSON.stringify({ path: bad }),
      });
      assert.equal(res.status, 400, `Expected 400 for folder path: ${bad}`);
    }

    // Invalid actor IDs
    for (const badActor of ["../isabel", "a/b", ".hidden", "isabel..steve"]) {
      const res = await httpReq(srv.port, {
        path: "/api/documents/uploads",
        headers: { "x-test-actor": badActor },
      });
      assert.equal(res.status, 400, `Expected 400 for actorId: ${badActor}`);
    }

    // Symlink escape inside actor root must be blocked
    const outsideFile = path.join(tmp, "outside-secret.txt");
    await fs.writeFile(outsideFile, "TOP SECRET", "utf8");
    const isabelRoot = store.actorRoot("isabel");
    await fs.mkdir(isabelRoot, { recursive: true });
    await fs.symlink(outsideFile, path.join(isabelRoot, "escape-link.txt"));

    const symRead = await httpReq(srv.port, {
      path: "/api/documents/uploads/file?path=escape-link.txt",
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(symRead.status, 400);

    // Listing must also hide/ignore symlinks
    const symList = await httpReq(srv.port, {
      path: "/api/documents/uploads",
      headers: { "x-test-actor": "isabel" },
    });
    assert.equal(symList.status, 200);
    assert.equal(symList.json.files.length, 0);

    // Oversize file returns 413
    const tooBig = Buffer.alloc(2048, 0x41);
    const oversizeRes = await httpReq(srv.port, {
      method: "POST",
      path: "/api/documents/uploads",
      headers: {
        "x-test-actor": "isabel",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        filename: "large.txt",
        contentBase64: tooBig.toString("base64"),
      }),
    });
    assert.equal(oversizeRes.status, 413);
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("summarizePersonalWorkspace returns concise files, folders, absolute/workspace paths, and prompt text", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-pdocs-sum-"));
  const store = createPersonalDocumentStore({ rootDir: tmp });
  try {
    await store.saveFile("isabel", {
      folder: "Legal Templates",
      filename: "MSA.docx",
      content: Buffer.from("mock docx bytes", "utf8"),
    });
    await store.saveFile("isabel", {
      folder: "GDPR SAR",
      filename: "intake-checklist.md",
      content: Buffer.from("# Checklist\n- Verify identity\n", "utf8"),
    });

    const summary = await summarizePersonalWorkspace("isabel", { store });
    assert.equal(summary.actorId, "isabel");
    assert.equal(summary.totalFiles, 2);
    assert.equal(summary.totalFolders, 2);
    assert.deepEqual(summary.folders, ["GDPR SAR", "Legal Templates"]);
    assert.equal(summary.files.length, 2);
    const msa = summary.files.find((f) => f.name === "MSA.docx");
    assert.ok(msa);
    assert.equal(msa.path, "Legal Templates/MSA.docx");
    assert.equal(
      msa.workspacePath,
      "personal-documents/isabel/Legal Templates/MSA.docx",
    );
    assert.ok(
      msa.absolutePath.endsWith(
        path.join(
          "personal-documents",
          "isabel",
          "Legal Templates",
          "MSA.docx",
        ),
      ),
    );
    assert.match(summary.promptText, /Legal Templates\/MSA\.docx/);
    assert.match(summary.promptText, /GDPR SAR\/intake-checklist\.md/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("UI rename preserves /artifacts and adds /documents route alongside Documents labels", async () => {
  const root = path.resolve(import.meta.dirname, "..");
  const uiJson = JSON.parse(
    await fs.readFile(path.join(root, "template/src/ui.json"), "utf8"),
  );
  const workSeeds = JSON.parse(
    await fs.readFile(
      path.join(root, "template/src/lib/ui/work-seeds.json"),
      "utf8",
    ),
  );
  const navCtx = await fs.readFile(
    path.join(
      root,
      "template/src/components/layout/navigation-context.tsx",
    ),
    "utf8",
  );

  assert.equal(workSeeds.artifacts.title, "Documents");
  assert.equal(workSeeds.artifacts.filters[0].label, "All documents");
  assert.match(navCtx, /artifacts:\s*"Documents"/);

  const pages = uiJson.records
    .map((r) => r.value)
    .filter((r) => r.type === "page");
  assert.ok(
    pages.some(
      (p) => p.path === "/artifacts" && p.root === "component.artifacts",
    ),
  );
  assert.ok(
    pages.some(
      (p) => p.path === "/artifacts/:id" && p.root === "component.artifacts",
    ),
  );
  assert.ok(
    pages.some(
      (p) =>
        p.path === "/documents" &&
        p.root === "component.artifacts" &&
        p.title === "Documents",
    ),
  );
  assert.ok(
    pages.some(
      (p) =>
        p.path === "/documents/:id" &&
        p.root === "component.artifacts" &&
        p.title === "Documents",
    ),
  );
});

test("handlePersonalDocumentsRequest supports pre-parsed routeBridge invocation (url, method, data, actorId)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-pdocs-bridge-"));
  const store = createPersonalDocumentStore({ rootDir: tmp });
  try {
    function makeMockRes() {
      const state = { status: 0, headers: {}, chunks: [] };
      return {
        state,
        destroyed: false,
        writableEnded: false,
        headersSent: false,
        writeHead(status, headers) {
          state.status = status;
          state.headers = headers;
          this.headersSent = true;
        },
        end(chunk) {
          if (chunk) state.chunks.push(Buffer.from(chunk));
          this.writableEnded = true;
        },
      };
    }

    // Create folder via pre-parsed routeBridge call
    const res1 = makeMockRes();
    const handled1 = await handlePersonalDocumentsRequest(
      { method: "POST", headers: {} },
      res1,
      {
        url: new URL(
          "/api/documents/uploads/folders",
          "http://workspace.invalid",
        ),
        method: "POST",
        data: { path: "Client Briefs" },
        actorId: "isabel",
        store,
      },
    );
    assert.equal(handled1, true);
    assert.equal(res1.state.status, 201);

    // Upload file via pre-parsed routeBridge call
    const res2 = makeMockRes();
    const handled2 = await handlePersonalDocumentsRequest(
      { method: "POST", headers: {} },
      res2,
      {
        url: new URL("/api/documents/uploads", "http://workspace.invalid"),
        method: "POST",
        data: {
          folder: "Client Briefs",
          filename: "brief.md",
          contentBase64: Buffer.from("# Brief\nReady", "utf8").toString(
            "base64",
          ),
        },
        actorId: "isabel",
        store,
      },
    );
    assert.equal(handled2, true);
    assert.equal(res2.state.status, 201);
    const body2 = JSON.parse(Buffer.concat(res2.state.chunks).toString("utf8"));
    assert.equal(body2.file.path, "Client Briefs/brief.md");

    // Non-matching path returns false
    const res3 = makeMockRes();
    const handled3 = await handlePersonalDocumentsRequest(
      { method: "GET", headers: {} },
      res3,
      {
        url: new URL("/api/work", "http://workspace.invalid"),
        method: "GET",
        actorId: "isabel",
        store,
      },
    );
    assert.equal(handled3, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
