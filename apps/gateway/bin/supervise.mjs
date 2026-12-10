#!/usr/bin/env node
// Own the UI host lifetime independently of an editor terminal or agent turn.
// A restart restores journals; it never submits or replays an agent prompt.
import { spawn } from "node:child_process";
let child,
  timer,
  stopping = false,
  failures = 0;
function launch() {
  if (stopping) return;
  const started = Date.now();
  child = spawn(
    process.execPath,
    [
      new URL("./start.mjs", import.meta.url).pathname,
      ...process.argv.slice(2),
    ],
    {
      env: process.env,
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  child.on("error", (error) =>
    console.error("UI host launch failed:", error.message),
  );
  child.once("close", (code, signal) => {
    if (stopping) return process.exit(0);
    failures = Date.now() - started > 30000 ? 0 : failures + 1;
    const delay = Math.min(5000, 250 * 2 ** Math.min(failures, 4));
    console.error(
      JSON.stringify({
        service: "omos.ui/v1",
        event: "restarting",
        code,
        signal,
        delay,
      }),
    );
    timer = setTimeout(launch, delay);
  });
}
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    stopping = true;
    clearTimeout(timer);
    if (!child || child.exitCode !== null) process.exit(0);
    child.kill("SIGTERM");
    setTimeout(() => {
      child.kill("SIGKILL");
      process.exit(0);
    }, 10000).unref();
  });
launch();
