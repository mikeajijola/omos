#!/usr/bin/env node
import path from "node:path";
import { createVaultBackend } from "../src/backends/index.mjs";
import { createSmsFilter } from "../src/sms-filter.mjs";
import { createNeoAutofill } from "../src/neo-autofill.mjs";
import { createVaultBroker } from "../src/server.mjs";

const args = process.argv.slice(2);
let host = process.env.VAULT_HOST || "0.0.0.0";
let port = Number(process.env.VAULT_PORT || 3230);
let dataDir = process.env.VAULT_DATA_DIR || "/data/vault";
let backendName = process.env.VAULT_BACKEND || "local-envelope";

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--host") host = args[++i];
  else if (args[i] === "--port") port = Number(args[++i]);
  else if (args[i] === "--data-dir") dataDir = path.resolve(args[++i]);
  else if (args[i] === "--backend") backendName = args[++i];
  else throw new Error(`Unknown vault-broker option: ${args[i]}`);
}

const brokerToken = process.env.VAULT_BROKER_TOKEN || "";
if (!brokerToken) {
  throw new Error("VAULT_BROKER_TOKEN environment variable is required");
}
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  throw new Error(`Invalid VAULT_PORT: ${port}`);
}

const backend = await createVaultBackend({
  backend: backendName,
  dataDir,
  masterKey: process.env.VAULT_MASTER_KEY || null,
  masterPassphrase: process.env.VAULT_MASTER_PASSPHRASE || null,
  keyFile: process.env.VAULT_KEY_FILE || null,
  recoveryKey: process.env.VAULT_RECOVERY_KEY || null,
  addr: process.env.OPENBAO_ADDR || null,
  token: process.env.OPENBAO_TOKEN || null,
  mount: process.env.OPENBAO_MOUNT || "secret",
  prefix: process.env.OPENBAO_PREFIX || "omos-vault",
});

const smsFilter = createSmsFilter({
  webhookSecret: process.env.VAULT_SMS_WEBHOOK_SECRET || null,
  allowUnsigned: false,
  ttlMs: Number(process.env.VAULT_SMS_OTP_TTL_MS || 120_000),
});

const neoAutofill = createNeoAutofill({
  mcpUrl: process.env.NEO_MCP_URL || "http://neo:9010/mcp",
  ...(process.env.NEO_HOST_HEADER ? { hostHeader: process.env.NEO_HOST_HEADER } : {}),
});

const parsePositiveMs = (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};
const envLoginRequestTtlMs = parsePositiveMs(process.env.VAULT_LOGIN_REQUEST_TTL_MS);
const envCardTtlMs = parsePositiveMs(process.env.VAULT_CARD_TTL_MS);

const broker = createVaultBroker({
  backend,
  smsFilter,
  neoAutofill,
  brokerToken,
  publicOrigin: process.env.VAULT_PUBLIC_ORIGIN || null,
  notifyUrl: process.env.VAULT_NOTIFY_URL || null,
  gatewayUrl: process.env.GATEWAY_URL || process.env.OMOS_GATEWAY_URL || "http://gateway:3220",
  brandingEnv: process.env,
  allowAutoFill: process.env.VAULT_ALLOW_AUTOFILL !== "0",
  ...(envLoginRequestTtlMs ? { loginRequestTtlMs: envLoginRequestTtlMs } : {}),
  ...(envCardTtlMs ? { cardTtlMs: envCardTtlMs } : {}),
  logger: (entry) => {
    // Strictly sanitized structured logs: never contains secrets, passwords, seeds, or SMS bodies.
    process.stdout.write(JSON.stringify(entry) + "\n");
  },
});

const server = broker.createHttpServer();
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, host, resolve);
});

const status = await backend.status();
process.stdout.write(
  JSON.stringify({
    service: "omos.vault-broker/v1",
    url: `http://${host}:${server.address().port}`,
    backend: status.backend,
    sealed: status.sealed,
    handleCount: status.handleCount,
  }) + "\n",
);

let shuttingDown = false;
async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  const deadline = setTimeout(() => process.exit(code), 5000);
  deadline.unref();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await broker.close();
  clearTimeout(deadline);
  process.exit(code);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => void shutdown(0));
}
