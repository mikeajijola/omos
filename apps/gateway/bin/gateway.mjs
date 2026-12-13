#!/usr/bin/env node
// Standalone channel-agnostic HTTP gateway in front of omos. Unlike the UI
// host it serves no HTML, cookies or CSP: every request authenticates with a
// bearer token. Channel adapters (including the browser UI) mount the same
// gateway handle in-process for their own surfaces.
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { createGateway } from "../src/gateway/index.mjs";
import { send } from "../src/gateway/http.mjs";

const args = process.argv.slice(2);
let project = process.cwd(),
  binary = path.resolve(import.meta.dirname, "../../omos/zig-out/bin/fx"),
  port = 3220,
  host = "127.0.0.1",
  token = process.env.OMOS_GATEWAY_TOKEN || null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--workspace") project = path.resolve(args[++i]);
  else if (args[i] === "--binary") binary = path.resolve(args[++i]);
  else if (args[i] === "--port") port = Number(args[++i]);
  else if (args[i] === "--host") host = args[++i];
  else if (args[i] === "--token") token = args[++i];
  else throw Error("Unknown gateway launcher option: " + args[i]);
}
if (!token)
  throw Error(
    "A gateway bearer token is required (--token or OMOS_GATEWAY_TOKEN).",
  );
if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
  throw Error("Invalid gateway port");

const gateway = await createGateway({
  binary,
  project,
  cacheRoot: path.join(
    os.homedir(),
    ".fx/ui-cache",
    Buffer.from(project).toString("hex"),
  ),
  env: process.env,
  token,
  publicOrigin: process.env.OMOS_GATEWAY_PUBLIC_ORIGIN || null,
});

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    if (await gateway.handle(req, res, url)) return;
    send(res, 404, { error: "Unknown gateway route" });
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return;
    }
    send(res, 400, { error: error.message });
  }
});
server.keepAliveTimeout = 125_000;
server.headersTimeout = 130_000;
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, host, resolve);
});
console.log(
  JSON.stringify({
    service: "omos.gateway/v1",
    url: "http://" + host + ":" + server.address().port,
    project,
  }),
);

let closing = false;
async function shutdown(code) {
  if (closing) return;
  closing = true;
  const deadline = setTimeout(() => process.exit(code), 8000);
  deadline.unref();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await gateway.close();
  clearTimeout(deadline);
  process.exit(code);
}
gateway.native.once("offline", (error) => {
  console.error("Native host stopped:", error.message);
  void shutdown(1);
});
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => void shutdown(0));
