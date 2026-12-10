# Workspace UI

The familiar OmniSeedOS shell and conversation UI run from editable React source in the bound Fossil workspace. The native CLI agent runs in a separate process; this interface projects its capabilities and execution state. Changes to pages, components, presentation records, styles and assets appear as private previews while the agent works.

## Run locally

Build the native binary in the sibling omos checkout:

```sh
cd ../omos
zig build
cd ../omos-ui
npm ci
npm ci --prefix browser-client --ignore-scripts
npm start -- --workspace /path/to/project
```

The native host creates an empty format 2 Fossil workspace automatically when this installation has no binding. It preserves an existing binding; use the repository binary's `fossil use` command to select a portable repository. The launcher uses `zig-out/bin/fx` from the sibling omos repository, enables work contracts and listens on `127.0.0.1:3218`. Use `--binary`, `--workspace` and `--port` to select another repository build, project or port. Set `OMOS_UI_PUBLIC_ORIGIN` when using an authenticated reverse proxy. The host accepts that exact origin and its own loopback origin; this package does not supply multi-user authentication or public hosting.

On first use, the host compiles the template and installs its source under `ui/` in Fossil. It refuses to overwrite an existing interface. Subsequent launches load the saved source rather than copying the distribution template again.

## Shared gateway

The channel-agnostic HTTP gateway lives in `src/gateway/`. It owns the native `fx ui-host --stdio` connection and the session and background services, and exposes one `handle(req, res, url, context)` contract. The browser UI is a thin adapter that mounts the same handle for background, agent, input, cancel and turn-event routes; it keeps only its HTML shell, CSP, cookie/CSRF gate, projection and bridge routes. Other channels (chat, CLI, anything later) mount the same contract without the browser shell.

Run it standalone with `npm run start:gateway -- --workspace /path/to/project`. It listens on `127.0.0.1:3220` by default (`--port`, `--host` and `--binary` are accepted), announces itself as `omos.gateway/v1`, and requires a bearer token supplied through `--token` or `OMOS_GATEWAY_TOKEN`:

```sh
OMOS_GATEWAY_TOKEN=secret npm run start:gateway -- --workspace /path/to/project
curl -H 'Authorization: Bearer secret' http://127.0.0.1:3220/api/host/agent
```

`npm run start:gateway:supervise` restarts it after an exit. Gateway requests authenticate with `Authorization: Bearer <token>`; host/origin allowlisting and cookie/CSRF stay in the browser adapter only. Input and cancel are scoped to the token-derived principal (or a principal supplied by an adapter that already authenticated), and optimistic-concurrency conflicts retain their 409 status.

Ask the agent to change the interface from Conversation. The agent edits `ui/` on its task branch through `fossil_workspace`. The host reads immutable source revisions in bounded pages and verifies their hashes before compiling. A source change triggers a new preview without stopping the native turn. Draft text, selected model and the active conversation survive a preview swap. Each browser client sees only its selected task preview. Other clients keep the saved interface until native publication succeeds.

Tool activity shows individual calls, file targets, progress and denied outcomes. Empty notices do not replace useful progress with a generic status. A loading sheen marks matching source components or changed presentation nodes while the host builds their replacement. The sheen does not intercept clicks and respects reduced motion. Failed previews clear it and retain the previous interface.

The initial routes are Conversation, Work, Calendar, Artifacts, Context, Browser and Settings. They expose native tasks, public session history, workspace files, the existing BrowserOS neo desktop and configuration snapshots. SaaS-only services are absent. Technical definitions and interface history live under Settings. Native provider and permission configuration remain owned by the native configuration interfaces.

Calendar shows contract starts in month, week and agenda views, using your browser's timezone. Choose an unfinished work contract to schedule it, select an event to move or cancel its start, and use Schedule continuation for waiting or failed work. Event details show the current contract, user updates, schedule history, actual start and finish times, retained blockers and published results. The calendar refreshes from the host every ten seconds and when it regains focus. Schedule edits retain the revision shown when the editor opened; concurrent changes require refreshing and reviewing the latest schedule. Times are sent to the native host with explicit UTC offsets. The native workspace host must remain running to start work; overdue work is picked up when it returns.

New workspace installations include Calendar. An existing workspace keeps its saved, customized interface when this distribution is upgraded. To add Calendar there, ask the agent to update its governed `ui/` source: add the calendar components, stylesheet and scheduling helpers from this template, wire the `/calendar` route in the existing entrypoint, and add its navigation/page/component records while preserving existing records and customizations. The agent should build and inspect the private preview, then follow the native independent review and publication process. Upgrading the distribution does not overwrite a saved interface.

Browser reuses the workspace desktop at `http://127.0.0.1:6080`; set `OMOS_BROWSER_VIEWER_ORIGIN` to another loopback HTTP origin if needed. The host supplies an authenticated noVNC connection and displays its real connection state. Reconnect retries that connection. It does not create a separate browser or profile. Browser layout and controls remain workspace source; its desktop surface is supplied by the external host.

## Ownership and recovery

Git owns this host distribution and its initial template. Fossil owns each workspace's customized `ui/` source, assets, task records, reviews and publication receipts. Compiled bundles and content caches are disposable. Session checkpoints and public event-delivery journals remain operational profile state under `~/.fx/`; they are not a second company database.

