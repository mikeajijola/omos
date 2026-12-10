import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
export const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const root = path.resolve(import.meta.dirname, "..");
const compilerFiles = [
  "package-lock.json",
  "src/compiler-worker.mjs",
  "src/compiler.mjs",
];
export async function compilerIdentity() {
  return sha(
    Buffer.concat(
      await Promise.all(
        compilerFiles.map((p) => fs.readFile(path.join(root, p))),
      ),
    ),
  );
}
export async function compileSource(files) {
  if (
    !Array.isArray(files) ||
    files.length > 512 ||
    new Set(files.map((file) => file.path)).size !== files.length
  )
    throw Error("Invalid UI source inventory");
  let bytes = 0;
  for (const file of files) {
    if (
      typeof file.path !== "string" ||
      !file.path.startsWith("ui/") ||
      file.path
        .split("/")
        .some(
          (part) => !part || part.startsWith(".") || part === "node_modules",
        ) ||
      file.path.includes("\\")
    )
      throw Error("UI source path escapes the workspace tree");
    const size = Buffer.from(file.content, "base64").length;
    bytes += size;
    if (size > 1024 * 1024 || bytes > 8 * 1024 * 1024)
      throw Error("UI source exceeds the compiler limits");
  }
  files = [...files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const compiler = await compilerIdentity();
  const inventory = files
    .map((file) => ({
      path: file.path,
      sha256: sha(Buffer.from(file.content, "base64")),
      bytes: Buffer.from(file.content, "base64").length,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sourceHash = sha(JSON.stringify(inventory));
  const output = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--max-old-space-size=384", path.join(root, "src/compiler-worker.mjs")],
      {
        cwd: root,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "production",
          GOMAXPROCS: "2",
        },
      },
    );
    let stdout = "",
      stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(Error("UI compilation exceeded 30 seconds"));
    }, 30000);
    child.on("error", reject);
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > 32 * 1024 * 1024) {
        child.kill("SIGKILL");
        reject(Error("Compiler output exceeded limit"));
      }
    });
    child.stderr.on(
      "data",
      (chunk) => (stderr = (stderr + chunk).slice(-6000)),
    );
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(Error(stderr || "UI compilation failed"));
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(Error("Compiler produced an invalid result"));
      }
    });
    child.stdin.end(JSON.stringify({ files, compilerIdentity: compiler }));
  });
  return {
    ...output,
    sourceHash,
    compilerIdentity: compiler,
    inventory,
    bundleHash: sha(output.script + "\n" + output.css),
  };
}
export async function templateFiles() {
  const result = [];
  async function visit(dir, prefix) {
    for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort(
      (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    )) {
      if (entry.isSymbolicLink())
        throw Error("Template symlinks are forbidden");
      const file = path.join(dir, entry.name),
        relative = prefix + "/" + entry.name;
      if (entry.isDirectory()) await visit(file, relative);
      else {
        const content = await fs.readFile(file);
        result.push({
          path: relative,
          content: content.toString("base64"),
          encoding: "base64",
          sha256: sha(content),
        });
      }
    }
  }
  await visit(path.join(root, "template"), "ui");
  const manifest = result.find((f) => f.path === "ui/manifest.json");
  const value = JSON.parse(Buffer.from(manifest.content, "base64").toString());
  value.toolchain = await compilerIdentity();
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + "\n");
  manifest.content = bytes.toString("base64");
  manifest.sha256 = sha(bytes);
  return result;
}
