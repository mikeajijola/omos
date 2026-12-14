import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";

// Exercise the shipped viewer against a controllable RFB transport and clock.
// noVNC removes its screen on disconnect, just as this transport does.
async function viewer() {
  const timers = new Map(),
    frames = new Map(),
    listeners = new Map(),
    attempts = [];
  let sequence = 0;
  const elements = new Map();
  function element(id) {
    return {
      id,
      style: {},
      hidden: true,
      width: 0,
      height: 0,
      children: [],
      append(child) {
        this.children.push(child);
        child.parent = this;
      },
      remove() {
        if (this.parent)
          this.parent.children = this.parent.children.filter((c) => c !== this);
      },
      querySelector() {
        return this.canvas;
      },
      getContext() {
        return {
          drawImage: (canvas) => {
            this.copiedFrom = canvas;
          },
          getImageData: () => ({ data: new Uint8Array([40, 50, 60, 255]) }),
        };
      },
    };
  }
  for (const id of ["desktop", "retained", "connection"])
    elements.set(id, element(id));
  class RFB {
    constructor(stage) {
      this.stage = stage;
      this.listeners = new Map();
      attempts.push(this);
    }
    addEventListener(name, fn) {
      this.listeners.set(name, fn);
    }
    connect() {
      this.stage.canvas = { width: 1440, height: 900, frame: attempts.length };
      this.listeners.get("connect")();
    }
    disconnect() {
      this.stage.canvas = null;
      this.listeners.get("disconnect")?.();
    }
  }
  const messages = [],
    parent = { postMessage: (m) => messages.push(m) };
  const context = vm.createContext({
    document: {
      getElementById: (id) => elements.get(id),
      createElement: () => element(),
    },
    location: { protocol: "http:", origin: "http://localhost" },
    parent,
    URL,
    performance: { now: () => 0 },
    Date,
    loadRfb: async () => ({ default: RFB }),
    setTimeout: (fn) => {
      const id = ++sequence;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    requestAnimationFrame: (fn) => {
      const id = ++sequence;
      frames.set(id, fn);
      return id;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    addEventListener: (name, fn) => listeners.set(name, fn),
  });
  const source = (
    await fs.readFile(
      new URL("../src/browser-viewer.js", import.meta.url),
      "utf8",
    )
  )
    .replaceAll(
      "import.meta.url",
      JSON.stringify("http://localhost/api/browser/desktop/viewer.js"),
    )
    .replace('import("./rfb.js")', "loadRfb()");
  vm.runInContext(source, context);
  const settle = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  await settle();
  return {
    attempts,
    elements,
    messages,
    listeners,
    parent,
    async paint() {
      for (const [id, fn] of [...frames]) {
        frames.delete(id);
        fn();
      }
      await settle();
    },
    async retry() {
      const pending = [...timers];
      timers.clear();
      for (const [, fn] of pending) fn();
      await settle();
    },
  };
}

test("desktop retains its exact last framebuffer while a failed transport reconnects", async () => {
  const v = await viewer();
  const first = v.attempts[0];
  first.connect();
  await v.paint();
  const lastCanvas = first.stage.canvas;
  assert.equal(first.stage.style.visibility, "visible");
  first.disconnect();
  const retained = v.elements.get("retained");
  assert.equal(retained.hidden, false);
  assert.equal(retained.copiedFrom, lastCanvas);
  assert.equal(retained.width, 1440);
  assert.equal(v.elements.get("desktop").children.length, 0);
  await v.retry();
  const next = v.attempts[1];
  assert.equal(next.stage.style.visibility, "hidden");
  assert.equal(retained.copiedFrom, lastCanvas);
  next.connect();
  await v.paint();
  assert.equal(next.stage.style.visibility, "visible");
  assert.equal(v.messages.at(-1).status, "connected");
  assert.equal(v.messages.at(-1).framebuffer.width, 1440);
  assert.equal(v.messages.at(-1).framebuffer.height, 900);
  assert.equal(v.messages.filter((m) => m.status === "disconnected").length, 0);
  v.listeners.get("pagehide")();
});

test("late disconnects cannot destroy a recovered desktop; page exit stops retries", async () => {
  const v = await viewer();
  const first = v.attempts[0];
  first.connect();
  await v.paint();
  first.disconnect();
  await v.retry();
  const second = v.attempts[1];
  second.connect();
  await v.paint();
  first.disconnect();
  assert.equal(v.elements.get("desktop").children.length, 1);
  assert.equal(second.stage.style.visibility, "visible");
  v.listeners.get("pagehide")();
  await v.retry();
  assert.equal(v.attempts.length, 2);
});

test("opening chat, route changes and preview swaps reuse the desktop socket", async () => {
  const source = await fs.readFile(
    new URL("../src/browser-host.js", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("let browserSurface = null;");
  const end = source.indexOf("async function requestBridge", start);
  const appended = [];
  const owner = {
    channel: "original",
    frame: { style: {}, contentWindow: { postMessage() {} } },
  };
  const context = vm.createContext({
    current: owner,
    innerWidth: 1400,
    innerHeight: 1000,
    base: "/",
    window: { __OMOS_HOST__: { browserAvailable: true } },
    addEventListener() {},
    document: {
      createElement: () => ({ style: {}, setAttribute() {} }),
      body: { append: (f) => appended.push(f) },
    },
  });
  vm.runInContext(source.slice(start, end), context);
  vm.runInContext(
    "projectBrowser(current, { rect: { x: 240, y: 180, width: 1100, height: 780 } });",
    context,
  );
  const frame = appended[0];
  assert.equal(frame.src, "/api/browser/desktop/");
  vm.runInContext(
    "current.browserOverlays = [{ x: 1280, y: 880, width: 62, height: 62 }, { x: 900, y: 100, width: 440, height: 690 }]; updateBrowserLayers();",
    context,
  );
  assert.equal(appended.length, 1);
  assert.match(owner.frame.style.clipPath, /M900,100/);
  assert.match(frame.style.cssText, /display:block/);
  vm.runInContext(
    "current.browserOverlays = [{ x: 1280, y: 880, width: 62, height: 62, radius: 31 }, { x: 900, y: 100, width: 440, height: 690, radius: 20 }]; updateBrowserLayers();",
    context,
  );
  assert.match(owner.frame.style.clipPath, /M1311,880H1311A31,31/);
  assert.match(owner.frame.style.clipPath, /M920,100H1320A20,20/);
  assert.doesNotMatch(owner.frame.style.clipPath, /M1280,880h62/);
  vm.runInContext(
    "closeBrowserSurface(); projectBrowser(current, { rect: { x: 240, y: 180, width: 1100, height: 780 } });",
    context,
  );
  assert.equal(appended[0], frame);
  assert.equal(appended.length, 1);
});

test("an unavailable company browser shows an availability notice without requesting a desktop", async () => {
  const source = await fs.readFile(
    new URL("../src/browser-host.js", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("let browserSurface = null;");
  const end = source.indexOf("async function requestBridge", start);
  const appended = [];
  const owner = {
    channel: "company",
    frame: { style: {}, contentWindow: { postMessage() {} } },
  };
  const context = vm.createContext({
    current: owner,
    innerWidth: 1400,
    innerHeight: 1000,
    base: "/",
    window: { __OMOS_HOST__: { browserAvailable: false } },
    addEventListener() {},
    document: {
      createElement: () => ({ style: {}, setAttribute() {} }),
      body: { append: (frame) => appended.push(frame) },
    },
  });
  vm.runInContext(source.slice(start, end), context);
  vm.runInContext(
    "projectBrowser(current, { rect: { x: 240, y: 180, width: 1100, height: 780 }, overlays: [{ x: 1250, y: 850, width: 60, height: 60 }] });",
    context,
  );
  assert.equal(appended.length, 1);
  assert.equal(appended[0].src, undefined);
  assert.match(appended[0].srcdoc, /Browser is not configured/);
  assert.match(owner.frame.style.clipPath, /M1250,850/);
  vm.runInContext(
    "closeBrowserSurface(); projectBrowser(current, { rect: { x: 240, y: 180, width: 1100, height: 780 } });",
    context,
  );
  assert.equal(appended.length, 1);
});

test("concurrent projection reads wait for the same in-flight refresh", async () => {
  const { Artifacts } = await import("../src/artifacts.mjs");
  let finish,
    calls = 0;
  const artifacts = new Artifacts({
    native: {
      request() {
        calls++;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    },
    cacheRoot: "/unused",
  });
  artifacts.lastTrunk = "same-revision";
  const first = artifacts.refresh(),
    second = artifacts.refresh();
  assert.equal(first, second);
  assert.equal(calls, 1);
  let completed = false;
  second.then(() => {
    completed = true;
  });
  await Promise.resolve();
  assert.equal(completed, false);
  finish({ saved_revision: "same-revision" });
  await second;
  assert.equal(completed, true);
});

test("R8-3: browser-viewer gates noVNC WebSocket connection while pod is waking/starting/sleeping and connects once when ready", async () => {
  const { classifyBrowserReadiness, WorkspaceBrowser } = await import(
    "../src/workspace-browser.mjs"
  );

  // 1. Unit checks on classifyBrowserReadiness.
  for (const state of ["waking", "starting", "provisioning", "sleeping"]) {
    const res = classifyBrowserReadiness({ available: false, status: state });
    assert.equal(res.phase, "waking");
    assert.equal(res.ready, false);
    assert.equal(res.waking, true);
  }
  assert.equal(
    classifyBrowserReadiness({
      available: false,
      waking: true,
      message: "Waking your dedicated private browser (~13s)...",
    }).phase,
    "waking",
  );
  assert.equal(
    classifyBrowserReadiness({ available: true, status: "ready" }).phase,
    "ready",
  );
  assert.equal(
    classifyBrowserReadiness({ available: true, status: "running" }).phase,
    "ready",
  );
  assert.equal(
    classifyBrowserReadiness({ available: false, status: "offline" }).phase,
    "offline",
  );

  // 2. Drive real browser-viewer.js with mocked ./status HTTP 200 JSON polling.
  const statusSequence = [
    {
      available: false,
      status: "sleeping",
      waking: true,
      message: "Waking your private browser...",
    },
    {
      available: false,
      status: "waking",
      waking: true,
      message: "Waking your private browser...",
    },
    {
      available: false,
      status: "starting",
      waking: true,
      message: "Waking your private browser...",
    },
    {
      available: true,
      status: "ready",
      message: "Workspace browser available",
    },
  ];
  let statusIdx = 0;
  const statusPolls = [];
  const timers = new Map();
  const frames = new Map();
  const listeners = new Map();
  const attempts = [];
  const messages = [];
  let seq = 0;
  const elements = new Map();
  function element(id) {
    return {
      id,
      style: {},
      hidden: true,
      width: 0,
      height: 0,
      textContent: "",
      children: [],
      append(child) {
        this.children.push(child);
        child.parent = this;
      },
      remove() {
        if (this.parent)
          this.parent.children = this.parent.children.filter((c) => c !== this);
      },
      querySelector() {
        return this.canvas;
      },
      getContext() {
        return {
          drawImage() {},
          getImageData: () => ({ data: new Uint8Array([40, 50, 60, 255]) }),
        };
      },
    };
  }
  for (const id of ["desktop", "retained", "connection", "waking", "waking-detail"])
    elements.set(id, element(id));

  class RFB {
    constructor(stage, url) {
      this.stage = stage;
      this.url = url;
      this.listeners = new Map();
      attempts.push(this);
    }
    addEventListener(name, fn) {
      this.listeners.set(name, fn);
    }
    connect() {
      this.stage.canvas = { width: 1280, height: 800 };
      this.listeners.get("connect")();
    }
    disconnect() {}
  }

  const context = vm.createContext({
    document: {
      getElementById: (id) => elements.get(id),
      createElement: () => element(),
    },
    location: { protocol: "https:", origin: "https://app.example.com" },
    parent: { postMessage: (m) => messages.push(m) },
    URL,
    performance: { now: () => 0 },
    Date,
    fetch: async (url) => {
      statusPolls.push(String(url));
      const payload =
        statusSequence[Math.min(statusIdx++, statusSequence.length - 1)];
      return {
        ok: true,
        status: 200,
        async json() {
          return payload;
        },
      };
    },
    loadRfb: async () => ({ default: RFB }),
    setTimeout: (fn, delay) => {
      const id = ++seq;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    requestAnimationFrame: (fn) => {
      const id = ++seq;
      frames.set(id, fn);
      return id;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    addEventListener: (name, fn) => listeners.set(name, fn),
  });
  const source = (
    await fs.readFile(
      new URL("../src/browser-viewer.js", import.meta.url),
      "utf8",
    )
  )
    .replaceAll(
      "import.meta.url",
      JSON.stringify("https://app.example.com/api/browser/desktop/viewer.js"),
    )
    .replace('import("./rfb.js")', "loadRfb()");
  vm.runInContext(source, context);
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  await settle();

  // First 3 polls (sleeping -> waking -> starting): 0 RFB / WebSocket attempts, calm waking overlay shown, zero "unreachable" flashes!
  for (let pollNum = 1; pollNum <= 3; pollNum += 1) {
    assert.equal(statusPolls.length, pollNum);
    assert.equal(
      attempts.length,
      0,
      `Poll #${pollNum} while waking must NOT open a websockify WebSocket`,
    );
    assert.equal(elements.get("waking").hidden, false);
    assert.equal(messages.at(-1).status, "waking");
    assert.equal(
      messages.some((m) => /unreachable/i.test(String(m.message || ""))),
      false,
      "Waking state must never flash 'unreachable'",
    );
    const pending = [...timers.values()];
    timers.clear();
    assert.ok(
      pending.some((t) => t.delay >= 1500 && t.delay <= 2000),
      "Wake poll interval must stay calmly in 1.5s-2s range",
    );
    for (const { fn } of pending) fn();
    await settle();
  }

  // Poll #4 returned ready: waking overlay hides and ONE RFB WebSocket connects cleanly!
  assert.equal(statusPolls.length, 4);
  assert.equal(elements.get("waking").hidden, true);
  assert.equal(attempts.length, 1, "Must open noVNC WebSocket ONCE when ready");
  attempts[0].connect();
  for (const [id, fn] of [...frames]) {
    frames.delete(id);
    fn();
  }
  await settle();
  assert.equal(messages.at(-1).status, "connected");
  listeners.get("pagehide")();

  // 3. Verify WorkspaceBrowser.serve() exposes GET /api/browser/desktop/status with explicit status field.
  const wb = new WorkspaceBrowser({
    origin: "http://127.0.0.1:6080",
    runnerMode: "k8s-sandbox",
    actorOriginTemplate: "http://neo-{actorId}.omos-sandboxes.svc.cluster.local:6080",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
    surfaces: {
      wakeSurface: async () => ({ ok: true }),
    },
  });
  let statusCode = 0;
  let statusBody = "";
  const mockRes = {
    writeHead(code) {
      statusCode = code;
      return this;
    },
    end(chunk = "") {
      statusBody += String(chunk);
    },
  };
  await wb.serve(
    { method: "GET" },
    mockRes,
    new URL("http://localhost/api/browser/desktop/status"),
    { actorId: "alice", actorRole: "member" },
  );
  assert.equal(statusCode, 200);
  const parsed = JSON.parse(statusBody);
  assert.equal(parsed.available, false);
  assert.equal(parsed.waking, true);
  assert.equal(parsed.status, "waking");
});
