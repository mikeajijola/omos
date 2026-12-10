import {
  DEFAULT_NAMESPACE,
  httpError,
  normalizeSite,
  validateCanonicalId,
  validateNamespace,
} from "../crypto.mjs";
import { normalizeTotpConfig } from "../totp.mjs";
import { createDecryptedSecret, validatePolicy } from "./local-envelope.mjs";

function validatePathSegments(rawPath, label) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw httpError(400, `Invalid OpenBao ${label}: must be non-empty`, "INVALID_PATH");
  }
  if (rawPath.includes("\\") || rawPath.includes("..") || rawPath.includes("%") || /[\s\x00-\x1f\x7f]/.test(rawPath)) {
    throw httpError(400, `Invalid OpenBao ${label}: forbidden characters or traversal`, "INVALID_PATH");
  }
  const parts = rawPath.split("/").filter(Boolean);
  if (parts.length === 0) {
    throw httpError(400, `Invalid OpenBao ${label}: empty segments`, "INVALID_PATH");
  }
  return parts.map((seg) => validateCanonicalId(seg, label));
}

function normalizeOpenBaoAddr(addr) {
  if (typeof addr !== "string" || !addr.trim()) {
    throw httpError(500, "OpenBao backend requires OPENBAO_ADDR");
  }
  let parsed;
  try {
    parsed = new URL(addr.trim());
  } catch {
    throw httpError(500, "Invalid OPENBAO_ADDR URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw httpError(500, "OPENBAO_ADDR must use http or https");
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function metaFromCustomMetadata(id, customMeta = {}) {
  const site = customMeta.site ? normalizeSite(customMeta.site) : "";
  return {
    id,
    site,
    username: String(customMeta.username || ""),
    hasTotp: customMeta.hasTotp === "true" || customMeta.hasTotp === true,
    policy: customMeta.policy === "auto_fill_exact_domain" ? "auto_fill_exact_domain" : "require_approval",
    namespace: customMeta.namespace ? validateNamespace(customMeta.namespace) : DEFAULT_NAMESPACE,
    updatedAt: String(customMeta.updatedAt || ""),
  };
}

/**
 * OpenBao (>= 2.7.2) / HashiCorp Vault KVv2 backend adapter.
 * - Always sends `X-Vault-Request: true` and `X-Vault-Token`.
 * - Strictly canonicalizes every path segment (`mount`, `prefix`, `id`).
 * - Never logs response bodies or secrets.
 */
export async function createOpenBaoBackend({
  addr = process.env.OPENBAO_ADDR,
  token = process.env.OPENBAO_TOKEN,
  mount = process.env.OPENBAO_MOUNT || "secret",
  prefix = process.env.OPENBAO_PREFIX || "omos-vault",
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!token || typeof token !== "string") {
    throw httpError(500, "OpenBao backend requires OPENBAO_TOKEN");
  }
  if (typeof fetchImpl !== "function") {
    throw httpError(500, "OpenBao backend requires a fetch implementation");
  }

  const baseAddr = normalizeOpenBaoAddr(addr);
  const mountSeg = validateCanonicalId(String(mount).trim(), "mount");
  const prefixSegs = validatePathSegments(String(prefix).trim(), "prefix");
  const prefixPath = prefixSegs.join("/");

  function buildKvUrl(kind, id = null) {
    // kind is strictly "data" or "metadata"
    if (kind !== "data" && kind !== "metadata") {
      throw httpError(500, "Invalid KVv2 path kind");
    }
    const segments = ["v1", mountSeg, kind, ...prefixSegs];
    if (id !== null && id !== undefined) {
      segments.push(validateCanonicalId(id, "id"));
    }
    return `${baseAddr}/${segments.join("/")}`;
  }

  async function request(method, url, body = undefined, { allowStatuses = [] } = {}) {
    const headers = {
      "X-Vault-Request": "true",
      "X-Vault-Token": token,
      Accept: "application/json",
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    const res = await fetchImpl(url, init);
    if (!res.ok && !allowStatuses.includes(res.status)) {
      // Never include response body in errors to prevent secret leakage into logs.
      throw httpError(
        res.status === 404 ? 404 : res.status === 403 ? 403 : 502,
        `OpenBao request failed with HTTP ${res.status}`,
        "OPENBAO_ERROR",
      );
    }
    if (res.status === 204 || res.status === 404) {
      return { status: res.status, json: null };
    }
    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        throw httpError(502, "OpenBao returned non-JSON response", "OPENBAO_ERROR");
      }
    }
    return { status: res.status, json };
  }

  return {
    name: "openbao",
    mount: mountSeg,
    prefix: prefixPath,

    async status() {
      const healthUrl = `${baseAddr}/v1/sys/health`;
      const { status, json } = await request("GET", healthUrl, undefined, {
        allowStatuses: [429, 472, 473, 501, 503],
      });
      const sealed = Boolean(json?.sealed ?? status === 503);
      let handleCount = 0;
      if (!sealed) {
        try {
          const listUrl = `${buildKvUrl("metadata")}?list=true`;
          const listed = await request("GET", listUrl, undefined, { allowStatuses: [404] });
          const keys = Array.isArray(listed.json?.data?.keys) ? listed.json.data.keys : [];
          handleCount = keys.filter((k) => typeof k === "string" && !k.endsWith("/")).length;
        } catch {
          handleCount = 0;
        }
      }
      return {
        backend: "openbao",
        sealed,
        handleCount,
      };
    },

    async listHandles({ site, namespace } = {}) {
      const filterSite = site ? normalizeSite(site) : null;
      const filterNamespace = namespace ? validateNamespace(namespace) : null;
      const listUrl = `${buildKvUrl("metadata")}?list=true`;
      const listed = await request("GET", listUrl, undefined, { allowStatuses: [404] });
      const keys = Array.isArray(listed.json?.data?.keys) ? listed.json.data.keys : [];
      const handles = [];

      for (const rawKey of keys) {
        if (typeof rawKey !== "string" || rawKey.endsWith("/")) continue;
        let validId;
        try {
          validId = validateCanonicalId(rawKey, "id");
        } catch {
          continue;
        }
        const metaUrl = buildKvUrl("metadata", validId);
        const { status, json } = await request("GET", metaUrl, undefined, { allowStatuses: [404] });
        if (status === 404 || !json?.data) continue;
        const handle = metaFromCustomMetadata(validId, json.data.custom_metadata || {});
        if (filterSite && handle.site !== filterSite) continue;
        if (filterNamespace && handle.namespace !== filterNamespace) continue;
        handles.push(handle);
      }

      handles.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return handles;
    },

    async getHandle(id) {
      const validId = validateCanonicalId(id, "id");
      const metaUrl = buildKvUrl("metadata", validId);
      const { status, json } = await request("GET", metaUrl, undefined, { allowStatuses: [404] });
      if (status === 404 || !json?.data) return null;
      return metaFromCustomMetadata(validId, json.data.custom_metadata || {});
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
      const validId = validateCanonicalId(id, "id");
      const normSite = normalizeSite(site);
      const validPolicy = validatePolicy(policy);
      const validNamespace = validateNamespace(namespace);
      if (typeof username !== "string") {
        throw httpError(400, "username must be a string", "INVALID_INPUT");
      }
      if (typeof password !== "string" || password.length === 0) {
        throw httpError(400, "password must be a non-empty string", "INVALID_INPUT");
      }

      const metaUrl = buildKvUrl("metadata", validId);
      const existingMetaRes = await request("GET", metaUrl, undefined, { allowStatuses: [404] });
      if (existingMetaRes.status !== 404 && existingMetaRes.json?.data) {
        const existingHandle = metaFromCustomMetadata(validId, existingMetaRes.json.data.custom_metadata || {});
        if (existingHandle.namespace !== validNamespace) {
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

      const updatedAt = new Date().toISOString();
      const dataUrl = buildKvUrl("data", validId);
      await request("POST", dataUrl, {
        data: {
          site: normSite,
          username,
          password,
          totp: normalizedTotp,
          policy: validPolicy,
          namespace: validNamespace,
          updatedAt,
        },
      });

      await request("POST", metaUrl, {
        custom_metadata: {
          id: validId,
          site: normSite,
          username,
          hasTotp: String(Boolean(normalizedTotp)),
          policy: validPolicy,
          namespace: validNamespace,
          updatedAt,
        },
      });

      return {
        id: validId,
        site: normSite,
        username,
        hasTotp: Boolean(normalizedTotp),
        policy: validPolicy,
        namespace: validNamespace,
        updatedAt,
      };
    },

    async getDecrypted(id) {
      const validId = validateCanonicalId(id, "id");
      const dataUrl = buildKvUrl("data", validId);
      const { status, json } = await request("GET", dataUrl, undefined, { allowStatuses: [404] });
      if (status === 404 || !json?.data?.data) return null;
      const secretData = json.data.data;
      const normSite = normalizeSite(secretData.site);
      const passwordBuf = Buffer.from(String(secretData.password || ""), "utf8");
      const totpBuf = secretData.totp
        ? Buffer.from(
            typeof secretData.totp === "string"
              ? secretData.totp
              : JSON.stringify(secretData.totp),
            "utf8",
          )
        : null;
      return createDecryptedSecret({
        id: validId,
        site: normSite,
        username: String(secretData.username || ""),
        passwordBuf,
        totpBuf,
        policy:
          secretData.policy === "auto_fill_exact_domain"
            ? "auto_fill_exact_domain"
            : "require_approval",
        namespace: secretData.namespace || DEFAULT_NAMESPACE,
      });
    },

    async deleteSecret(id) {
      const validId = validateCanonicalId(id, "id");
      const metaUrl = buildKvUrl("metadata", validId);
      const { status } = await request("DELETE", metaUrl, undefined, { allowStatuses: [404] });
      return { deleted: status !== 404, id: validId };
    },

    async close() {
      // Stateless HTTP client; nothing to close.
    },
  };
}
