import http from "node:http";
import https from "node:https";
import { NEO_SERVICE_NAME_RE, httpError, resolveNeoMcpUrl, wipeBuffer } from "./crypto.mjs";

const DEFAULT_NEO_MCP_URL = "http://neo:9010/mcp";

/**
 * Node's built-in undici `fetch` ignores/overwrites custom `Host` headers.
 * BrowserOS Neo enforces localhost Host checks (matching neo-mcp-proxy.mjs),
 * so our default production transport uses `node:http` / `node:https` directly
 * while preserving a standard Fetch-compatible interface for injected `fetchImpl` in tests.
 */
function nodeHttpFetch(urlStr, { method = "POST", headers = {}, body = undefined, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === "https:" ? https : http;
    const bodyBuf =
      body === undefined || body === null
        ? null
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(String(body), "utf8");

    const reqHeaders = { ...headers };
    if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-length")) {
      reqHeaders["content-length"] = String(bodyBuf.length);
    }

    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const responseText = Buffer.concat(chunks).toString("utf8");
          const lowerHeaders = new Map();
          for (const [k, v] of Object.entries(res.headers || {})) {
            lowerHeaders.set(k.toLowerCase(), Array.isArray(v) ? v.join(", ") : String(v));
          }
          resolve({
            ok: (res.statusCode || 500) >= 200 && (res.statusCode || 500) < 300,
            status: res.statusCode || 502,
            headers: {
              get(name) {
                return lowerHeaders.get(String(name).toLowerCase()) ?? null;
              },
            },
            async text() {
              return responseText;
            },
            async json() {
              return JSON.parse(responseText || "{}");
            },
          });
        });
      },
    );

    let wiped = false;
    const wipeBody = () => {
      if (wiped) return;
      wiped = true;
      if (bodyBuf && !Buffer.isBuffer(body)) wipeBuffer(bodyBuf);
    };

    req.on("timeout", () => {
      wipeBody();
      req.destroy(httpError(504, "BrowserOS Neo MCP request timed out", "NEO_TIMEOUT"));
    });
    req.on("error", (err) => {
      wipeBody();
      reject(httpError(502, `BrowserOS Neo MCP connection failed: ${err.message}`, "NEO_UNREACHABLE"));
    });
    req.on("close", wipeBody);

    if (bodyBuf) {
      req.end(bodyBuf, wipeBody);
    } else {
      req.end();
    }
  });
}

export function defaultHostHeaderForUrl(urlStr) {
  const parsed = new URL(urlStr);
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const firstLabel = parsed.hostname.split(".")[0];
  const host = NEO_SERVICE_NAME_RE.test(firstLabel) ? "localhost" : parsed.hostname;
  return `${host}:${port}`;
}

function parseMcpResponseBody(text, contentType = "") {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;

  // Handle Streamable HTTP SSE format (`event: message\ndata: {...}\n\n`).
  if (contentType.toLowerCase().includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    const lines = trimmed.split(/\r?\n/);
    let lastJson = null;
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        lastJson = JSON.parse(payload);
      } catch {
        // ignore non-JSON SSE keepalive/status line
      }
    }
    return lastJson;
  }

  return JSON.parse(trimmed);
}

/**
 * Direct out-of-band BrowserOS Neo autofill client.
 * Speaks MCP Streamable HTTP directly to `NEO_MCP_URL` (default `http://neo:9010/mcp`)
 * with `Host: localhost:9010`, invoking `credentials({ action: "fill", ... })` and optional
 * `act({ kind: "fill", sensitive: true, ... })` for TOTP/SMS OTP fields.
 *
 * NEVER logs or returns passwords, TOTP seeds, or OTP codes.
 */
