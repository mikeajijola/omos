import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { WorkspaceBrowser } from "../src/workspace-browser.mjs";

test("served desktop module loads the RFB constructor after browser feature probing", async () => {
  const browser = new WorkspaceBrowser({ origin: "http://127.0.0.1:1" });
  let status, script;
  await browser.serve(
    { method: "GET" },
    {
      writeHead(code) {
        status = code;
        return this;
      },
      end(value) {
        script = value;
      },
    },
    new URL("http://localhost/api/browser/desktop/rfb.js"),
  );
  assert.equal(status, 200);
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      const report = error => { console.error(error.name + ": " + error.message); process.exitCode = 1; };
      process.on("unhandledRejection", report);
      process.on("uncaughtException", report);
      globalThis.window = globalThis;
      globalThis.addEventListener = () => {};
      globalThis.removeEventListener = () => {};
      globalThis.devicePixelRatio = 1;
      globalThis.MutationObserver = class { observe() {} disconnect() {} };
      Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0 Chrome/124", platform: "Linux x86_64", maxTouchPoints: 0 } });
      const element = () => ({
        style: { cursor: "" }, offsetWidth: 1,
        appendChild(child) { child.parentNode = this; },
        removeChild(child) { child.parentNode = null; },
      });
      globalThis.document = { documentElement: element(), body: element(), createElement: element, createTextNode: () => ({ textContent: "" }) };
      let probed = false;
      globalThis.VideoDecoder = class {
        static async isConfigSupported() {
          await new Promise(resolve => setTimeout(resolve, 10));
          probed = true;
          return { supported: false };
        }
      };
      const parts = [];
      for await (const part of process.stdin) parts.push(part);
      try {
        const client = await import("data:text/javascript;base64," + Buffer.concat(parts).toString("base64"));
        if (typeof client.default !== "function" || typeof client.default.prototype.disconnect !== "function" || typeof client.default.prototype.sendKey !== "function") throw Error("The desktop module did not export the RFB transport constructor");
        if (!probed) throw Error("The desktop transport was exported before feature probing finished");
        console.log("RFB module ready");
      } catch (error) {
        console.error(error.name + ": " + error.message);
        process.exitCode = 1;
      }
      `,
    ],
    { input: script, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024 },
  );
  assert.equal(
    result.status,
    0,
    result.error?.message || result.stderr.slice(0, 1500),
  );
  assert.match(result.stdout, /RFB module ready/);
});
