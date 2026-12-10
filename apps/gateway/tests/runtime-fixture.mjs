// Deterministic provider for local browser checks. It performs no external work.
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createApplication } from "../src/application.mjs";
const exec = promisify(execFile);
export async function runtimeFixture({
  binary,
  home,
  port = 0,
  mode = "full-access",
  publicOrigin = null,
  browserOrigin = null,
  initialize = true,
  coordinate = false,
  backgroundQuestion = false,
} = {}) {
  home ||= await fs.mkdtemp(path.join(os.tmpdir(), "omos-ui-runtime-"));
  const project = path.join(home, "project");
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(path.join(home, ".fx"), { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    FX_DISABLE_KEYCHAIN: "1",
    FX_SKIP_ONBOARDING: "1",
    FX_AUTO_UPGRADE: "0",
    FX_SOUND: "0",
    FX_CONTRACT_REVIEW: "1",
    OMOS_COORDINATOR: coordinate ? "1" : "0",
  };
  for (const key of [
    "AI_GATEWAY_API_KEY",
    "GEMINI_API_KEY",
    "VERCEL_OIDC_TOKEN",
    "FX_PROVIDER",
    "FX_MODEL",
    "FX_REVIEW_MODEL",
    "FX_PERMISSION_MODE",
  ])
    delete env[key];
  if (browserOrigin) env.OMOS_BROWSER_VIEWER_ORIGIN = browserOrigin;
  const original = await fs.readFile(
    new URL("../template/src/app/globals.css", import.meta.url),
    "utf8",
  );
  const calls = [],
    stages = new Map();
  const provider = http.createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
      return;
    }
    try {
      let raw = "";
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      calls.push(body);
      const names = body.tools?.map((tool) => tool.function?.name) || [];
      let delta,
        reason = "tool_calls";
      const tool = (name, args) => ({
        tool_calls: [
          {
            index: 0,
            id: "fixture-" + calls.length,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
      if (names.includes("omos_task_plan"))
        delta = tool("omos_task_plan", {
          capability: "general_task",
          summary: "Perform the requested fixture interaction",
          obligations: [],
          checks: [],
        });
      else if (names.includes("omos_contract_revision")) {
        const packet = JSON.parse(
          body.messages.find((m) => m.role === "user").content,
        );
        delta = tool("omos_contract_revision", {
          capability: packet.context.model.basis?.capability ?? "general_task",
          summary: "Retain requirements with the supplied clarification",
          obligations: [],
          checks: [],
          superseded: [],
        });
      } else if (names.includes("omos_progress_assessment")) {
        const packet = JSON.parse(
          body.messages.find((m) => m.role === "user").content,
        );
        delta = tool("omos_progress_assessment", {
          outcome: "continue_work",
          meaningful: true,
          evidence: [],
          remaining: packet.context.contract.obligations.map((o) => o.id),
          note: "Fixture actor is advancing",
        });
      } else if (names.includes("omos_contract_assessment")) {
        const packet = JSON.parse(
          body.messages.find((m) => m.role === "user").content,
        );
        delta = tool("omos_contract_assessment", {
          contractId: packet.contract.id,
          version: packet.contract.version,
          obligations: packet.contract.obligations.map((o) => ({
            id: o.id,
            status: "met",
            evidence: packet.evidence
              .filter(
                (e) =>
                  e.complete &&
                  (e.kind === "candidate" || e.status === "success"),
              )
              .map((e) => e.id),
            note: "Deterministic fixture assessment of host evidence",
          })),
        });
      } else {
        const request = [...body.messages]
          .reverse()
          .find((m) => m.role === "user");
        const text =
          typeof request?.content === "string"
            ? request.content
            : JSON.stringify(request?.content);
        if (coordinate && !names.includes("write_file")) {
          if (/still available/i.test(text)) {
            delta = {
              content:
                "Yes, the main chat is still available while your background contract runs.",
            };
            reason = "stop";
          } else delta = tool("fossil_workspace", { action: "dispatch" });
        } else if (backgroundQuestion && names.includes("write_file")) {
          if (!stages.get("background-question")) {
            stages.set("background-question", 1);
            delta = tool("ask_user_question", {
              questions: [
                {
                  question:
                    "Which report format should the background worker use?",
                  options: [{ label: "Brief" }, { label: "Detailed" }],
                },
              ],
            });
          } else {
            delta = {
              content: "The background report uses the requested format.",
            };
            reason = "stop";
          }
        } else {
          const stage = stages.get(text) || 0;
          stages.set(text, stage + 1);
          if (/amber/i.test(text) && stage === 0)
            delta = tool("fossil_workspace", {
              action: "write",
              path: "ui/src/app/globals.css",
              content: original.replaceAll("#244e40", "#98632a"),
            });
          else if (/question/i.test(text) && stage === 0)
            delta = tool("ask_user_question", {
              questions: [
                {
                  header: "Choice",
                  question: "Which fixture colour should I use?",
                  options: [
                    { label: "Amber", description: "A warm accent." },
                    {
                      label: "Green",
                      description: "Keep the original accent.",
                    },
                  ],
                },
              ],
            });
          else if (/approval/i.test(text) && stage === 0)
            delta = tool("fossil_workspace", {
              action: "write",
              path: "memory/fixture.md",
              content:
                "This write was explicitly approved through the protected host.",
            });
          else if (/navigation sheen/i.test(text) && stage === 0) {
            const record = JSON.parse(
              await fs.readFile(
                new URL("../template/src/ui.json", import.meta.url),
                "utf8",
              ),
            );
            record.records.find(
              (r) => r.value.id === "template.layout.app-shell",
            ).value.nodes.n20.children[1] = {
              text: /again/.test(text)
                ? "Start another conversation"
                : "Start a conversation",
            };
            delta = tool("fossil_workspace", {
              action: "write",
              path: "ui/src/ui.json",
              content: JSON.stringify(record),
            });
          } else if (/broken preview/i.test(text) && stage === 0)
            delta = tool("fossil_workspace", {
              action: "write",
              path: "ui/src/main.tsx",
              content: "export this is not valid TSX",
            });
          else {
            delta = {
              content: /amber/i.test(text)
                ? "Your interface accent is now warm amber."
                : "The native workspace interaction is complete.",
            };
            reason = "stop";
          }
        }
      }
      const chunks = [
        {
          id: "ui-fixture",
          model: body.model,
          choices: [{ index: 0, delta, finish_reason: null }],
        },
        {
          id: "ui-fixture",
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: reason }],
        },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        chunks.map((c) => "data: " + JSON.stringify(c) + "\n\n").join("") +
          "data: [DONE]\n\n",
      );
    } catch (error) {
      res.writeHead(500);
      res.end(error.message);
    }
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  await fs.writeFile(
    path.join(home, ".fx/settings.json"),
    JSON.stringify({
      provider: "local",
      models: { local: "fixture-model" },
      permission_mode: mode,
      auto_upgrade: false,
      session_titles: false,
      providers: {
        local: {
          protocol: "openai-chat-completions",
          base_url: "http://127.0.0.1:" + provider.address().port + "/v1",
          auth: { type: "none" },
          model_metadata: {
            "fixture-model": {
              supports_tool_use: true,
              context_window: 262144,
              max_output_tokens: 8192,
            },
          },
        },
      },
    }),
  );
  if (
    initialize &&
    !(await fs.stat(path.join(project, "omos.fossil")).catch(() => null))
  )
    await exec(binary, ["fossil", "init", "--json"], { cwd: project, env });
  const app = await createApplication({
    binary,
    project,
    cacheRoot: path.join(home, "cache"),
    env,
    publicOrigin,
  });
  await new Promise((resolve) => app.server.listen(port, "127.0.0.1", resolve));
  return {
    app,
    home,
    project,
    binary,
    env,
    calls,
    url: "http://127.0.0.1:" + app.server.address().port,
    async close() {
      if (coordinate) {
        await app.native.request("background", { action: "stop" });
        const deadline = Date.now() + 10000;
        while (
          (await app.native.request("background", { action: "host" })).running
        ) {
          if (Date.now() > deadline)
            throw Error("Fixture background host did not stop");
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      await app.close();
      await new Promise((resolve) => provider.close(resolve));
    },
  };
}
if (process.argv[1] === new URL(import.meta.url).pathname) {
  const fixture = await runtimeFixture({
    binary:
      process.env.FX_UI_NATIVE_BINARY ||
      path.resolve(import.meta.dirname, "../../../zig-out/bin/fx"),
    port: Number(process.env.PORT || 3310),
    home: process.env.FX_UI_FIXTURE_HOME,
  });
  console.log(
    JSON.stringify({ url: fixture.url, home: fixture.home, fixture: true }),
  );
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, () => fixture.close().then(() => process.exit()));
}
