// Trusted compiler process. Never import or execute workspace JavaScript.
import { build, version as esbuildVersion } from "esbuild";
import { compile } from "@tailwindcss/node";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const hostRoot = path.resolve(import.meta.dirname, "..");
const dependencyRoot = path.join(hostRoot, "node_modules");
const allowed = new Set([
  "react",
  "react-dom",
  "lucide-react",
  "streamdown",
  "@streamdown/code",
  "zod",
]);
let input = "";
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 12 * 1024 * 1024)
    throw Error("UI source exceeds compiler input limit");
}
const request = JSON.parse(input),
  files = new Map(
    request.files.map((f) => [f.path, Buffer.from(f.content, "base64")]),
  );
const manifest = JSON.parse(files.get("ui/manifest.json").toString());
if (manifest.toolchain !== request.compilerIdentity)
  throw Error(
    "This UI requires its pinned compiler distribution or an explicit renderer migration.",
  );
if (
  manifest.version !== "omos.ui-source/v1" ||
  manifest.bridge !== "omos.ui-bridge/v1" ||
  manifest.renderer !== "omos.react/v1"
)
  throw Error(
    "Unsupported workspace renderer; an explicit migration is required.",
  );
const resolveFile = (file) => {
  const normalized = path.posix.normalize(file);
  if (!normalized.startsWith("ui/") || normalized.includes("/../"))
    throw Error("Source import escapes the UI tree");
  for (const suffix of [
    "",
    ".tsx",
    ".ts",
    ".jsx",
    ".js",
    ".json",
    ".css",
    "/index.tsx",
    "/index.ts",
    "/index.js",
  ]) {
    if (files.has(normalized + suffix)) return normalized + suffix;
  }
  throw Error("Missing UI source: " + normalized);
};
const styles = new Map();
const cssSource = (file) => {
  const text = files.get(file).toString();
  if (/@(?:plugin|config)\b/i.test(text))
    throw Error("Workspace CSS cannot load compiler plugins or configuration.");
  const assets = text.replace(
    /url\(\s*(["']?)([^)"']+)\1\s*\)/g,
    (original, quote, target) => {
      if (target.startsWith("data:") || target.startsWith("#")) return original;
      if (!target.startsWith("."))
        throw Error("Stylesheet assets must be workspace-relative: " + target);
      const found = resolveFile(
        path.posix.join(path.posix.dirname(file), target),
      );
      const mime = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".gif": "image/gif",
        ".avif": "image/avif",
        ".svg": "image/svg+xml",
        ".woff2": "font/woff2",
        ".woff": "font/woff",
      }[path.posix.extname(found)];
      if (!mime) throw Error("Unsupported stylesheet asset");
      return (
        'url("data:' +
        mime +
        ";base64," +
        files.get(found).toString("base64") +
        '")'
      );
    },
  );
  return assets
    .replace(/@source\b[^;]*;/g, "")
    .replace(/@import\s+([^;]+);/g, (line, statement) => {
      const match = statement
        .trim()
        .match(/^["']([^"']+)["'](?:\s+(?:layer|supports)\([^;]*\))?$/);
      if (!match) throw Error("Unsupported stylesheet import syntax");
      const target = match[1];
      if (target === "tailwindcss") return "";
      if (!target.startsWith("."))
        throw Error("Unsupported stylesheet import: " + target);
      return cssSource(
        resolveFile(path.posix.join(path.posix.dirname(file), target)),
      );
    });
};
const result = await build({
  entryPoints: [resolveFile("ui/" + manifest.entry)],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  jsx: "automatic",
  minify: true,
  target: "es2022",
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [
    {
      name: "workspace-source",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          if (args.kind === "entry-point")
            return { path: resolveFile(args.path), namespace: "workspace" };
          if (args.namespace !== "workspace") return;
          if (args.path === "next/link" || args.path === "next/navigation")
            return { path: "ui/src/bridge/client.tsx", namespace: "workspace" };
          if (args.path.startsWith("@/"))
            return {
              path: resolveFile("ui/src/" + args.path.slice(2)),
              namespace: "workspace",
            };
          if (args.path.startsWith("."))
            return {
              path: resolveFile(
                path.posix.join(path.posix.dirname(args.importer), args.path),
              ),
              namespace: "workspace",
            };
          const packageName = args.path.startsWith("@")
            ? args.path.split("/").slice(0, 2).join("/")
            : args.path.split("/")[0];
          if (!allowed.has(packageName))
            throw Error(
              "UI dependency is not in this host distribution: " + args.path,
            );
          const resolved = fileURLToPath(import.meta.resolve(args.path));
          if (
            !fs
              .realpathSync(resolved)
              .startsWith(fs.realpathSync(dependencyRoot) + path.sep)
          )
            throw Error("Dependency escaped the host distribution");
          return { path: resolved };
        });
        b.onLoad({ filter: /.*/, namespace: "workspace" }, (args) => {
          const extension = path.extname(args.path).slice(1),
            buffer = files.get(args.path);
          if (extension === "css") {
            styles.set(args.path, cssSource(args.path));
            return { contents: "", loader: "js" };
          }
          const loader = {
            ts: "ts",
            tsx: "tsx",
            js: "js",
            jsx: "jsx",
            json: "json",
            woff2: "dataurl",
            svg: "dataurl",
            png: "dataurl",
            jpg: "dataurl",
            jpeg: "dataurl",
            webp: "dataurl",
            gif: "dataurl",
            avif: "dataurl",
            woff: "dataurl",
          }[extension];
          if (!loader) throw Error("Unsupported UI source type: " + extension);
          return { contents: buffer, loader };
        });
      },
    },
  ],
});
// esbuild may load independent modules concurrently. Callback arrival order
// must not determine CSS precedence or the content-addressed bundle hash.
const stylesheet = resolveFile("ui/" + manifest.stylesheet);
styles.delete(stylesheet);
const orderedStyles = [...styles]
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  .map(([, content]) => content);
orderedStyles.push(cssSource(stylesheet));
const raw = '@import "tailwindcss";\n' + orderedStyles.join("\n");
const tailwind = await compile(raw, {
  base: hostRoot,
  onDependency() {},
  customJsResolver() {
    throw Error("Workspace CSS cannot load JavaScript");
  },
  customCssResolver(id, base) {
    const pinned = path.join(dependencyRoot, "tailwindcss");
    if (id === "tailwindcss") return path.join(pinned, "index.css");
    const candidate = path.resolve(base, id);
    if (
      candidate.startsWith(pinned + path.sep) &&
      fs.realpathSync(candidate).startsWith(fs.realpathSync(pinned) + path.sep)
    )
      return candidate;
    throw Error("Stylesheets cannot import host files");
  },
});
// Candidate extraction is over supplied source only; no scanning arbitrary host paths.
const candidates = [
  ...new Set(
    [...files]
      .filter(([name]) => /\.(tsx?|jsx?|json)$/.test(name))
      .flatMap(
        ([, bytes]) => bytes.toString().match(/[A-Za-z0-9_\[\]:.!/\-]+/g) || [],
      ),
  ),
];
let css = tailwind.build(candidates);
for (const [name, family] of [
  ["Geist.woff2", "Geist Sans"],
  ["GeistMono.woff2", "Geist Mono"],
]) {
  const font = files.get("ui/src/assets/" + name);
  if (font)
    css =
      `@font-face{font-family:"${family}";font-weight:100 900;font-style:normal;src:url(data:font/woff2;base64,${font.toString("base64")}) format("woff2")}\n` +
      css;
}
css =
  ':root{--font-geist-sans:"Geist Sans";--font-geist-mono:"Geist Mono"}\n' +
  css;
const script = result.outputFiles.find((f) => !f.path.endsWith(".css")).text;
if (script.length + css.length > 24 * 1024 * 1024)
  throw Error("Compiled interface exceeds the renderer delivery limit");
process.stdout.write(
  JSON.stringify({
    script,
    css,
    compiler: "esbuild-" + esbuildVersion,
    bridge: "omos.ui-bridge/v1",
  }),
);
