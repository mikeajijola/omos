import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  DEFAULT_NAMESPACE,
  KEY_BYTES,
  SCRYPT_PARAMS,
  VAULT_VERSION,
  decryptEntry,
  deriveKek,
  encryptEntry,
  generateRecoveryKey,
  httpError,
  normalizeSite,
  parseRecoveryKey,
  unwrapKey,
  validateCanonicalId,
  validateNamespace,
  wipeBuffer,
  wipeBuffers,
  wrapKey,
} from "../crypto.mjs";
import { normalizeTotpConfig } from "../totp.mjs";

export const VALID_POLICIES = Object.freeze(["require_approval", "auto_fill_exact_domain"]);

export function validatePolicy(policy) {
  const value = policy === undefined || policy === null || policy === "" ? "require_approval" : String(policy);
  if (!VALID_POLICIES.includes(value)) {
    throw httpError(
      400,
      `Invalid credential policy: must be one of ${VALID_POLICIES.join(", ")}`,
      "INVALID_POLICY",
    );
  }
  return value;
}

/**
 * Wrap decrypted secret buffers so accidental JSON.stringify or console.log
 * NEVER leaks passwords or TOTP seeds, and buffers can be zeroed in `finally`.
 */
export function createDecryptedSecret({
  id,
  site,
  username,
  passwordBuf,
  totpBuf = null,
  policy,
  namespace = DEFAULT_NAMESPACE,
}) {
  const validNamespace = validateNamespace(namespace);
  let wiped = false;
  const obj = {
    id,
    site,
    username,
    policy,
    namespace: validNamespace,
    hasTotp: Boolean(totpBuf && totpBuf.length > 0),
    passwordBuf,
    totpBuf,
    wipe() {
      if (wiped) return;
      wiped = true;
      wipeBuffers(passwordBuf, totpBuf);
    },
    toJSON() {
      return {
        id,
        site,
        username,
        hasTotp: Boolean(totpBuf && totpBuf.length > 0),
        policy,
        namespace: validNamespace,
      };
    },
    [Symbol.for("nodejs.util.inspect.custom")]() {
      return `DecryptedSecret { id: "${id}", site: "${site}", namespace: "${validNamespace}", username: "${username}", hasTotp: ${Boolean(totpBuf && totpBuf.length > 0)}, wiped: ${wiped} }`;
    },
  };
  Object.defineProperty(obj, "password", {
    enumerable: false,
    get() {
      return wiped ? null : passwordBuf.toString("utf8");
    },
  });
  Object.defineProperty(obj, "totp", {
    enumerable: false,
    get() {
      return wiped || !totpBuf ? null : totpBuf.toString("utf8");
    },
  });
  return obj;
}

function sanitizeMeta(meta) {
  return {
    id: meta.id,
    site: meta.site,
    username: meta.username,
    hasTotp: Boolean(meta.hasTotp),
    policy: meta.policy || "require_approval",
    namespace: meta.namespace ? validateNamespace(meta.namespace) : DEFAULT_NAMESPACE,
    updatedAt: meta.updatedAt,
  };
}

function ensureSecureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch (err) {
    // On Kubernetes fsGroup-mounted PVC roots (owned by root:fsGroup),
    // chmod on the mountpoint itself returns EPERM for non-root processes
    // even though the directory is writable and files created inside are 0600.
    if (err?.code !== "EPERM") throw err;
  }
}

function atomicWriteSecureJson(filePath, data) {
  const dir = path.dirname(filePath);
  ensureSecureDir(dir);
  const tmpPath = path.join(dir, `.vault.tmp.${randomBytes(8).toString("hex")}`);
  const payload = Buffer.from(JSON.stringify(data, null, 2) + "\n", "utf8");
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, payload);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  } finally {
    wipeBuffer(payload);
  }
}

function readKeyFileMaterial(keyFilePath) {
  const raw = fs.readFileSync(keyFilePath);
  try {
    const trimmed = raw.toString("utf8").trim();
    if (!trimmed) throw httpError(500, "Vault key file is empty");
    return Buffer.from(trimmed, "utf8");
  } finally {
    wipeBuffer(raw);
  }
}

