// Authentication and projection over signed company clients. Task state and
// authority stay in the native service; cookies contain no workspace records.
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

const cookieName = "omos_company_session";
const identity = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const hex = (value) =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const failure = (status, code) =>
  Object.assign(new Error(code), { status, code });

function send(response, status, data) {
  if (response.destroyed) return;
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(data));
}

async function body(request, limit) {
  if (
    request.headers["content-type"]?.split(";")[0].trim() !==
      "application/json" ||
    request.headers["content-encoding"]
  )
    throw failure(415, "JsonRequestRequired");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) throw failure(413, "CompanyRequestTooLarge");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw failure(400, "InvalidCompanyRequest");
  }
}

function result(value) {
  if (value?.isError) {
    let detail;
    try {
      detail = JSON.parse(value.content[0].text);
    } catch {}
    const error = failure(
      409,
      /^[A-Z][A-Za-z0-9]{0,95}$/.test(detail?.error)
        ? detail.error
        : "CompanyOperationUnavailable",
    );
    if (identity(detail?.operation)) error.operation = detail.operation;
    if (hex(detail?.request_hash)) error.request_hash = detail.request_hash;
    throw error;
  }
  try {
    return JSON.parse(value.content[0].text);
  } catch {
    throw failure(502, "InvalidCompanyResponse");
  }
}

