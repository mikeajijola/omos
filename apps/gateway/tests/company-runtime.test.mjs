import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { NativeClient } from "../src/gateway/native-client.mjs";
import { templateFiles } from "../src/compiler.mjs";
import { createCompanyApplication } from "../src/company-application.mjs";
import { loadCompanyBridge } from "../src/company-config.mjs";

const binary = process.env.FX_UI_NATIVE_BINARY;
const exec = promisify(execFile);
test(
  "company browser bridge uses native signed authority, isolates chats and enforces live revocation",
  { skip: !binary, timeout: 600000 },
  async (t) => {
    const home = await fs.mkdtemp(
      path.join(os.tmpdir(), "omos-company-browser-"),
    );
    const project = path.join(home, "project");
    await fs.mkdir(project);
    const env = {
      ...process.env,
      HOME: home,
      FX_DISABLE_KEYCHAIN: "1",
      FX_SKIP_ONBOARDING: "1",
      FX_SOUND: "0",
      FX_AUTO_UPGRADE: "0",
      FX_CONTRACT_REVIEW: "1",
    };
    for (const key of [
      "AI_GATEWAY_API_KEY",
      "GEMINI_API_KEY",
      "VERCEL_OIDC_TOKEN",
      "FX_PROVIDER",
      "FX_MODEL",
      "FX_REVIEW_MODEL",
      "OMOS_FOSSIL_BIN",
    ])
      delete env[key];
    let child, bridge, server, application;
    t.after(async () => {
      await bridge?.close();
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      if (child?.exitCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill();
        await exited;
      }
      await fs.rm(home, { recursive: true, force: true });
    });
    const run = async (args) =>
      JSON.parse(
        (
          await exec(binary, args, {
            cwd: project,
            env,
            timeout: 60000,
            maxBuffer: 4 * 1024 * 1024,
          })
        ).stdout,
      );
    await run(["fossil", "ensure", "--json"]);
    const owner = new NativeClient({ binary, project, env });
    try {
      await owner.request("initialize");
      const status = await owner.request("snapshot", {
        action: "fossil.status",
      });
      await owner.request(
        "ui.install",
        { revision: status.trunk_revision, files: await templateFiles() },
        { timeout: 60000 },
      );
    } finally {
      await owner.close();
    }
    const adminFile = path.join(home, "admin.json");
    const admin = async (input) => {
      await fs.writeFile(
        adminFile,
        JSON.stringify({ version: "omos.company-admin/v1", ...input }),
      );
      return (await run(["fossil", "company", adminFile, "--json"])).model_data;
    };
    let revision = (await admin({ action: "initialize" })).revision;
    const actions = [
      "create_view",
      "status",
      "discover",
      "read",
      "checkpoint",
      "execution",
      "execute_task",
      "export_scope",
    ];
    const publicKeys = new Map();
    for (const actor of ["alice", "bob"]) {
      const key = await run(["fossil", "company-key", actor, "--json"]);
      publicKeys.set(actor, (key.model_data ?? key).public_key);
      revision = (
        await admin({
          action: "grant",
          revision,
          grant: {
            id: actor,
            actor,
            public_key: (key.model_data ?? key).public_key,
            paths: actor === "alice" ? ["documents/", "ui/"] : ["documents/"],
            actions,
            expires_ms: Date.now() + 3600000,
          },
        })
      ).revision;
    }
    revision = (
      await admin({
        action: "grant",
        revision,
        grant: {
          id: "bob-presentation",
          actor: "bob",
          public_key: publicKeys.get("bob"),
          paths: ["ui/"],
          actions: ["status", "export_scope"],
          expires_ms: Date.now() + 3600000,
        },
      })
    ).revision;
    child = spawn(binary, ["fossil", "serve", "0", "--write", "--json"], {
      cwd: project,
      env: { ...env, OMOS_WORKSPACE_TOKEN: randomBytes(32).toString("hex") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (bytes) => {
      stderr += bytes;
    });
    const ready = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(
        () => reject(Error("Company service startup timed out")),
        15000,
      );
      child.once("exit", () => {
        clearTimeout(timer);
        reject(Error(stderr));
      });
      child.stdout.on("data", (bytes) => {
        output += bytes;
        if (output.includes("\n")) {
          clearTimeout(timer);
          resolve(JSON.parse(output.split("\n")[0]));
        }
      });
    });
    const endpoint = `http://127.0.0.1:${ready.port}`;
    const boot = await (await fetch(endpoint + "/v1/company")).json();
    assert.equal(boot.features.owned_views, true);
    const tokens = {},
      principals = [];
    for (const id of ["alice", "bob"]) {
      tokens[id] = randomBytes(32).toString("base64url");
      const file = path.join(home, id + ".json");
      await fs.writeFile(
        file,
        JSON.stringify({
          version: "omos.company-mcp/v1",
          endpoint,
          workspace: boot.workspace,
          actor: id,
          grant: id,
          key_handle: id,
          issuer: boot.issuer,
          epoch: boot.epoch,
          actions,
        }),
        { mode: 0o600 },
      );
      let presentation;
      if (id === "bob") {
        presentation = path.join(home, "bob-presentation.json");
        await fs.writeFile(
          presentation,
          JSON.stringify({
            version: "omos.company-mcp/v1",
            endpoint,
            workspace: boot.workspace,
            actor: id,
            grant: "bob-presentation",
            key_handle: id,
            issuer: boot.issuer,
            epoch: boot.epoch,
            actions: ["status", "export_scope"],
          }),
          { mode: 0o600 },
        );
      }
      principals.push({
        id,
        label: id,
        token_sha256: createHash("sha256").update(tokens[id]).digest("hex"),
        client_file: file,
        ...(presentation ? { presentation_client_file: presentation } : {}),
        home,
      });
    }
    const origin = "https://company.example",
      keyFile = path.join(home, "cookie.key"),
      configFile = path.join(home, "browser.json");
    await fs.writeFile(keyFile, randomBytes(32), { mode: 0o600 });
    await fs.writeFile(
      configFile,
      JSON.stringify({
        version: "omos.company-ui/v1",
        origin,
        key_file: keyFile,
        principals,
      }),
      { mode: 0o600 },
    );
    const companion = path.resolve(
      path.dirname(binary),
      "../../deployment/company/mcp.mjs",
    );
    // CI checks out the exact pinned native source beside its built executable.
    assert.equal(
      typeof (await import(pathToFileURL(companion))).createCompanyClient,
      "function",
    );
    bridge = await loadCompanyBridge(configFile, { companion });
    application = createCompanyApplication({
      bridge,
      origin,
      cacheRoot: path.join(home, "ui-cache"),
    });
    server = application.server;
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const transport = (route, { method = "GET", headers = {}, data } = {}) =>
      new Promise((resolve, reject) => {
        const request = http.request(
          base + route,
          { method, headers: { host: new URL(origin).host, ...headers } },
          (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (part) => {
              text += part;
            });
            response.on("end", () =>
              resolve({
                status: response.statusCode,
                headers: response.headers,
                text,
              }),
            );
            response.on("error", reject);
          },
        );
        request.on("error", reject);
        request.end(data);
      });
    const request = async (route, session, data) => {
      const response = await transport("/api/company/" + route, {
        method: data ? "POST" : "GET",
        headers: {
          origin,
          ...(session ?? {}),
          ...(data ? { "content-type": "application/json" } : {}),
        },
        data: data ? JSON.stringify(data) : undefined,
      });
      return {
        status: response.status,
        cookie: response.headers["set-cookie"]?.[0].split(";")[0],
        data: JSON.parse(response.text),
      };
    };
    const sessions = {};
    for (const id of ["alice", "bob"]) {
      const login = await request("login", null, { token: tokens[id] });
      assert.equal(login.status, 200, JSON.stringify(login.data));
      assert.equal(login.data.principal.actor, id);
      sessions[id] = { cookie: login.cookie, "x-omos-csrf": login.data.csrf };
    }
    const ui = (route, session) => transport(route, { headers: session ?? {} });
    assert.equal((await ui("/", null)).status, 303);
    assert.match(
      (await ui("/login", null)).text,
      /Sign in to your company workspace/,
    );
    assert.match((await ui("/", sessions.alice)).text, /__OMOS_HOST__/);
    const projection = await ui("/api/host/projection", sessions.alice);
    assert.equal(projection.status, 200, projection.text);
    const rendered = JSON.parse(projection.text);
    assert.match(rendered.script, /OmniSeedOS|omniseed/);
    assert.equal(rendered.preview, false);
    assert.equal(rendered.bootstrap.status.workspace, boot.workspace);
    const call = async (actor, input) =>
      request("request", sessions[actor], {
        version: "omos.company/v1",
        operation: randomUUID(),
        expires_ms: Date.now() + 120000,
        ...input,
      });
    const views = {};
    for (const actor of ["alice", "bob"]) {
      const created = await call(actor, {
        action: "create_view",
        revision: boot.revision,
        objective: actor + " confidential browser task",
      });
      assert.equal(created.status, 200, JSON.stringify(created.data));
      views[actor] = created.data.data.view;
    }
    for (const actor of ["alice", "bob"]) {
      const page = await call(actor, {
        action: "status",
        entity: "omos_workspace_view",
        limit: 32,
      });
      assert.equal(page.status, 200, JSON.stringify(page.data));
      assert.deepEqual(
        page.data.data.views.map((view) => view.view),
        [views[actor]],
      );
      const cross = await call(actor, {
        action: "status",
        view: views[actor === "alice" ? "bob" : "alice"],
      });
      assert.equal(cross.status, 409);
    }
    assert.equal(
      (
        await call("bob", {
          version: "omos.company/v2",
          action: "export_scope",
          path: "ui/src/app/globals.css",
          revision: boot.revision,
        })
      ).status,
      409,
    );
    const waiting = await transport("/api/bridge", {
      method: "POST",
      headers: { origin, ...sessions.bob, "content-type": "application/json" },
      data: JSON.stringify({
        url: "/api/chat",
        method: "POST",
        body: JSON.stringify({
          text: "Retain this request when no matching runtime is available",
          requestId: randomUUID(),
          modelId: "company-runtime",
        }),
      }),
    });
    assert.equal(waiting.status, 200, waiting.text);
    const events = waiting.text
      .split("\n\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line.replace(/^data: /, "")));
    assert.equal(events[0].type, "session");
    assert.match(events[0].data.conversationId, /^[a-f0-9]{64}$/);
    assert.match(
      events.find((event) => event.type === "error").data.message,
      /task is retained/,
    );
    assert.equal(
      events.some((event) => event.type === "complete"),
      false,
    );
    const own = await call("alice", { action: "status", view: views.alice });
    const source = (await templateFiles()).find(
      (file) => file.path === "ui/src/app/globals.css",
    );
    const watch = async (session) => {
      const events = [];
      let text = "",
        ready;
      const opened = new Promise((resolve, reject) => {
        ready = { resolve, reject };
      });
      const stream = http.request(
        new URL("/api/host/events", base),
        { headers: { host: new URL(origin).host, ...session } },
        (response) => {
          if (response.statusCode !== 200) {
            clearTimeout(timer);
            response.resume();
            reject(
              Error("Company activity stream HTTP " + response.statusCode),
            );
            return;
          }
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            text += chunk;
            while (text.includes("\n\n")) {
              const index = text.indexOf("\n\n"),
                packet = text.slice(0, index);
              text = text.slice(index + 2);
              if (packet.startsWith(":")) ready.resolve();
              else {
                const type = packet.match(/^event: (.+)$/m)?.[1],
                  data = packet.match(/^data: (.+)$/m)?.[1];
                if (type && data) events.push({ type, data: JSON.parse(data) });
              }
            }
          });
          response.on("error", (error) => {
            if (!stream.destroyed) ready.reject(error);
          });
        },
      );
      stream.on("error", (error) => {
        if (!stream.destroyed) ready.reject(error);
      });
      stream.end();
      t.after(() => stream.destroy());
      const timer = setTimeout(
        () => ready.reject(Error("Company event stream did not become ready")),
        45000,
      );
      try {
        await opened;
      } finally {
        clearTimeout(timer);
      }
      return {
        events,
        stop: () => stream.destroy(),
        async until(predicate) {
          const deadline = Date.now() + 45000;
          while (!events.some(predicate) && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 30));
          assert.ok(events.some(predicate), JSON.stringify(events));
        },
      };
    };
    const aliceEvents = await watch(sessions.alice),
      bobEvents = await watch(sessions.bob);
    const modifiedCss =
      Buffer.from(source.content, "base64").toString() +
      "\n:root { --primary: #112233; }\n";
    const changed = await call("alice", {
      action: "checkpoint",
      view: views.alice,
      revision: own.data.data.revision,
      path: source.path,
      content: modifiedCss,
      previous_hash: source.sha256,
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.data));
    const selected = await transport("/api/host/state", {
      method: "POST",
      headers: {
        origin,
        ...sessions.alice,
        "content-type": "application/json",
      },
      data: JSON.stringify({ session: views.alice }),
    });
    assert.equal(selected.status, 200, selected.text);
    const preview = await ui("/api/host/projection", sessions.alice);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(JSON.parse(preview.text).preview, true);
    assert.notEqual(JSON.parse(preview.text).sourceHash, rendered.sourceHash);
    assert.match(JSON.parse(preview.text).css, /112233/);
    await aliceEvents.until(
      (event) =>
        event.type === "ui-activity" && event.data.phase === "building",
    );
    await aliceEvents.until(
      (event) =>
        event.type === "projection" &&
        event.data.sourceHash === JSON.parse(preview.text).sourceHash,
    );
    assert.equal(
      bobEvents.events.some(
        (event) => event.type === "ui-activity" || event.type === "projection",
      ),
      false,
    );
    aliceEvents.stop();
    bobEvents.stop();
    const independent = await ui("/api/host/projection", sessions.bob);
    assert.equal(independent.status, 200, independent.text);
    assert.equal(JSON.parse(independent.text).sourceHash, rendered.sourceHash);
    assert.equal(JSON.parse(independent.text).preview, false);
    // Public native activity uses the same text and tool SSE envelopes as the
    // personal UI, while company publication remains an independent decision.
    const live = await call("alice", { action: "status", view: views.alice });
    const claimed = await call("alice", {
      action: "execution",
      view: views.alice,
      revision: live.data.data.revision,
      execution_change: "claim",
      execution: { runtime: "ui-activity-fixture", generation: 0 },
      execution_lease_ms: 300000,
    });
    assert.equal(claimed.status, 200, JSON.stringify(claimed.data));
    await admin({
      action: "activity",
      activity: {
        version: "omos.company-activity-write/v1",
        action: "append",
        view: views.alice,
        execution: {
          runtime: "ui-activity-fixture",
          generation: claimed.data.data.generation,
        },
        offset: 0,
        events: [
          { type: "assistant_started" },
          { type: "text_delta", text: "Live **native** progress." },
          {
            type: "tool_start",
            call_id: "ui-file",
            name: "write_file",
            path: "ui/src/app/globals.css",
          },
          {
            type: "tool_end",
            call_id: "ui-file",
            outcome: "completed",
            text: "Retained on the task branch",
          },
        ].map((event) => JSON.stringify(event)),
      },
    });
    const progressEvents = [];
    let progressRequest;
    await new Promise((resolve, reject) => {
      let buffered = "";
      const timer = setTimeout(
        () =>
          reject(
            Error("Company native activity did not reach the browser stream"),
          ),
        60000,
      );
      progressRequest = http.request(
        base + "/api/bridge",
        {
          method: "POST",
          headers: {
            host: new URL(origin).host,
            origin,
            ...sessions.alice,
            "content-type": "application/json",
          },
        },
        (response) => {
          if (response.statusCode !== 200) {
            clearTimeout(timer);
            response.resume();
            reject(
              Error("Company activity stream HTTP " + response.statusCode),
            );
            return;
          }
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            buffered += chunk;
            while (buffered.includes("\n\n")) {
              const end = buffered.indexOf("\n\n"),
                packet = buffered.slice(0, end);
              buffered = buffered.slice(end + 2);
              if (!packet.startsWith("data: ")) continue;
              progressEvents.push(JSON.parse(packet.slice(6)));
            }
            if (
              progressEvents.some(
                (event) =>
                  event.type === "text" &&
                  event.data.text === "Live **native** progress.",
              ) &&
              progressEvents.some(
                (event) =>
                  event.type === "component.update" &&
                  event.data.status === "completed",
              )
            ) {
              clearTimeout(timer);
              resolve();
            }
          });
          response.on("error", (error) => {
            if (!progressRequest.destroyed) {
              clearTimeout(timer);
              reject(error);
            }
          });
        },
      );
      progressRequest.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      t.after(() => progressRequest.destroy());
      progressRequest.end(
        JSON.stringify({
          url: "/api/chat?conversationId=" + views.alice,
          method: "GET",
        }),
      );
    });
    assert.equal(
      progressEvents.some((event) => event.type === "complete"),
      false,
    );
    assert.match(
      progressEvents.find((event) => event.type === "component").data.id,
      /^1:/,
    );
    assert.equal(
      (await call("alice", { action: "status", view: views.alice })).data.data
        .publication,
      null,
    );
    const crossActivity = await call("bob", {
      action: "status",
      entity: "omos_company_activity",
      view: views.alice,
      limit: 2,
    });
    assert.equal(crossActivity.status, 409);
    progressRequest.destroy();
    await admin({
      action: "activity",
      activity: {
        version: "omos.company-activity-write/v1",
        action: "append",
        view: views.alice,
        execution: {
          runtime: "ui-activity-fixture",
          generation: claimed.data.data.generation,
        },
        offset: 4,
        events: [
          JSON.stringify({
            type: "input_required",
            kind: "question",
            request_id: 7,
            questions: [
              {
                question: "Which report length?",
                options: [{ label: "Brief" }, { label: "Detailed" }],
              },
              {
                question: "Which format?",
                options: [{ label: "Markdown" }, { label: "Plain text" }],
              },
            ],
          }),
        ],
      },
    });
    const frameAnswer = await transport("/api/bridge", {
      method: "POST",
      headers: {
        origin,
        ...sessions.alice,
        "content-type": "application/json",
      },
      data: JSON.stringify({
        url: "/api/chat/input",
        method: "POST",
        body: JSON.stringify({
          conversationId: views.alice,
          requestId: "1:4:7:0",
          optionId: "0",
        }),
      }),
    });
    assert.equal(frameAnswer.status, 403, frameAnswer.text);
    const beforeHostDecision = await admin({
      action: "controls",
      controls: {
        version: "omos.company-input-owner/v1",
        action: "inspect",
        view: views.alice,
        execution: {
          runtime: "ui-activity-fixture",
          generation: claimed.data.data.generation,
        },
      },
    });
    assert.equal(beforeHostDecision.commands.length, 0);
    const firstAnswer = await transport("/api/host/input", {
      method: "POST",
      headers: {
        origin,
        ...sessions.alice,
        "content-type": "application/json",
      },
      data: JSON.stringify({
        session: views.alice,
        requestId: "1:4:7:0",
        optionId: "0",
      }),
    });
    assert.equal(firstAnswer.status, 200, firstAnswer.text);
    assert.deepEqual(
      JSON.parse(firstAnswer.text).pending[0].requests.map(
        (request) => request.requestId,
      ),
      ["1:4:7:1"],
    );
    const finalAnswer = await transport("/api/host/input", {
      method: "POST",
      headers: {
        origin,
        ...sessions.alice,
        "content-type": "application/json",
      },
      data: JSON.stringify({
        session: views.alice,
        requestId: "1:4:7:1",
        optionId: "0",
      }),
    });
    assert.equal(finalAnswer.status, 200, finalAnswer.text);
    assert.deepEqual(JSON.parse(finalAnswer.text).pending, []);
    const pendingInput = await admin({
      action: "controls",
      controls: {
        version: "omos.company-input-owner/v1",
        action: "inspect",
        view: views.alice,
        execution: {
          runtime: "ui-activity-fixture",
          generation: claimed.data.data.generation,
        },
      },
    });
    assert.equal(pendingInput.commands.length, 1);
    assert.deepEqual(pendingInput.commands[0].command.answers, [
      "Brief",
      "Markdown",
    ]);
    const staleAnswer = await transport("/api/host/input", {
      method: "POST",
      headers: {
        origin,
        ...sessions.alice,
        "content-type": "application/json",
      },
      data: JSON.stringify({
        session: views.alice,
        requestId: "1:4:7:1",
        optionId: "1",
      }),
    });
    assert.equal(staleAnswer.status, 409);
    revision = (await admin({ action: "status" })).revision;
    await admin({ action: "revoke", revision, id: "alice" });
    assert.equal((await request("session", sessions.alice)).status, 409);
    assert.equal((await request("session", sessions.bob)).status, 200);
    assert.notEqual(
      (await ui("/api/host/projection", sessions.alice)).status,
      200,
    );
    assert.equal((await ui("/api/host/projection", sessions.bob)).status, 200);
    assert.equal(stderr, "");
    await run(["fossil", "verify", "--json"]);
  },
);
