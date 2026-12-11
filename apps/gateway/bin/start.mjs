#!/usr/bin/env node
import path from "node:path";
import os from "node:os";
import { createApplication } from "../src/application.mjs";
const args = process.argv.slice(2);
let project = process.cwd(),
  binary = path.resolve(import.meta.dirname, "../../omos/zig-out/bin/fx"),
  port = 3218,
  host = "127.0.0.1",
  token = process.env.OMOS_GATEWAY_TOKEN || null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--workspace") project = path.resolve(args[++i]);
  else if (args[i] === "--binary") binary = path.resolve(args[++i]);
  else if (args[i] === "--port") port = Number(args[++i]);
  else if (args[i] === "--host") host = args[++i];
  else if (args[i] === "--token") token = args[++i];
  else throw Error("Unknown launcher option: " + args[i]);
}
if (!process.env.OMOS_GATEWAY_PORT) {
  process.env.OMOS_GATEWAY_PORT = String(port);
}
const application = await createApplication({
  binary,
  project,
  cacheRoot: path.join(
    os.homedir(),
    ".fx/ui-cache",
    Buffer.from(project).toString("hex"),
  ),
  token,
  publicOrigin:
    process.env.OMOS_UI_PUBLIC_ORIGIN ||
    process.env.OMOS_GATEWAY_PUBLIC_ORIGIN ||
    null,
  basePath: process.env.OMOS_UI_BASE_PATH || null,
});
await new Promise((resolve, reject) => {
  application.server.once("error", reject);
  application.server.listen(port, host, resolve);
});
console.log(
  JSON.stringify({
    service: "omos.ui/v1",
    url: "http://" + host + ":" + application.server.address().port,
    project,
  }),
);
let closing = false;
async function shutdown(code) {
  if (closing) return;
  closing = true;
  const deadline = setTimeout(() => process.exit(code), 8000);
  deadline.unref();
  await application.close();
  clearTimeout(deadline);
  process.exit(code);
}
application.native.once("offline", (error) => {
  console.error("Native host stopped:", error.message);
  void shutdown(1);
});
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => void shutdown(0));