export function createNeoAutofill({
  mcpUrl = process.env.NEO_MCP_URL || DEFAULT_NEO_MCP_URL,
  hostHeader = process.env.NEO_HOST_HEADER || defaultHostHeaderForUrl(mcpUrl),
  neoNamespace = process.env.VAULT_NEO_NAMESPACE || process.env.OMOS_SURFACES_NAMESPACE || process.env.OMOS_SANDBOX_NAMESPACE || null,
  fetchImpl = null,
} = {}) {
  const transport = typeof fetchImpl === "function" ? fetchImpl : nodeHttpFetch;
  let nextRpcId = 1;

  async function rpcCall({
    method,
    params,
    sessionId = null,
    isNotification = false,
    targetUrl = mcpUrl,
    targetHostHeader = hostHeader,
  }) {
    const headers = {
      Host: targetHostHeader,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (sessionId) {
      headers["mcp-session-id"] = sessionId;
    }

    const payloadObj = isNotification
      ? { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }
      : { jsonrpc: "2.0", id: nextRpcId++, method, ...(params !== undefined ? { params } : {}) };

    const bodyStr = JSON.stringify(payloadObj);
    const res = await transport(targetUrl, {
      method: "POST",
      headers,
      body: bodyStr,
    });

    if (isNotification) {
      return { sessionId: res.headers?.get?.("mcp-session-id") || sessionId, result: null };
    }

    if (!res.ok) {
      throw httpError(502, `BrowserOS Neo MCP call failed with HTTP ${res.status}`, "NEO_RPC_ERROR");
    }

    const returnedSessionId = res.headers?.get?.("mcp-session-id") || sessionId;
    const contentType = res.headers?.get?.("content-type") || "";
    const text = typeof res.text === "function" ? await res.text() : JSON.stringify(await res.json());
    const parsed = parseMcpResponseBody(text, contentType);

    if (parsed?.error) {
      throw httpError(
        502,
        `BrowserOS Neo MCP error (${parsed.error.code ?? "unknown"}): ${parsed.error.message || "tool call failed"}`,
        "NEO_RPC_ERROR",
      );
    }

    return {
      sessionId: returnedSessionId,
      result: parsed?.result ?? parsed,
    };
  }

  async function ensureSession({ targetUrl = mcpUrl, targetHostHeader = hostHeader } = {}) {
    const init = await rpcCall({
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "omos-vault-broker", version: "1.0.0" },
      },
      targetUrl,
      targetHostHeader,
    });
    if (init.sessionId) {
      try {
        await rpcCall({
          method: "notifications/initialized",
          sessionId: init.sessionId,
          isNotification: true,
          targetUrl,
          targetHostHeader,
        });
      } catch {
        // Non-fatal if stateless Neo endpoint ignores notifications/initialized
      }
    }
    return init.sessionId;
  }

  function extractToolOutcome(rpcResult, toolName) {
    if (!rpcResult) return {};
    if (rpcResult.isError) {
      const errMsg = rpcResult.structuredContent?.error?.message || `Neo ${toolName} returned an error`;
      throw httpError(502, errMsg, "NEO_TOOL_ERROR");
    }
    if (rpcResult.structuredContent && typeof rpcResult.structuredContent === "object") {
      if (rpcResult.structuredContent.status === "error") {
        throw httpError(
          502,
          rpcResult.structuredContent.error?.message || `Neo ${toolName} failed`,
          "NEO_TOOL_ERROR",
        );
      }
      return rpcResult.structuredContent;
    }
    if (Array.isArray(rpcResult.content)) {
      for (const item of rpcResult.content) {
        if (item?.type === "text" && typeof item.text === "string") {
          try {
            const parsed = JSON.parse(item.text);
            if (parsed && typeof parsed === "object") return parsed;
          } catch {
            // plain text summary
          }
        }
      }
    }
    return {};
  }

  return {
    mcpUrl,
    hostHeader,

    /**
     * Out-of-band autofill into a BrowserOS Neo tab.
     * Returns ONLY non-sensitive confirmation metadata (never password/OTP values).
     */
    async fillLogin({
      page,
      username = "",
      password,
      otpRef = null,
      otpCode = null,
      session = null,
      neoServiceName = null,
    } = {}) {
      if (!Number.isInteger(page) || page < 1) {
        throw httpError(400, "A valid positive integer BrowserOS Neo page id is required for autofill", "INVALID_PAGE");
      }
      if (typeof password !== "string" || password.length === 0) {
        throw httpError(400, "Cannot autofill empty password", "INVALID_CREDENTIAL");
      }

      const resolvedUrl = neoServiceName ? resolveNeoMcpUrl(neoServiceName, neoNamespace) : null;
      const targetUrl = resolvedUrl || mcpUrl;
      const targetHostHeader = resolvedUrl ? defaultHostHeaderForUrl(resolvedUrl) : hostHeader;

      const mcpSessionId = await ensureSession({ targetUrl, targetHostHeader });
      const credArgs = {
        action: "fill",
        page,
        username: String(username ?? ""),
        password,
      };
      if (session) credArgs.session = session;

      const credCall = await rpcCall({
        method: "tools/call",
        sessionId: mcpSessionId,
        params: {
          name: "credentials",
          arguments: credArgs,
        },
        targetUrl,
        targetHostHeader,
      });
      const credOutcome = extractToolOutcome(credCall.result, "credentials");
      const filledFields = Array.isArray(credOutcome.filledFields)
        ? [...credOutcome.filledFields]
        : ["username", "password"];

      let usedOtp = false;
      if (otpRef && otpCode) {
        const actArgs = {
          kind: "fill",
          page,
          ref: String(otpRef),
          value: String(otpCode),
          sensitive: true,
          diff: "summary",
        };
        if (session) actArgs.session = session;

        const otpCall = await rpcCall({
          method: "tools/call",
          sessionId: mcpSessionId,
          params: {
            name: "act",
            arguments: actArgs,
          },
          targetUrl,
          targetHostHeader,
        });
        extractToolOutcome(otpCall.result, "act");
        usedOtp = true;
        if (!filledFields.includes("otp")) {
          filledFields.push("otp");
        }
      }

      return {
        status: "filled",
        page,
        filledFields,
        usedOtp,
        ...(credOutcome.origin ? { origin: String(credOutcome.origin) } : {}),
      };
    },
  };
}
