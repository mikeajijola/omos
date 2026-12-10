#!/usr/bin/env node
import path from "node:path";
import os from "node:os";
import { loadCompanyBridge } from "../src/company-config.mjs";
import { createCompanyApplication } from "../src/company-application.mjs";
const args = process.argv.slice(2),
  options = {};
for (let i = 0; i < args.length; i += 2) {
  const name = args[i];
  if (
    !["--config", "--companion", "--origin", "--port", "--cache"].includes(
      name,
    ) ||
    !args[i + 1] ||
    options[name]
  )
    throw Error("Invalid company UI launcher arguments");
  options[name] = args[i + 1];
}
const port = Number(options["--port"] || 3219);
if (
  !Number.isSafeInteger(port) ||
  port < 1 ||
  port > 65535 ||
  !options["--origin"]
)
  throw Error("An explicit company origin and valid port are required");
const bridge = await loadCompanyBridge(options["--config"], {
  companion: options["--companion"],
});
const application = createCompanyApplication({
  bridge,
  origin: options["--origin"],
  cacheRoot: path.resolve(
    options["--cache"] || path.join(os.homedir(), ".fx/company-ui-cache"),
  ),
});
await new Promise((resolve, reject) => {
  application.server.once("error", reject);
  application.server.listen(port, "127.0.0.1", resolve);
});
console.log(
  JSON.stringify({ service: "omos.company-ui/v1", address: "127.0.0.1", port }),
);
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, async () => {
    if (closing) return;
    closing = true;
    const deadline = setTimeout(() => process.exit(1), 8000);
    deadline.unref();
    await application.close();
    clearTimeout(deadline);
  });
