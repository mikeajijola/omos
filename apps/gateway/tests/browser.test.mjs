import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { WorkspaceBrowser } from "../src/workspace-browser.mjs";

test("workspace browser uses a configured local desktop and reports an offline service honestly", async () => {
  for (const origin of [
    "https://example.com",
    "http://example.com",
    "http://127.0.0.1/path",
    "http://user:password@127.0.0.1",
    "http://127.0.0.1/?target=elsewhere",
  ])
    assert.throws(() => new WorkspaceBrowser({ origin }), /loopback/);
  const desktop = http.createServer((req, res) =>
    res.writeHead(200).end("desktop"),
  );
  await new Promise((resolve) => desktop.listen(0, "127.0.0.1", resolve));
  const browser = new WorkspaceBrowser({
    origin: "http://127.0.0.1:" + desktop.address().port,
  });
  assert.equal((await browser.status()).available, true);
  desktop.closeAllConnections();
  await new Promise((resolve) => desktop.close(resolve));
  const state = await browser.status();
  assert.equal(state.available, false);
  assert.match(state.message, /offline/);
});

test("viewer code is available even when the desktop service is down", async () => {
  const browser = new WorkspaceBrowser({ origin: "http://127.0.0.1:1" });
  let status, payload;
  const response = {
    writeHead(code) {
      status = code;
      return this;
    },
    end(value) {
      payload = value;
    },
  };
  await browser.serve(
    { method: "GET" },
    response,
    new URL("http://localhost/api/browser/desktop/rfb.js"),
  );
  assert.equal(status, 200);
  assert.match(payload, /noVNC 1.6.0/);
  assert.match(payload, /export/);
});
