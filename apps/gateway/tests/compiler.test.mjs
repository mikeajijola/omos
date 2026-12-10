import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compileSource,
  compilerIdentity,
  sha,
  templateFiles,
} from "../src/compiler.mjs";
async function source(code = 'document.body.dataset.fixture="rendered";') {
  const compiler = await compilerIdentity();
  return Object.entries({
    "manifest.json": JSON.stringify({
      version: "omos.ui-source/v1",
      bridge: "omos.ui-bridge/v1",
      renderer: "omos.react/v1",
      toolchain: compiler,
      entry: "src/main.tsx",
      stylesheet: "src/style.css",
    }),
    "src/main.tsx": code,
    "src/style.css": "body{color:#244e40}",
  }).map(([name, text]) => ({
    path: "ui/" + name,
    encoding: "base64",
    content: Buffer.from(text).toString("base64"),
    sha256: sha(text),
  }));
}
test("the familiar SaaS shell and full editable React source compile with pinned local assets", async () => {
  const files = await templateFiles();
  const built = await compileSource(files);
  assert.ok(
    files.some((f) => f.path === "ui/src/components/layout/app-shell.tsx"),
  );
  assert.ok(
    files.some((f) => f.path === "ui/src/components/chat/chat-experience.tsx"),
  );
  assert.match(built.script, /Conversation/);
  assert.match(built.css, /#192c26/);
  assert.match(built.css, /data:font\/woff2;base64/);
  assert.equal(built.compilerIdentity, await compilerIdentity());
  assert.equal(built.bundleHash, sha(built.script + "\n" + built.css));
  const rebuilt = await compileSource([...files].reverse());
  assert.equal(rebuilt.sourceHash, built.sourceHash);
  assert.equal(rebuilt.script, built.script);
  assert.equal(rebuilt.css, built.css);
  assert.equal(rebuilt.bundleHash, built.bundleHash);
});
test("workspace source cannot execute in the compiler or import host modules", async () => {
  const marker = "uiCompilerMustNotExecute";
  delete globalThis[marker];
  const built = await compileSource(await source(`globalThis.${marker}=true;`));
  assert.equal(globalThis[marker], undefined);
  assert.match(built.script, new RegExp(marker));
  for (const code of [
    'import fs from "node:fs";console.log(fs);',
    'import "../../secrets";',
    'import "https://example.com/ui.js";',
  ])
    await assert.rejects(
      compileSource(await source(code)),
      /not in this host|escapes|Missing UI/,
    );
});
test("renderer and build toolchain mismatches require an explicit migration", async () => {
  for (const field of ["bridge", "renderer", "toolchain"]) {
    const files = await source();
    const manifest = files[0],
      value = JSON.parse(Buffer.from(manifest.content, "base64"));
    value[field] = "incompatible";
    manifest.content = Buffer.from(JSON.stringify(value)).toString("base64");
    manifest.sha256 = sha(Buffer.from(manifest.content, "base64"));
    await assert.rejects(compileSource(files), /migration|pinned compiler/);
  }
});

test("stylesheet imports cannot fall through to host files", async () => {
  const files = await source();
  const style = files.find((file) => file.path.endsWith("/style.css"));
  style.content = Buffer.from('@import url("../../package.json");').toString(
    "base64",
  );
  await assert.rejects(
    compileSource(files),
    /Unsupported stylesheet import|escapes|Missing UI/,
  );
});

test("relative UI stylesheet assets are embedded from supplied source", async () => {
  const files = await source();
  const css = files.find((file) => file.path.endsWith("/style.css"));
  css.content = Buffer.from('body{background:url("./icon.svg")}').toString(
    "base64",
  );
  files.push({
    path: "ui/src/icon.svg",
    content: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString(
      "base64",
    ),
    encoding: "base64",
  });
  const output = await compileSource(files);
  assert.match(output.css, /data:image\/svg\+xml;base64/);
});
