#!/usr/bin/env node
import { createAdbClient } from "../src/adb.mjs";
import { createAndroidBridgeServer } from "../src/server.mjs";

const args = process.argv.slice(2);
let host = process.env.ANDROID_BRIDGE_HOST || "0.0.0.0";
let port = Number(process.env.ANDROID_BRIDGE_PORT || 3240);
let token = process.env.ANDROID_BRIDGE_TOKEN || "";
let adbHost = process.env.ANDROID_ADB_HOST || "android";
let adbPort = Number(process.env.ANDROID_ADB_PORT || 5555);
let ttlSeconds = Number(process.env.ANDROID_SESSION_TTL_SECONDS || 600);
let adbBinary = process.env.ADB_BINARY || "adb";

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--host") host = args[++i];
  else if (args[i] === "--port") port = Number(args[++i]);
  else if (args[i] === "--token") token = args[++i];
  else if (args[i] === "--adb-host") adbHost = args[++i];
  else if (args[i] === "--adb-port") adbPort = Number(args[++i]);
  else if (args[i] === "--ttl-seconds") ttlSeconds = Number(args[++i]);
  else if (args[i] === "--adb-binary") adbBinary = args[++i];
  else throw new Error(`Unknown option: ${args[i]}`);
}

if (!token || token.trim().length < 16) {
  throw new Error(
    "ANDROID_BRIDGE_TOKEN (at least 16 characters) is required via env or --token.",
  );
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Invalid ANDROID_BRIDGE_PORT");
}
if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 1800) {
  throw new Error("ANDROID_SESSION_TTL_SECONDS must be an integer between 30 and 1800");
}

const adb = createAdbClient({
  host: adbHost,
  port: adbPort,
  adbBinary,
});

const app = createAndroidBridgeServer({
  adb,
  token,
  sessionTtlMs: ttlSeconds * 1000,
});

const address = await app.listen(port, host);
const initialConnect = await adb.connect();

console.log(
  JSON.stringify({
    service: "omos.android-bridge/v1",
    listen: `http://${host}:${address.port}`,
    adbTarget: adb.target,
    adbConnected: initialConnect.connected,
    defaultSessionTtlSeconds: ttlSeconds,
  }),
);

let closing = false;
async function shutdown(code) {
  if (closing) return;
  closing = true;
  const deadline = setTimeout(() => process.exit(code), 5000);
  deadline.unref();
  await app.close();
  clearTimeout(deadline);
  process.exit(code);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    void shutdown(0);
  });
}
