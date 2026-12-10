import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import { createHash } from "node:crypto";
import { runtimeFixture } from "./runtime-fixture.mjs";
import { createApplication } from "../src/application.mjs";
const exec = promisify(execFile),
  binary = process.env.FX_UI_NATIVE_BINARY;
async function client(url) {
  const response = await fetch(url),
    html = await response.text();
  const clientId = crypto.randomUUID();
  const cookie = response.headers.get("set-cookie").split(";")[0],
    csrf = JSON.parse(html.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1]).csrf;
  const request = (p, data, origin = url) =>
    fetch(url + p, {
      method: data ? "POST" : "GET",
      headers: {
        cookie,
        "x-omos-client": clientId,
        ...(data
          ? {
              "content-type": "application/json",
              "x-omos-csrf": csrf,
              origin,
            }
          : {}),
      },
      body: data ? JSON.stringify(data) : undefined,
    });
  return {
    request,
    clientId,
    cookie,
    bridge: (p, data) =>
      request("/api/bridge", {
        url: p,
        method: data ? "POST" : "GET",
        body: data ? JSON.stringify(data) : null,
      }),
  };
}
test(
  "calendar scheduling uses the authenticated native bridge and fences conflicting edits",
  { skip: !binary, timeout: 300000 },
  async () => {
    const fixture = await runtimeFixture({ binary });
    try {
      const browser = await client(fixture.url);
      const pending = waitEvent(
        fixture.app.sessions,
        "update",
        (_turn, event) => event.data.type === "input_required",
      );
      const prompt = await browser.bridge("/api/chat", {
        text: "Ask me a fixture question for scheduling.",
        requestId: "calendar-question",
      });
      const completion = prompt.text();
      const [turn] = await pending;
      const work = await (await browser.bridge("/api/work")).json();
      const contract = work.nodes.find((item) => item.kind === "work");
      assert.equal(contract.content.schedulable, true);
      const before = await (
        await browser.bridge("/api/native/schedules")
      ).json();
      assert.equal(before.version, "omos.schedule/v1");
      const at = new Date(Date.now() + 86400000).toISOString();
      assert.equal(
        (
          await browser.bridge("/api/native/schedules", {
            action: "add",
            task: contract.id,
            at,
          })
        ).status,
        400,
      );
      const createdResponse = await browser.bridge("/api/native/schedules", {
        action: "add",
        task: contract.id,
        at,
        revision: before.revision,
      });
      assert.equal(createdResponse.status, 200);
      const created = await createdResponse.json();
      const schedule = created.schedules[0];
      assert.equal(schedule.task, contract.id);
      assert.equal(schedule.at_ms, Date.parse(at));
      assert.equal(schedule.state, "scheduled");
      const shown = await (
        await browser.bridge(`/api/native/schedules/${schedule.id}`)
      ).json();
      assert.equal(
        shown.schedules[0].definition.version,
        contract.content.contractVersion,
      );
      assert.equal(shown.schedules[0].history[0].kind, "created");
      assert.equal(
        (
          await browser.bridge("/api/native/schedules", {
            action: "cancel",
            id: schedule.id,
            revision: before.revision,
          })
        ).status,
        409,
      );
      const movedAt = new Date(Date.parse(at) + 3600000).toISOString();
      const moved = await (
        await browser.bridge("/api/native/schedules", {
          action: "move",
          id: schedule.id,
          at: movedAt,
          revision: created.revision,
        })
      ).json();
      assert.equal(moved.schedules[0].at_ms, Date.parse(movedAt));
      const excluded = await (
        await browser.bridge(
          `/api/native/schedules?${new URLSearchParams({ from: at, to: movedAt })}`,
        )
      ).json();
      assert.equal(excluded.schedules.length, 0);
      const cancelled = await (
        await browser.bridge("/api/native/schedules", {
          action: "cancel",
          id: schedule.id,
          revision: moved.revision,
        })
      ).json();
      assert.equal(cancelled.schedules[0].state, "cancelled");
      assert.equal(cancelled.schedules[0].history.at(-1).kind, "cancelled");
      assert.notEqual(
        (await (await browser.bridge("/api/work")).json()).nodes.find(
          (item) => item.id === contract.id,
        ).content.status,
        "completed",
      );
      await browser.bridge("/api/chat/cancel", {
        conversationId: turn.session,
      });
      await completion;
    } finally {
      await fixture.close();
    }
  },
);
test(
  "BrowserOS desktop bridge authenticates HTTP and WebSockets and preserves the existing desktop connection",
  { skip: !binary, timeout: 180000 },
  async () => {
    const requests = [];
    const desktop = http.createServer((req, res) => {
      requests.push({ path: req.url, cookie: req.headers.cookie });
      res.writeHead(200, {
        "content-type": req.url.endsWith(".js")
          ? "text/javascript"
          : "text/html",
      });
      res.end(
        req.url.endsWith(".js")
          ? "export default class RFB {}"
          : "Existing desktop",
      );
    });
    desktop.on("upgrade", (req, socket) => {
      requests.push({
        path: req.url,
        cookie: req.headers.cookie,
        upgraded: true,
      });
      const accept = createHash("sha1")
        .update(
          req.headers["sec-websocket-key"] +
            "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
        )
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
          accept +
          "\r\n\r\n",
      );
      socket.on("data", (bytes) => socket.write(bytes));
      socket.on("end", () => socket.destroy());
    });
    await new Promise((resolve) => desktop.listen(0, "127.0.0.1", resolve));
    let fixture;
    try {
      fixture = await runtimeFixture({
        binary,
        browserOrigin: "http://127.0.0.1:" + desktop.address().port,
      });
      const browser = await client(fixture.url);
      const status = await (await browser.bridge("/api/native/browser")).json();
      assert.equal(status.available, true);
      assert.equal(status.surface, "browser.desktop");
      assert.equal(
        (await fetch(fixture.url + "/api/browser/desktop/")).status,
        403,
      );
      const viewer = await browser.request("/api/browser/desktop/");
      assert.equal(viewer.status, 200);
      assert.match(await viewer.text(), /src="\.\/viewer.js"/); // also works behind /proxy/PORT/
      const module = await browser.request("/api/browser/desktop/rfb.js");
      assert.match(await module.text(), /noVNC 1.6.0/);
      assert.equal(
        (await browser.request("/api/browser/desktop/json/version")).status,
        404,
      );
      const upgrade = (origin, cookie) =>
        new Promise((resolve, reject) => {
          const request = http.request(
            fixture.url + "/api/browser/desktop/websockify",
            {
              headers: {
                connection: "Upgrade",
                upgrade: "websocket",
                "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
                "sec-websocket-version": "13",
                origin,
                ...(cookie ? { cookie } : {}),
              },
            },
          );
          request.on("error", reject);
          request.on("response", (response) => {
            response.resume();
            resolve(response.statusCode);
          });
          request.on("upgrade", (response, socket) => {
            socket.once("data", (bytes) => {
              assert.equal(bytes.toString(), "same-desktop");
              socket.destroy();
              resolve(response.statusCode);
            });
            socket.write("same-desktop");
          });
          request.end();
        });
      assert.equal(
        await upgrade("https://untrusted.invalid", browser.cookie),
        403,
      );
      assert.equal(await upgrade(fixture.url, null), 403);
      assert.equal(await upgrade(fixture.url, browser.cookie), 101);
      assert.ok(requests.some((r) => r.upgraded && r.path === "/websockify"));
      assert.ok(requests.every((r) => r.cookie === undefined));
    } finally {
      await fixture?.close();
      desktop.closeAllConnections();
      await new Promise((resolve) => desktop.close(resolve));
    }
  },
);
async function waitEvent(emitter, name, predicate, timeout = 180000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(name, listener);
      reject(Error("Expected runtime event: " + name));
    }, timeout);
    function listener(...args) {
      if (predicate(...args)) {
        clearTimeout(timer);
        emitter.off(name, listener);
        resolve(args);
      }
    }
    emitter.on(name, listener);
  });
}
test(
  "browser bridge publishes real UI changes and rebuilds a copied Fossil with an empty cache",
  { skip: !binary, timeout: 360000 },
  async () => {
    const fixture = await runtimeFixture({
      binary,
      publicOrigin: "https://workspace.example",
    });
    let restored;
    try {
      const browser = await client(fixture.url),
        initial = fixture.app.artifacts.current.sourceHash;
      assert.equal(
        (
          await browser.request(
            "/api/host/state",
            {},
            "https://workspace.example",
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await browser.request(
            "/api/host/state",
            {},
            "https://untrusted.invalid",
          )
        ).status,
        403,
      );
      assert.equal(
        (await fetch(fixture.url + "/api/host/projection")).status,
        403,
      );
      assert.equal(
        (
          await fetch(fixture.url + "/api/bridge", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "https://untrusted.invalid",
            },
            body: "{}",
          })
        ).status,
        403,
      );
      assert.equal(
        (await browser.bridge("/api/host/input", { requestId: "1" })).status,
        404,
      );
      assert.equal(
        (await browser.bridge("/api/chat/input", { requestId: "1" })).status,
        409,
      );
      const firstResults = await browser.bridge(
        "/api/native/records?entity=omos_result",
      );
      assert.equal(firstResults.status, 200);
      const resultsRevision = (await firstResults.json()).revision;
      assert.equal(
        (
          await browser.bridge(
            "/api/native/records?entity=omos_result&revision=invalid",
          )
        ).status,
        400,
      );
      const changed = waitEvent(
        fixture.app.artifacts,
        "projection",
        () => fixture.app.artifacts.current.sourceHash !== initial,
      );
      const response = await browser.bridge("/api/chat", {
        text: "Change my interface accent to warm amber.",
        requestId: "fixture-amber-request",
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.match(text, /warm amber/);
      assert.doesNotMatch(text, /'type':'error'/);
      await changed;
      await fixture.app.artifacts.refresh();
      assert.equal(
        (
          await browser.bridge(
            `/api/native/records?entity=omos_result&revision=${resultsRevision}`,
          )
        ).status,
        409,
        "Pagination must reject a revision changed by publication",
      );
      const currentResults = await browser.bridge(
        "/api/native/records?entity=omos_result",
      );
      assert.equal(currentResults.status, 200);
      assert.notEqual((await currentResults.json()).revision, resultsRevision);
      const state = await fixture.app.native.request("snapshot", {
        action: "fossil.status",
      });
      assert.equal(state.tasks[0].state, "accepted");
      const presentation = await (
        await browser.request("/api/host/state")
      ).json();
      assert.ok(presentation.uiActivity.targets.length > 0);
      await browser.request("/api/host/state", {
        installedSource: "0".repeat(64),
      });
      assert.ok(
        (await (await browser.request("/api/host/state")).json()).uiActivity
          .targets.length > 0,
      );
      await browser.request("/api/host/state", {
        installedSource: presentation.sourceHash,
      });
      assert.deepEqual(
        (await (await browser.request("/api/host/state")).json()).uiActivity
          .targets,
        [],
      );

      const saved = fixture.app.artifacts.saved;
      assert.notEqual(saved.sourceHash, initial);
      assert.equal(fixture.app.native.stderr, "");
      const work = await (await browser.bridge("/api/work")).json();
      assert.equal(work.nodes[0].content.status, "completed");
      const history = await fixture.app.artifacts.history();
      assert.ok(history.length >= 2);
      assert.ok(
        history.every((item) => /^[a-f0-9]{40,64}$/.test(item.revision)),
      );
      const exportPath = path.join(fixture.home, "export.fossil");
      await exec(binary, ["fossil", "export", exportPath, "--json"], {
        cwd: fixture.project,
        env: fixture.env,
      });
      const recoveryHome = await fs.mkdtemp(
          path.join(os.tmpdir(), "omos-ui-rebuild-"),
        ),
        project = path.join(recoveryHome, "project");
      await fs.mkdir(project);
      await fs.copyFile(exportPath, path.join(project, "omos.fossil"));
      const env = { ...fixture.env, HOME: recoveryHome };
      await exec(
        binary,
        ["fossil", "use", path.join(project, "omos.fossil"), "--json"],
        { cwd: project, env },
      );
      restored = await createApplication({
        binary,
        project,
        cacheRoot: path.join(recoveryHome, "empty-cache"),
        env,
        install: false,
      });
      assert.ok(restored.artifacts.current, restored.startupError);
      assert.equal(restored.artifacts.current.sourceHash, saved.sourceHash);
      assert.equal(restored.artifacts.current.bundleHash, saved.bundleHash);
      assert.equal(restored.artifacts.current.workspace, saved.workspace);
    } finally {
      await restored?.close();
      await fixture.close();
    }
  },
);
test(
  "protected host answers native questions without granting the editable frame approval authority",
  { skip: !binary, timeout: 300000 },
  async () => {
    const fixture = await runtimeFixture({ binary });
    try {
      const browser = await client(fixture.url);
      const pending = waitEvent(
        fixture.app.sessions,
        "update",
        (turn, event) => event.data.type === "input_required",
      );
      const response = await browser.bridge("/api/chat", {
        text: "Ask me a fixture question.",
        requestId: "fixture-question-request",
      });
      await response.text();
      const [turn] = await pending;
      assert.equal(turn.status, "waiting");
      const question = turn.pending[0];
      assert.equal(question.prompt, "Which fixture colour should I use?");
      assert.equal(
        (
          await browser.bridge("/api/chat/input", {
            conversationId: turn.session,
            requestId: question.requestId,
            optionId: "0",
          })
        ).status,
        409,
      );
      assert.equal(turn.status, "waiting");
      const completed = waitEvent(
        fixture.app.sessions,
        "update",
        (_turn, event) => event.data.type === "turn_end",
      );
      const answer = await browser.request("/api/host/input", {
        session: turn.session,
        requestId: question.requestId,
        optionId: "0",
      });
      assert.equal(answer.status, 200);
      await completed;
      assert.equal(turn.status, "completed");
      assert.equal(
        (
          await browser.request("/api/host/input", {
            session: turn.session,
            requestId: question.requestId,
            optionId: "0",
          })
        ).status,
        400,
      );
    } finally {
      await fixture.close();
    }
  },
);

test(
  "steering during a UI edit preserves the amended contract and current source validation",
  { skip: !binary, timeout: 300000 },
  async () => {
    const fixture = await runtimeFixture({ binary });
    try {
      const browser = await client(fixture.url);
      let steered = false;
      fixture.app.native.on("event", (event) => {
        if (event.data.type === "tool_start" && !steered) {
          steered = true;
          void fixture.app.native.request("steer", {
            turn: event.turn,
            text: "Keep the existing conversation and preserve all earlier history.",
          });
        }
      });
      const response = await browser.bridge("/api/chat", {
        text: "Change the interface accent to warm amber.",
        requestId: "steered-ui-request",
      });
      const output = await response.text();
      const state = await fixture.app.native.request("snapshot", {
        action: "fossil.status",
      });
      assert.ok(steered);
      assert.equal(state.tasks[0].state, "accepted", output);
      assert.ok(state.tasks[0].definition.version > 1);
    } finally {
      await fixture.close();
    }
  },
);

test(
  "task previews stay with the requesting browser until verified publication",
  { skip: !binary, timeout: 300000 },
  async () => {
    const fixture = await runtimeFixture({ binary });
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    try {
      const author = await client(fixture.url),
        observer = await client(fixture.url);
      const initial = await (await observer.request("/api/host/state")).json();
      await author.request("/api/host/state");
      const validation = fixture.app.artifacts.validate.bind(
        fixture.app.artifacts,
      );
      fixture.app.artifacts.validate = async (source) => {
        await gate;
        return validation(source);
      };
      const view = fixture.app.views.get(author.clientId);
      const preview = waitEvent(
        view.artifacts,
        "projection",
        (state) => state.preview,
      );
      const response = await author.bridge("/api/chat", {
        text: "Change my interface accent to warm amber.",
        requestId: "private-preview-request",
      });
      const completion = response.text();
      await preview;
      const privateState = await (
          await author.request("/api/host/state")
        ).json(),
        publicState = await (await observer.request("/api/host/state")).json();
      assert.equal(privateState.preview, true);
      assert.notEqual(privateState.sourceHash, initial.sourceHash);
      assert.equal(publicState.preview, false);
      assert.equal(publicState.sourceHash, initial.sourceHash);
      release();
      const output = await completion;
      const native = await fixture.app.native.request("snapshot", {
        action: "fossil.status",
      });
      assert.equal(native.tasks[0].state, "accepted", output);
      await fixture.app.views.get(observer.clientId).artifacts.refresh();
      const published = await (
        await observer.request("/api/host/state")
      ).json();
      assert.equal(published.sourceHash, privateState.sourceHash);
      assert.equal(published.preview, false);
    } finally {
      release?.();
      await fixture.close();
    }
  },
);

test(
  "broken UI source retains the working interface and protected recovery chat",
  { skip: !binary, timeout: 180000 },
  async () => {
    const fixture = await runtimeFixture({ binary });
    try {
      const browser = await client(fixture.url);
      await browser.request("/api/host/state");
      const view = fixture.app.views.get(browser.clientId);
      const initial = view.artifacts.current.sourceHash;
      const failed = waitEvent(view.artifacts, "preview-error", () => true);
      const response = await browser.bridge("/api/chat", {
        text: "Create a broken preview for this recovery test.",
        requestId: "broken-preview-request",
      });
      const completion = response.text();
      await failed;
      assert.equal((await browser.request("/api/host/cancel", {})).status, 200);
      await completion;
      assert.equal(view.artifacts.current.sourceHash, initial);
      assert.ok(view.artifacts.previewError);
      const state = await fixture.app.native.request("snapshot", {
        action: "fossil.status",
      });
      assert.notEqual(state.tasks[0].state, "accepted");
      const recovery = await browser.request("/__recovery");
      const html = await recovery.text();
      assert.match(html, /recoveryOnly.*true/);
      assert.match(html, /recovery-message/);
      const agent = await (await browser.request("/api/host/agent")).json();
      assert.ok(agent.session);
      assert.equal(
        (await browser.request("/api/host/recovery", { action: "saved" }))
          .status,
        200,
      );
      assert.equal(view.artifacts.previewEnabled, false);
      assert.equal(view.artifacts.current.sourceHash, initial);
    } finally {
      await fixture.close();
    }
  },
);

test(
  "background contracts leave the main conversation available through the browser bridge",
  { skip: !binary, timeout: 180000 },
  async () => {
    const fixture = await runtimeFixture({
      binary,
      coordinate: true,
      backgroundQuestion: true,
    });
    const until = async (read, predicate) => {
      const deadline = Date.now() + 60000;
      let value;
      do {
        value = await read();
        if (predicate(value)) return value;
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      throw Error(
        `Background browser state did not converge: ${JSON.stringify(value)}; ${fixture.app.native.stderr}`,
      );
    };
    try {
      const browser = await client(fixture.url);
      const first = await browser.bridge("/api/chat", {
        text: "Prepare a background report after I choose its format.",
        requestId: "background-browser-main",
      });
      assert.equal(first.status, 200);
      await first.text();
      const main = fixture.app.sessions.turns.get("background-browser-main");
      assert.equal(main.status, "completed");
      const read = async () =>
        await (
          await browser.bridge(`/api/background?session=${main.session}`)
        ).json();
      const initial = await until(read, (data) =>
        data.workers?.some((worker) => worker.pending.length),
      );
      const worker = initial.workers.find((worker) => worker.pending.length);
      const input = worker.pending[0];
      const blocked = await browser.bridge("/api/background", {
        action: "input",
        task: worker.record.task,
        generation: worker.record.generation,
        request_id: input.request_id,
        answers: ["Brief"],
      });
      assert.equal(blocked.status, 409);
      const second = await browser.bridge("/api/chat", {
        text: "Are you still available?",
        conversationId: main.session,
        requestId: "background-browser-second",
      });
      assert.equal(second.status, 200);
      await second.text();
      assert.match(
        fixture.app.sessions.turns.get("background-browser-second").text,
        /still available/,
      );
      assert.equal(
        (await read()).workers.find(
          (item) => item.record.task === worker.record.task,
        ).record.state,
        "running",
      );
      const answered = await browser.request("/api/host/input", {
        session: main.session,
        task: worker.record.task,
        generation: worker.record.generation,
        requestId: `${input.request_id}:0`,
        optionId: "0",
      });
      assert.equal(answered.status, 200);
      const final = await until(
        read,
        (data) =>
          data.workers?.find((item) => item.record.task === worker.record.task)
            ?.record.state === "completed",
      );
      assert.match(
        final.workers.find((item) => item.record.task === worker.record.task)
          .record.publication_revision,
        /^[a-f0-9]{40,64}$/,
      );
      assert.equal(
        fixture.app.sessions.bySession.get(main.session).id,
        "background-browser-second",
      );
      assert.equal(fixture.app.native.stderr, "");
    } finally {
      await fixture.close();
      await fs.rm(fixture.home, { recursive: true, force: true });
    }
  },
);