export function createCompanyBridge({
  origin,
  key,
  principals,
  createClient,
  now = Date.now,
  sessionMs = 8 * 60 * 60 * 1000,
}) {
  const publicOrigin = new URL(origin);
  if (
    publicOrigin.origin !== origin ||
    publicOrigin.username ||
    publicOrigin.password ||
    (publicOrigin.protocol !== "https:" &&
      !(
        publicOrigin.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(publicOrigin.hostname)
      )) ||
    !Buffer.isBuffer(key) ||
    key.length !== 32 ||
    typeof createClient !== "function" ||
    !Array.isArray(principals) ||
    !principals.length ||
    principals.length > 64 ||
    !Number.isSafeInteger(sessionMs) ||
    sessionMs < 60000 ||
    sessionMs > 86400000
  )
    throw Error("InvalidCompanyBridgeConfiguration");
  const signingKey = Buffer.from(key),
    subjects = new Map(),
    clients = new Map(),
    inFlight = new Map(),
    controllers = new Set();
  let active = 0,
    closed = false;
  for (const principal of principals) {
    if (
      !principal ||
      !identity(principal.id) ||
      typeof principal.label !== "string" ||
      !principal.label.length ||
      principal.label.length > 128 ||
      !hex(principal.token_sha256) ||
      subjects.has(principal.id) ||
      [...subjects.values()].some(
        (existing) => existing.token_sha256 === principal.token_sha256,
      )
    )
      throw Error("InvalidCompanyBridgePrincipal");
    subjects.set(principal.id, Object.freeze(structuredClone(principal)));
  }
  const mac = (value) =>
    createHmac("sha256", signingKey).update(value).digest("hex");
  const csrf = (value) =>
    mac("csrf:" + value.nonce + ":" + value.id + ":" + value.expires_ms);
  const client = async (principal) => {
    if (!clients.has(principal.id))
      clients.set(
        principal.id,
        Promise.resolve()
          .then(() => createClient(principal))
          .then((selected) => {
            if (
              selected?.identity?.actor !== principal.id ||
              !hex(selected.identity.workspace) ||
              !identity(selected.identity.grant) ||
              !hex(selected.identity.issuer) ||
              !Number.isSafeInteger(selected.identity.epoch) ||
              selected.identity.epoch < 1 ||
              typeof selected.call !== "function" ||
              typeof selected.close !== "function" ||
              (selected.presentation &&
                (["workspace", "actor", "issuer", "epoch"].some(
                  (field) =>
                    selected.presentation.identity?.[field] !==
                    selected.identity[field],
                ) ||
                  !identity(selected.presentation.identity?.grant) ||
                  typeof selected.presentation.call !== "function" ||
                  typeof selected.presentation.close !== "function"))
            ) {
              selected?.close?.();
              throw Error("CompanyPrincipalBindingChanged");
            }
            return selected;
          })
          .catch((error) => {
            clients.delete(principal.id);
            throw error;
          }),
      );
    return clients.get(principal.id);
  };
  const binding = (selected) =>
    hash(
      JSON.stringify([
        selected.identity,
        selected.presentation?.identity ?? null,
      ]),
    );
  const status = async (selected, signal) =>
    result(
      await selected.call(
        "company_workspace",
        {
          version: "omos.company/v1",
          action: "status",
          operation: randomUUID(),
          expires_ms: now() + 120000,
        },
        signal,
      ),
    );
  const publicState = (principal, selected, checked, session) => {
    if (
      checked.actor !== principal.id ||
      checked.grant !== selected.identity.grant ||
      checked.workspace !== selected.identity.workspace
    )
      throw failure(403, "CompanyPrincipalBindingChanged");
    return {
      principal: {
        id: principal.id,
        label: principal.label,
        workspace: checked.workspace,
        actor: checked.actor,
        grant: checked.grant,
      },
      permissions: {
        actions: checked.actions,
        paths: checked.paths,
        expires_ms: checked.expires_ms,
      },
      csrf: csrf(session),
      expires_ms: session.expires_ms,
    };
  };
  const authenticate = async (request) => {
    const cookies = request.headers.cookie ?? "";
    if (cookies.length > 8192) throw failure(401, "CompanySignInRequired");
    const value = cookies
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(cookieName + "="))
      ?.slice(cookieName.length + 1);
    if (!value || value.length > 2048)
      throw failure(401, "CompanySignInRequired");
    const parts = value.split(".");
    if (
      parts.length !== 2 ||
      !hex(parts[1]) ||
      !timingSafeEqual(
        Buffer.from(parts[1], "hex"),
        Buffer.from(mac(parts[0]), "hex"),
      )
    )
      throw failure(401, "CompanySignInRequired");
    let session;
    try {
      session = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    } catch {
      throw failure(401, "CompanySignInRequired");
    }
    if (
      !session ||
      session.version !== 1 ||
      !identity(session.id) ||
      !hex(session.nonce) ||
      !hex(session.binding) ||
      !Number.isSafeInteger(session.issued_ms) ||
      !Number.isSafeInteger(session.expires_ms) ||
      session.issued_ms > now() + 60000 ||
      session.expires_ms <= now() ||
      session.expires_ms - session.issued_ms !== sessionMs
    )
      throw failure(401, "CompanySignInRequired");
    const principal = subjects.get(session.id);
    if (!principal) throw failure(401, "CompanySignInRequired");
    const selected = await client(principal);
    if (binding(selected) !== session.binding)
      throw failure(401, "CompanySignInRequired");
    return { principal, selected, session };
  };
  return Object.freeze({
    origin,
    async authorize(request, signal) {
      if (closed) throw failure(503, "CompanyBridgeClosed");
      if (request.headers.origin && request.headers.origin !== origin)
        throw failure(403, "CompanyOriginDenied");
      const authenticated = await authenticate(request);
      if (
        request.method !== "GET" &&
        request.method !== "HEAD" &&
        (request.headers.origin !== origin ||
          request.headers["x-omos-csrf"] !== csrf(authenticated.session))
      )
        throw failure(403, "CompanyCsrfDenied");
      const checked = await status(authenticated.selected, signal);
      let presentation;
      if (authenticated.selected.presentation) {
        const client = authenticated.selected.presentation;
        const checked = await status(client, signal);
        if (
          ["workspace", "actor", "grant"].some(
            (field) => checked[field] !== client.identity[field],
          )
        )
          throw failure(403, "CompanyPrincipalBindingChanged");
        presentation = {
          client,
          permissions: {
            actions: checked.actions,
            paths: checked.paths,
            expires_ms: checked.expires_ms,
          },
        };
      }
      return {
        ...publicState(
          authenticated.principal,
          authenticated.selected,
          checked,
          authenticated.session,
        ),
        client: authenticated.selected,
        presentation,
      };
    },
    async handle(request, response) {
      const url = new URL(request.url, origin);
      if (!url.pathname.startsWith("/api/company/")) return false;
      const controller = new AbortController(),
        abort = () => controller.abort(new Error("CompanyClientDisconnected"));
      const ended = () => {
        if (!response.writableEnded) abort();
      };
      request.once("aborted", abort);
      response.once("close", ended);
      const timer = setTimeout(() => {
        abort();
        request.destroy();
      }, 35000);
      let principalId,
        admitted = false;
      controllers.add(controller);
      try {
        if (closed) throw failure(503, "CompanyBridgeClosed");
        if (request.headers.origin && request.headers.origin !== origin)
          throw failure(403, "CompanyOriginDenied");
        if (request.method === "POST" && request.headers.origin !== origin)
          throw failure(403, "CompanyOriginDenied");
        if (
          url.pathname === "/api/company/login" &&
          request.method === "POST"
        ) {
          const input = await body(request, 16384);
          if (
            typeof input?.token !== "string" ||
            !/^[A-Za-z0-9_-]{43,128}$/.test(input.token) ||
            Object.keys(input).some((field) => field !== "token")
          )
            throw failure(401, "CompanySignInRequired");
          const digest = Buffer.from(hash(input.token), "hex");
          let principal;
          for (const candidate of subjects.values())
            if (
              timingSafeEqual(
                digest,
                Buffer.from(candidate.token_sha256, "hex"),
              )
            )
              principal = candidate;
          if (!principal) throw failure(401, "CompanySignInRequired");
          principalId = principal.id;
          if (active >= 32 || (inFlight.get(principalId) ?? 0) >= 8)
            throw failure(429, "CompanyBridgeBusy");
          active++;
          admitted = true;
          inFlight.set(principalId, (inFlight.get(principalId) ?? 0) + 1);
          const selected = await client(principal),
            checked = await status(selected, controller.signal);
          const issued = now();
          const session = {
            version: 1,
            id: principal.id,
            binding: binding(selected),
            nonce: randomBytes(32).toString("hex"),
            issued_ms: issued,
            expires_ms: issued + sessionMs,
          };
          const encoded = Buffer.from(JSON.stringify(session)).toString(
            "base64url",
          );
          const state = publicState(principal, selected, checked, session);
          response.setHeader(
            "set-cookie",
            `${cookieName}=${encoded}.${mac(encoded)}; Path=/; HttpOnly; SameSite=Strict${publicOrigin.protocol === "https:" ? "; Secure" : ""}`,
          );
          send(response, 200, state);
          return true;
        }
        const { principal, selected, session } = await authenticate(request);
        principalId = principal.id;
        if (active >= 32 || (inFlight.get(principalId) ?? 0) >= 8)
          throw failure(429, "CompanyBridgeBusy");
        active++;
        admitted = true;
        inFlight.set(principalId, (inFlight.get(principalId) ?? 0) + 1);
        if (
          request.method === "POST" &&
          (typeof request.headers["x-omos-csrf"] !== "string" ||
            request.headers["x-omos-csrf"] !== csrf(session))
        )
          throw failure(403, "CompanyCsrfDenied");
        if (url.pathname === "/api/company/session" && request.method === "GET")
          send(
            response,
            200,
            publicState(
              principal,
              selected,
              await status(selected, controller.signal),
              session,
            ),
          );
        else if (
          url.pathname === "/api/company/logout" &&
          request.method === "POST"
        ) {
          response.setHeader(
            "set-cookie",
            `${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${publicOrigin.protocol === "https:" ? "; Secure" : ""}`,
          );
          send(response, 200, { signed_out: true });
        } else if (
          url.pathname === "/api/company/request" &&
          request.method === "POST"
        ) {
          const input = await body(request, 1024 * 1024);
          if (
            !input ||
            typeof input !== "object" ||
            Array.isArray(input) ||
            [
              "workspace",
              "actor",
              "grant",
              "__proto__",
              "constructor",
              "prototype",
            ].some((field) => Object.hasOwn(input, field))
          )
            throw failure(400, "CompanyIdentityIsHostOwned");
          const data = result(
            await selected.call("company_workspace", input, controller.signal),
          );
          send(response, 200, {
            workspace: selected.identity.workspace,
            actor: principal.id,
            grant: selected.identity.grant,
            data,
          });
        } else send(response, 404, { error: "CompanyRouteNotFound" });
      } catch (error) {
        send(
          response,
          Number.isInteger(error.status) &&
            error.status >= 400 &&
            error.status <= 599
            ? error.status
            : 503,
          {
            error:
              typeof error.code === "string" &&
              /^[A-Z][A-Za-z0-9]{0,95}$/.test(error.code)
                ? error.code
                : "CompanyServiceUnavailable",
            ...(error.operation ? { operation: error.operation } : {}),
            ...(error.request_hash ? { request_hash: error.request_hash } : {}),
          },
        );
      } finally {
        if (admitted) {
          inFlight.set(principalId, inFlight.get(principalId) - 1);
          active--;
        }
        controllers.delete(controller);
        clearTimeout(timer);
        request.removeListener("aborted", abort);
        response.removeListener("close", ended);
      }
      return true;
    },
    async close() {
      closed = true;
      for (const controller of controllers)
        controller.abort(new Error("CompanyBridgeClosed"));
      await Promise.all(
        [...clients.values()].map(async (pending) => {
          try {
            (await pending).close();
          } catch {}
        }),
      );
      signingKey.fill(0);
    },
  });
}
