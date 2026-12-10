import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import {
  DEFAULT_DEVICE_ID,
  ValidationError,
  createAdbClient,
  downloadAndVerifyApk,
  validateDeviceId,
} from "../src/adb.mjs";
import { createAndroidBridgeServer } from "../src/server.mjs";

function makeFakePng(width = 720, height = 1280) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function makeOtpDump(pkg, title, code) {
  return `
    NotificationRecord(0x1: pkg=${pkg} user=UserHandle{0} id=10 tag=null key=0|${pkg}|10|null|1000: Notification())
      postTime=1763800050000
      extras={
        android.title=String (${title})
        android.text=String (Your verification code is ${code})
      }
  `;
}

test("1. validateDeviceId strictly enforces cluster-internal android[-<id>] hostnames and rejects IPs/ports/traversal", () => {
  assert.equal(validateDeviceId(undefined), DEFAULT_DEVICE_ID);
  assert.equal(validateDeviceId(null), DEFAULT_DEVICE_ID);
  assert.equal(validateDeviceId(""), DEFAULT_DEVICE_ID);
  assert.equal(validateDeviceId("android"), "android");
  assert.equal(validateDeviceId("android-alice"), "android-alice");
  assert.equal(validateDeviceId("android-company-ops"), "android-company-ops");
  assert.equal(validateDeviceId("android-user-01"), "android-user-01");

  const invalid = [
    "127.0.0.1",
    "169.254.169.254",
    "10.0.0.5",
    "../evil",
    "android/../evil",
    "android-alice:5555",
    "android.evil.com",
    "android-Alice",
    "android--double",
    "android_underscore",
    "phone-alice",
    "localhost",
    "android-" + "a".repeat(42),
    "android;id",
  ];
  for (const bad of invalid) {
    assert.throws(
      () => validateDeviceId(bad),
      ValidationError,
      `Expected validateDeviceId to reject ${JSON.stringify(bad)}`,
    );
  }
});

