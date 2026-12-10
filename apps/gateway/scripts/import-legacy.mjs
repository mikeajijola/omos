import fs from "node:fs/promises";
import path from "node:path";
import { NativeClient } from "../src/gateway/native-client.mjs";
import { sha } from "../src/compiler.mjs";
let project, binary, legacy;
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i],
    value = process.argv[i + 1];
  if (!value) throw Error("Missing option value");
  if (key === "--workspace") project = path.resolve(value);
  else if (key === "--binary") binary = path.resolve(value);
  else if (key === "--legacy-ui") legacy = path.resolve(value);
  else throw Error("Unknown option: " + key);
}
if (!project || !binary || !legacy)
  throw Error("Use --workspace, --binary and --legacy-ui");
const files = [];
let bytes = 0;
async function walk(dir, relative = "") {
  for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort(
    (a, b) => a.name.localeCompare(b.name),
  )) {
    if (entry.isSymbolicLink())
      throw Error("Legacy UI symlinks are not imported");
    const name = relative ? relative + "/" + entry.name : entry.name;
    if (entry.isDirectory()) await walk(path.join(dir, entry.name), name);
    else {
      const content = await fs.readFile(path.join(dir, entry.name));
      bytes += content.length;
      if (bytes > 4 * 1024 * 1024 || files.length >= 512)
        throw Error(
          "Legacy UI input exceeds this import packet; preserve it and split the migration explicitly",
        );
      files.push({
        path: name,
        sha256: sha(content),
        bytes: content.length,
        encoding: "base64",
        content: content.toString("base64"),
      });
    }
  }
}
await walk(legacy);
const content = JSON.stringify({
  version: "omos.ui-legacy-input/v1",
  status: "unpublished_input",
  files,
});
const native = new NativeClient({ binary, project });
try {
  console.log(
    JSON.stringify(
      await native.request("ui.import_legacy", { content }, { timeout: 60000 }),
    ),
  );
} finally {
  await native.close();
}