Settings → Profile lets the local owner upload, change or remove their photo. The native host stores the profile record and content-addressed image in the bound Fossil workspace, so an export carries the photo. On migration, the host imports an existing `~/.fx/ui-profile/` photo once into the first bound workspace that has no canonical profile record, retaining the original file and a migration destination receipt. Removing the canonical photo prevents it being imported again. Uploaded photos are resized and square-cropped in the browser before both hosts validate them. Existing repositories need the current `omos_profile` contract through `omos fossil migrate --contracts`.

Workspace JavaScript executes in an opaque sandbox frame. The external browser shell owns its authenticated bridge, recovery controls and native question and permission dialogs. The bridge exposes a fixed set of operations. It cannot execute arbitrary CLI arguments, change host policy, return provider credentials, or accept an approval from editable code.

The agent outside that frame may implement missing host adapters when the user requests a capability. Host changes are versioned and tested in Git; interface changes are versioned in Fossil and can be previewed and restored. The frame boundary does not prohibit the external agent from completing that work. Native execution, permissions, assessments and publication keep their existing ownership.

The compiler accepts only supplied workspace files and the distribution's pinned dependencies. It does not run workspace package scripts, compiler plugins or server code. The manifest pins the renderer, bridge and compiler identity. Keep the compatible host distribution when copying a Fossil file; incompatible versions require an explicit migration. A fresh cache can rebuild the interface from Fossil source and the same distribution.

A compilation receipt covers the exact UI files, compiler identity and bundle hash. It comes from a fresh trusted compilation. It proves compilation, not visual correctness. Independent contract review and a verified native publication receipt still decide completion. Further source changes invalidate the receipt. Failed previews retain the previous working interface; use the separate recovery control to return to the saved version. Historical restoration creates another task branch change and preserves later history. The separate `/__recovery` route provides agent chat without loading workspace React code.

## Native protocol

`zig-out/bin/fx ui-host --stdio` accepts newline-delimited JSON with version `omos.ui-host/v1`, a bounded request `id`, a `method` and typed `params`. It runs the existing saved `ask` runtime. The Node host does not contain an agent continuation loop.

The methods cover initialization, saved prompts, public event replay, cancellation, steering, exact pending input, host compilation receipts, allowlisted snapshots, read-only workspace queries, revision-fenced scheduling and UI source operations. The calendar adapter forwards only typed `schedule` operations through `/api/native/schedules`; it cannot request arbitrary host methods. Reusing a prompt ID with different content is rejected. Public event journals are durable before delivery. Reconnection reads retained events; it does not issue another prompt. An interrupted native invocation requires explicit continuation.

Chat uses the native `coordinate` method. The main agent can inspect the workspace and hand the original pinned task contract to an independent background worker. Handoff releases the conversation for another message; it does not fulfil the contract. The worker keeps its own execution session and follows the normal permission, assessment and publication rules. The legacy native `prompt` method and default headless invocation retain direct execution. Set `OMOS_COORDINATOR=0` to select direct execution in the interactive host.

Background progress appears in the originating conversation, including streamed text, tool activity and verified publication. Internal worker sessions do not become additional Recent Conversations. Guidance, cancellation and explicit resumption use native generation-fenced controls. Questions and permission requests appear in the protected host beside the workspace, leaving the main composer usable. Editable workspace code cannot answer or approve them. A worker's UI preview can update without changing the conversation that receives the next message.

Fossil owns background task state and operation outcomes. The Node service keeps only bounded delivery caches and event cursors. Copying the repository preserves the task and its history but does not authorize execution on another host: resumption also requires private local authority. Interrupted or uncertain work remains retained for explicit recovery. Use `omos fossil workers --json` or `/task workers` to inspect it outside the browser.

## Verification

```sh
npm run typecheck
npm test
FX_UI_NATIVE_BINARY=/absolute/repository/zig-out/bin/fx npm test
```

The native integration tests use an isolated home, Fossil repository and deterministic local provider. They exercise governed UI publication, protected questions, steering, private previews, failed-source recovery, authenticated desktop HTTP/WebSocket forwarding and rebuilding an exported Fossil with an empty cache. The background-contract test sends a second foreground message while a worker waits for protected input, then checks independent publication of the original task. Session tests cover interrupted and concurrent history restoration. Run the sibling omos repository’s `tests/e2e/workspace-ui-host.test.ts` against the freshly built binary for native protocol and failed-publication coverage.

The template reuses presentation code from the user's `omniseedos-saas` repository at the revision recorded in `template-provenance.json`. Runtime services are supplied by omos.

The floating chat orb and popup overlay the desktop without hiding or replacing its transport. Navigating away keeps that transport warm; returning reuses it. During a transport interruption, the last framebuffer stays visible while the viewer reconnects automatically. A small recovery indicator distinguishes that retained frame from a live connection. A network or machine outage can still pause new frames; recovery does not label a stale frame as live.

Install the pinned desktop client with `npm ci --prefix browser-client --ignore-scripts` alongside the root dependencies. It is separate from the workspace renderer's pinned toolchain, and loads from the host even when the desktop service is restarting. `npm start` supervises the host and restarts it after an exit. For a long-running local service, launch it through your process manager so closing an editor terminal does not stop it. Host reconnection restores the selected conversation and event stream without replaying completed agent actions.

Chat replies use a streaming Markdown renderer with headings, nested and task lists, tables, quotes, footnotes, definition lists and highlighted code blocks. Scoped workspace styles keep code lines intact and tables scrollable in the floating chat. Text fragments are batched per frame; replies follow the bottom while you read there and stop following when you scroll up. Completed replies retain the original Markdown rather than repairing incomplete delimiters. User messages preserve literal text and line breaks.