export async function createLocalEnvelopeBackend({
  dataDir,
  fileName = "vault.enc.json",
  masterKey = null,
  masterPassphrase = null,
  keyFile = null,
  recoveryKey = null,
  scryptParams = SCRYPT_PARAMS,
} = {}) {
  if (!dataDir || typeof dataDir !== "string") {
    throw httpError(500, "local-envelope backend requires dataDir");
  }
  ensureSecureDir(dataDir);
  const filePath = path.join(dataDir, fileName);

  let rootKey = null;
  let store = null;

  function resolvePrimaryKek(saltBuf, storedKdfParams) {
    if (masterKey !== null && masterKey !== undefined && masterKey !== "") {
      return deriveKek({ masterKey, salt: saltBuf });
    }
    if (keyFile) {
      const keyFileBuf = readKeyFileMaterial(keyFile);
      try {
        return deriveKek({ masterKey: keyFileBuf, salt: saltBuf });
      } finally {
        wipeBuffer(keyFileBuf);
      }
    }
    if (masterPassphrase !== null && masterPassphrase !== undefined && masterPassphrase !== "") {
      return deriveKek({
        passphrase: masterPassphrase,
        salt: saltBuf,
        scryptParams: storedKdfParams || scryptParams,
      });
    }
    throw httpError(
      500,
      "local-envelope backend requires masterKey, masterPassphrase, or keyFile",
    );
  }

  function loadOrInitialize() {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.version !== VAULT_VERSION || !parsed.keySlots?.primary) {
        throw httpError(500, "Corrupt or unsupported vault file format");
      }
      const saltBuf = Buffer.from(String(parsed.kdf?.salt || ""), "base64");
      let unwrapped = null;
      if (recoveryKey && parsed.keySlots.recovery) {
        const recBuf = parseRecoveryKey(recoveryKey);
        try {
          unwrapped = unwrapKey(parsed.keySlots.recovery, recBuf, "recovery");
        } finally {
          wipeBuffer(recBuf);
        }
      } else {
        const kek = resolvePrimaryKek(saltBuf, parsed.kdf);
        try {
          unwrapped = unwrapKey(parsed.keySlots.primary, kek, "primary");
        } finally {
          wipeBuffer(kek);
        }
      }
      rootKey = unwrapped;
      store = {
        version: VAULT_VERSION,
        kdf: parsed.kdf,
        keySlots: parsed.keySlots,
        entries: parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {},
      };
      return;
    }

    const saltBuf = randomBytes(32);
    const kdfMode =
      masterKey || keyFile
        ? { alg: "hkdf-sha256", salt: saltBuf.toString("base64") }
        : {
            alg: "scrypt",
            N: scryptParams.N ?? SCRYPT_PARAMS.N,
            r: scryptParams.r ?? SCRYPT_PARAMS.r,
            p: scryptParams.p ?? SCRYPT_PARAMS.p,
            salt: saltBuf.toString("base64"),
          };

    const newRootKey = randomBytes(KEY_BYTES);
    const kek = resolvePrimaryKek(saltBuf, kdfMode);
    let primarySlot;
    try {
      primarySlot = wrapKey(newRootKey, kek, "primary");
    } finally {
      wipeBuffer(kek);
    }

    const keySlots = { primary: primarySlot };
    if (recoveryKey) {
      const recBuf = parseRecoveryKey(recoveryKey);
      try {
        keySlots.recovery = wrapKey(newRootKey, recBuf, "recovery");
      } finally {
        wipeBuffer(recBuf);
      }
    }

    rootKey = newRootKey;
    store = {
      version: VAULT_VERSION,
      kdf: kdfMode,
      keySlots,
      entries: {},
    };
    atomicWriteSecureJson(filePath, store);
  }

  loadOrInitialize();

  function assertUnsealed() {
    if (!rootKey) {
      throw httpError(503, "Vault is sealed", "VAULT_SEALED");
    }
  }

  return {
    name: "local-envelope",
    filePath,

    async status() {
      return {
        backend: "local-envelope",
        sealed: !rootKey,
        handleCount: Object.keys(store.entries).length,
        hasRecoveryKey: Boolean(store.keySlots?.recovery),
      };
    },

    async listHandles({ site, namespace } = {}) {
      assertUnsealed();
      const filterSite = site ? normalizeSite(site) : null;
      const filterNamespace = namespace ? validateNamespace(namespace) : null;
      const results = [];
      for (const entry of Object.values(store.entries)) {
        if (!entry?.meta) continue;
        const meta = sanitizeMeta(entry.meta);
        if (filterSite && meta.site !== filterSite) continue;
        if (filterNamespace && meta.namespace !== filterNamespace) continue;
        results.push(meta);
      }
      results.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return results;
    },

    async getHandle(id) {
      assertUnsealed();
      const validId = validateCanonicalId(id);
      const entry = store.entries[validId];
      return entry?.meta ? sanitizeMeta(entry.meta) : null;
    },

    async putSecret({
      id,
      site,
      username = "",
      password,
      totp = null,
      policy = "require_approval",
      namespace = DEFAULT_NAMESPACE,
    }) {
      assertUnsealed();
      const validId = validateCanonicalId(id);
      const normSite = normalizeSite(site);
      const validPolicy = validatePolicy(policy);
      const validNamespace = validateNamespace(namespace);
      if (typeof username !== "string") {
        throw httpError(400, "username must be a string", "INVALID_INPUT");
      }
      if (typeof password !== "string" || password.length === 0) {
        throw httpError(400, "password must be a non-empty string", "INVALID_INPUT");
      }

      const existing = store.entries[validId];
      if (existing?.meta) {
        const existingNs = existing.meta.namespace ? validateNamespace(existing.meta.namespace) : DEFAULT_NAMESPACE;
        if (existingNs !== validNamespace) {
          throw httpError(
            403,
            "NamespaceForbidden: credential handle already exists in a different namespace",
            "NamespaceForbidden",
          );
        }
      }

      let normalizedTotp = null;
      if (totp !== null && totp !== undefined && totp !== "") {
        normalizedTotp = normalizeTotpConfig(totp);
      }

      const nowIso = new Date().toISOString();
      const secretPayload = Buffer.from(
        JSON.stringify({
          username,
          password,
          totp: normalizedTotp,
        }),
        "utf8",
      );

      let envelope;
      try {
        envelope = encryptEntry({ id: validId, site: normSite, plaintext: secretPayload }, rootKey);
      } finally {
        wipeBuffer(secretPayload);
      }

      const meta = {
        id: validId,
        site: normSite,
        username,
        hasTotp: Boolean(normalizedTotp),
        policy: validPolicy,
        namespace: validNamespace,
        createdAt: existing?.meta?.createdAt || nowIso,
        updatedAt: nowIso,
      };

      store.entries[validId] = { meta, envelope };
      atomicWriteSecureJson(filePath, store);
      return sanitizeMeta(meta);
    },

    async getDecrypted(id) {
      assertUnsealed();
      const validId = validateCanonicalId(id);
      const entry = store.entries[validId];
      if (!entry) return null;

      const plaintextBuf = decryptEntry(entry.envelope, rootKey, {
        expectedId: validId,
        expectedSite: entry.meta.site,
      });

      try {
        const parsed = JSON.parse(plaintextBuf.toString("utf8"));
        const passwordBuf = Buffer.from(String(parsed.password || ""), "utf8");
        const totpBuf = parsed.totp
          ? Buffer.from(
              typeof parsed.totp === "string" ? parsed.totp : JSON.stringify(parsed.totp),
              "utf8",
            )
          : null;
        return createDecryptedSecret({
          id: entry.meta.id,
          site: entry.meta.site,
          username: String(parsed.username ?? entry.meta.username ?? ""),
          passwordBuf,
          totpBuf,
          policy: entry.meta.policy || "require_approval",
          namespace: entry.meta.namespace || DEFAULT_NAMESPACE,
        });
      } finally {
        wipeBuffer(plaintextBuf);
      }
    },

    async deleteSecret(id) {
      assertUnsealed();
      const validId = validateCanonicalId(id);
      if (!Object.prototype.hasOwnProperty.call(store.entries, validId)) {
        return { deleted: false, id: validId };
      }
      delete store.entries[validId];
      atomicWriteSecureJson(filePath, store);
      return { deleted: true, id: validId };
    },

    /**
     * Provision or rotate a wrapped recovery key slot so the owner never relies on Passkey PRF alone.
     */
    async enrollRecoveryKey(providedRecoveryKey = null) {
      assertUnsealed();
      let generated = null;
      const recBuf = providedRecoveryKey
        ? parseRecoveryKey(providedRecoveryKey)
        : (generated = generateRecoveryKey()).keyBuf;
      try {
        store.keySlots.recovery = wrapKey(rootKey, recBuf, "recovery");
        atomicWriteSecureJson(filePath, store);
        return {
          enrolled: true,
          recoveryKey: generated ? generated.formatted : undefined,
        };
      } finally {
        wipeBuffer(recBuf);
      }
    },

    async seal() {
      wipeBuffer(rootKey);
      rootKey = null;
    },

    async close() {
      wipeBuffer(rootKey);
      rootKey = null;
    },
  };
}
