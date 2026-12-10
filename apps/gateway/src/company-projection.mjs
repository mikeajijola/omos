import { randomUUID } from "node:crypto";
import { Artifacts } from "./artifacts.mjs";
import { sha } from "./compiler.mjs";

export function companyOperation(client, input, signal) {
  return client
    .call(
      "company_workspace",
      {
        version: "omos.company/v1",
        operation: randomUUID(),
        expires_ms: Date.now() + 120000,
        ...input,
      },
      signal,
    )
    .then((result) => {
      if (result.isError) {
        const detail = JSON.parse(result.content[0].text);
        throw Object.assign(Error("Company operation unavailable"), {
          code: detail.error,
          ...(detail.failure_stage === "before_signed_dispatch" &&
          /^[A-Za-z0-9_]{1,48}$/.test(detail.failure_code ?? "")
            ? {
                failure_stage: detail.failure_stage,
                failure_code: detail.failure_code,
              }
            : {}),
          ...(typeof detail.operation === "string" &&
          /^[A-Za-z0-9_-]{1,128}$/.test(detail.operation)
            ? { operation: detail.operation }
            : {}),
          ...(typeof detail.request_hash === "string" &&
          /^[a-f0-9]{64}$/.test(detail.request_hash)
            ? { request_hash: detail.request_hash }
            : {}),
        });
      }
      return JSON.parse(result.content[0].text);
    });
}

export function createCompanyProjection({
  client,
  cacheRoot,
  allowPrivatePreviews = true,
}) {
  let view = null,
    selectedView = null;
  const lifetime = new AbortController();
  let operationSignal = lifetime.signal;
  const call = (input) => companyOperation(client, input, operationSignal);
  const boot = async () => {
    const response = await client.call("company_context", {}, operationSignal);
    if (response.isError) throw Error("Company identity unavailable");
    return JSON.parse(response.content[0].text).company;
  };
  const native = {
    async request(method, input = {}) {
      if (method === "snapshot" && input.action === "fossil.status")
        return { trunk_revision: (await boot()).revision };
      if (method === "ui.current") {
        const saved = (await boot()).revision;
        const selected = view ? await call({ action: "status", view }) : null;
        return {
          saved_revision: saved,
          revision: selected?.revision ?? saved,
          task: selected && !selected.publication ? selected.contract.id : null,
        };
      }
      if (method === "ui.inspect") {
        const files = [];
        let offset = 0,
          total = null,
          bytes = 0;
        for (let pages = 0; pages < 20000; pages++) {
          const page = await call({
            version: "omos.company/v2",
            action: "export_scope",
            path: "ui/",
            revision: input.revision,
            ...(view ? { view } : {}),
            offset,
          });
          if (
            page.revision !== input.revision ||
            !Array.isArray(page.files) ||
            !Number.isSafeInteger(page.total) ||
            page.total > 20000 ||
            (total !== null && total !== page.total)
          )
            throw Error("Company UI inventory changed");
          total = page.total;
          for (const file of page.files)
            if (file.path.startsWith("ui/")) {
              if (
                file.bytes > 1024 * 1024 ||
                (bytes += file.bytes) > 8 * 1024 * 1024
              )
                throw Error("Company UI exceeds compiler limits");
              files.push(file);
            }
          if (page.next_offset === null) {
            if (!files.length)
              throw Object.assign(
                Error("The company has no authorised workspace UI"),
                { code: "UiNotInstalled" },
              );
            return {
              workspace: client.identity.workspace,
              revision: input.revision,
              files,
            };
          }
          if (
            !Number.isSafeInteger(page.next_offset) ||
            page.next_offset <= offset ||
            page.next_offset > total
          )
            throw Error("Invalid company UI inventory cursor");
          offset = page.next_offset;
        }
        throw Error("Company UI inventory page budget reached");
      }
      if (method === "ui.read") {
        if (!input.path.startsWith("ui/"))
          throw Error("Company UI path denied");
        const page = await call({
          version: "omos.company/v2",
          action: "export_scope",
          ...(view ? { view } : {}),
          revision: input.revision,
          path: input.path,
          offset: input.offset,
          limit: 16384,
        });
        if (
          page.exists === false ||
          page.revision !== input.revision ||
          page.path !== input.path
        )
          throw Error("Company UI source unavailable");
        return {
          ...page,
          content: Buffer.from(page.content, page.encoding).toString("base64"),
          encoding: "base64",
        };
      }
      if (method === "ui.history") return { versions: [] };
      throw Error("Company projection operation unsupported");
    },
  };
  const artifacts = new Artifacts({ native, cacheRoot });
  // The enclosing authenticated subscription schedules refreshes after checking
  // live authority; the personal application's anonymous poller is not used.
  return {
    artifacts,
    async start() {
      operationSignal = AbortSignal.any([
        lifetime.signal,
        AbortSignal.timeout(120000),
      ]);
      try {
        await artifacts.start({ install: false });
        artifacts.stop();
      } finally {
        operationSignal = lifetime.signal;
      }
    },
    selectedView() {
      return selectedView;
    },
    select(id) {
      selectedView = id;
      view = allowPrivatePreviews ? id : null;
      artifacts.checkedSource = "";
    },
    stop() {
      lifetime.abort(Error("Company projection stopped"));
      artifacts.stop();
    },
  };
}

export async function companyConversation(client, view, signal) {
  const chunks = [];
  let offset = 0,
    revision,
    expected,
    bytes;
  for (;;) {
    const response = await companyOperation(
      client,
      {
        action: "status",
        entity: "omos_company_conversation",
        view,
        ...(revision ? { revision } : {}),
        offset,
        limit: 16384,
      },
      signal,
    );
    const page = response.conversation;
    if (
      response.view !== view ||
      page.offset !== offset ||
      page.encoding !== "base64" ||
      !Number.isSafeInteger(page.bytes) ||
      page.bytes > 16 * 1024 * 1024 ||
      (revision && response.revision !== revision) ||
      (expected && (page.sha256 !== expected || page.bytes !== bytes))
    )
      throw Error("Company conversation changed during retrieval");
    revision = response.revision;
    expected = page.sha256;
    bytes = page.bytes;
    const content = Buffer.from(page.content, "base64");
    if (content.length > 16384 || content.length > bytes - offset)
      throw Error("Invalid company conversation page");
    chunks.push(content);
    if (page.next_offset === null) break;
    if (page.next_offset !== offset + content.length || !content.length)
      throw Error("Invalid company conversation cursor");
    offset = page.next_offset;
  }
  const content = Buffer.concat(chunks);
  if (content.length !== bytes || sha(content) !== expected)
    throw Error("Company conversation failed its content check");
  return JSON.parse(content.toString("utf8"));
}