test("2. Multi-device Android bridge isolates sessions, apps, launch, OTP, and APK installs strictly per deviceId", async () => {
  const token = "multidevice-android-bridge-secret-2026";
  const calls = [];
  const alicePng = makeFakePng(720, 1280);
  const opsPng = makeFakePng(1080, 1920);

  const perDevicePackages = {
    "android:5555": ["org.fdroid.fdroid"],
    "android-alice:5555": ["com.alice.messenger", "org.fdroid.fdroid"],
    "android-company-ops:5555": ["com.company.okta", "com.company.pager"],
  };

  const perDeviceOtp = {
    "android:5555": makeOtpDump("com.owner.app", "OwnerAuth", "100001"),
    "android-alice:5555": makeOtpDump("com.alice.app", "AliceAuth", "445566"),
    "android-company-ops:5555": makeOtpDump("com.company.okta", "CompanyOps", "998877"),
  };

  const exec = async (binary, args, options) => {
    calls.push({ binary, args: [...args] });
    assert.equal(options.shell, false);
    if (args[0] === "connect") {
      return { stdout: Buffer.from(`connected to ${args[1]}\n`), stderr: Buffer.alloc(0) };
    }
    const serial = args[1];
    if (args[2] === "get-state") {
      return { stdout: Buffer.from("device\n"), stderr: Buffer.alloc(0) };
    }
    if (args[2] === "shell" && args[3] === "wm" && args[4] === "size") {
      const size = serial === "android-company-ops:5555" ? "1080x1920" : "720x1280";
      return { stdout: Buffer.from(`Physical size: ${size}\n`), stderr: Buffer.alloc(0) };
    }
    if (args[2] === "exec-out" && args[3] === "screencap") {
      return {
        stdout: serial === "android-company-ops:5555" ? opsPng : alicePng,
        stderr: Buffer.alloc(0),
      };
    }
    if (args[2] === "shell" && args[3] === "input") {
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    if (args[2] === "shell" && args[3] === "pm" && args[4] === "list") {
      const pkgs = perDevicePackages[serial] || [];
      return {
        stdout: Buffer.from(pkgs.map((p) => `package:${p}`).join("\n") + "\n", "utf8"),
        stderr: Buffer.alloc(0),
      };
    }
    if (args[2] === "shell" && args[3] === "monkey") {
      return { stdout: Buffer.from("Events injected: 1\n"), stderr: Buffer.alloc(0) };
    }
    if (args[2] === "shell" && args[3] === "dumpsys" && args[4] === "notification") {
      return { stdout: Buffer.from(perDeviceOtp[serial] || "", "utf8"), stderr: Buffer.alloc(0) };
    }
    if (args[2] === "install" && args[3] === "-r") {
      return { stdout: Buffer.from("Success\n"), stderr: Buffer.alloc(0) };
    }
    throw new Error(`Unexpected ADB command: ${args.join(" ")}`);
  };

  const adb = createAdbClient({ host: "android", port: 5555, adbBinary: "/usr/bin/adb", exec });
  const tmpDir = await fs.mkdtemp("/tmp/opencode/android-md-test-");
  const fakeApk = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("multidevice-apk")]);
  const fakeSha256 = createHash("sha256").update(fakeApk).digest("hex");

  const app = createAndroidBridgeServer({
    adb,
    token,
    apkTempDir: tmpDir,
    downloadApk: async ({ url, expectedSha256, tempDir }) =>
      downloadAndVerifyApk({
        url,
        expectedSha256,
        tempDir,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async () => new Response(fakeApk, { status: 200 }),
      }),
  });

  const addr = await app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${addr.port}`;
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  try {
    // 2a. Invalid deviceIds rejected with 400 across all endpoints
    for (const badId of ["127.0.0.1", "../evil", "android-alice:5555"]) {
      assert.equal(
        (
          await fetch(`${base}/v1/phone/sessions`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ deviceId: badId }),
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await fetch(`${base}/v1/phone/apps?deviceId=${encodeURIComponent(badId)}`, {
            headers: auth,
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await fetch(`${base}/v1/phone/otp?deviceId=${encodeURIComponent(badId)}`, {
            headers: auth,
          })
        ).status,
        400,
      );
    }

    // 2b. Session isolation between android-alice and android-company-ops
    const aliceSessRes = await fetch(`${base}/v1/phone/sessions`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ deviceId: "android-alice" }),
    });
    assert.equal(aliceSessRes.status, 201);
    const aliceSess = await aliceSessRes.json();
    assert.equal(aliceSess.deviceId, "android-alice");

    const opsSessRes = await fetch(`${base}/v1/phone/sessions`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ deviceId: "android-company-ops" }),
    });
    assert.equal(opsSessRes.status, 201);
    const opsSess = await opsSessRes.json();
    assert.equal(opsSess.deviceId, "android-company-ops");

    // Frame & tap on Alice's session hit ONLY android-alice:5555
    const aliceFrame = await fetch(`${base}${aliceSess.viewerPath}/frame.png`);
    assert.equal(aliceFrame.status, 200);
    assert.equal(aliceFrame.headers.get("x-screen-width"), "720");

    const aliceTap = await fetch(`${base}${aliceSess.viewerPath}/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "tap", x: 100, y: 200 }),
    });
    assert.equal(aliceTap.status, 200);
    assert.ok(
      calls.some((c) => c.args.join(" ") === "-s android-alice:5555 shell input tap 100 200"),
      "Alice session tap must target android-alice:5555",
    );
    assert.equal(
      calls.some((c) => c.args[1] === "android-company-ops:5555"),
      false,
      "Alice session actions must NEVER touch android-company-ops:5555",
    );

    // Attempting to override deviceId on Alice's viewer session -> 403 Forbidden
    const hijackAction = await fetch(`${base}${aliceSess.viewerPath}/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "tap", x: 50, y: 50, deviceId: "android-company-ops" }),
    });
    assert.equal(hijackAction.status, 403);

    const hijackFrame = await fetch(
      `${base}${aliceSess.viewerPath}/frame.png?deviceId=android-company-ops`,
    );
    assert.equal(hijackFrame.status, 403);

    // Ops session frame & tap hit ONLY android-company-ops:5555
    const opsFrame = await fetch(`${base}${opsSess.viewerPath}/frame.png`);
    assert.equal(opsFrame.status, 200);
    assert.equal(opsFrame.headers.get("x-screen-width"), "1080");

    const opsTap = await fetch(`${base}${opsSess.viewerPath}/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "tap", x: 300, y: 400 }),
    });
    assert.equal(opsTap.status, 200);
    assert.ok(
      calls.some((c) => c.args.join(" ") === "-s android-company-ops:5555 shell input tap 300 400"),
    );

    // 2c. Per-device apps listing & launch
    const aliceApps = await (
      await fetch(`${base}/v1/phone/apps?deviceId=android-alice`, { headers: auth })
    ).json();
    assert.deepEqual(aliceApps, {
      ok: true,
      deviceId: "android-alice",
      packages: ["com.alice.messenger", "org.fdroid.fdroid"],
    });

    const opsApps = await (
      await fetch(`${base}/v1/phone/apps?deviceId=android-company-ops`, { headers: auth })
    ).json();
    assert.deepEqual(opsApps, {
      ok: true,
      deviceId: "android-company-ops",
      packages: ["com.company.okta", "com.company.pager"],
    });

    const launchOps = await fetch(`${base}/v1/phone/apps/launch`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ deviceId: "android-company-ops", packageName: "com.company.okta" }),
    });
    assert.equal(launchOps.status, 200);
    assert.ok(
      calls.some(
        (c) =>
          c.args[1] === "android-company-ops:5555" &&
          c.args[3] === "monkey" &&
          c.args[5] === "com.company.okta",
      ),
    );

    // 2d. GET /v1/phone/otp and POST /v1/phone/otp isolate by deviceId
    const aliceOtp = await (
      await fetch(`${base}/v1/phone/otp?deviceId=android-alice`, { headers: auth })
    ).json();
    assert.deepEqual(aliceOtp, {
      matched: true,
      code: "445566",
      packageName: "com.alice.app",
    });

    const opsOtp = await (
      await fetch(`${base}/v1/phone/otp`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ deviceId: "android-company-ops" }),
      })
    ).json();
    assert.deepEqual(opsOtp, {
      matched: true,
      code: "998877",
      packageName: "com.company.okta",
    });

    // 2e. Install requests are bound strictly to their deviceId
    const createInst = await fetch(`${base}/v1/phone/install-requests`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        deviceId: "android-alice",
        url: "https://f-droid.org/F-Droid.apk",
        expectedSha256: fakeSha256,
      }),
    });
    assert.equal(createInst.status, 201);
    const inst = await createInst.json();
    assert.equal(inst.deviceId, "android-alice");

    // Cross-device inspection/approval rejected with 403
    const wrongDeviceApprove = await fetch(
      `${base}/v1/phone/install-requests/${inst.requestId}/approve?deviceId=android-company-ops`,
      { method: "POST", headers: auth },
    );
    assert.equal(wrongDeviceApprove.status, 403);

    // Filtering install requests by deviceId returns only matching device's requests
    const opsInstList = await (
      await fetch(`${base}/v1/phone/install-requests?deviceId=android-company-ops`, { headers: auth })
    ).json();
    assert.equal(opsInstList.requests.length, 0);

    // Approving installs strictly on android-alice:5555
    const approveInst = await fetch(`${base}/v1/phone/install-requests/${inst.requestId}/approve`, {
      method: "POST",
      headers: auth,
    });
    assert.equal(approveInst.status, 200);
    assert.ok(
      calls.some(
        (c) => c.args[1] === "android-alice:5555" && c.args[2] === "install" && c.args[3] === "-r",
      ),
    );
  } finally {
    await app.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
