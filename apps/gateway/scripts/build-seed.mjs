import { templateFiles, compileSource } from "../src/compiler.mjs";
const built = await compileSource(await templateFiles());
console.log(
  JSON.stringify({
    source: built.sourceHash,
    bundle: built.bundleHash,
    bytes: built.script.length + built.css.length,
  }),
);
