# Run the scoped company UI

The company launcher renders the same workspace React source and browser shell
as the personal UI. The editable source stays in Fossil. The server holds
authenticated users' signed company clients, checks live grants, and compiles
authorised source into a disposable cache. It starts no owner CLI or agent
process and holds no owner bearer token.

Use Node.js 22 or newer and the native revision pinned in `native-runtime.json`.
Install the locked dependencies with `npm ci --ignore-scripts`. Configure and
qualify the native company gateway and its isolated workers first. Install the
default UI through the personal owner UI before initializing company authority;
this records its source in the otherwise empty repository. The company UI
does not silently install source or grant itself access.

## Configure identities and the public origin

Keep configuration, signing seeds, and the cookie key outside the editable
company workspace. Each browser principal maps to an enrolled actor and one
signed client configuration accepted by the installed company MCP companion.
That companion verifies issuer signatures and request hashes for every result.
Its configuration, issuer pins, private key handles, and file permissions follow
the native company deployment instructions.

Create a 32-byte random cookie key in a mode `0600` file. Preserve this key
across restarts to preserve browser sessions. Generate an independent random
32-byte base64url access token for each principal and store only its SHA-256
digest in the following private configuration. Deliver the token to its user
through your existing private onboarding channel. These tokens are bearer
credentials. Removing a principal or rotating the cookie key invalidates its
browser session; native grant revocation independently blocks future operations.

```json
{
  "version": "omos.company-ui/v1",
  "origin": "https://workspace.example.com",
  "key_file": "/etc/omos/company-ui.key",
  "session_ms": 28800000,
  "principals": [
    {
      "id": "alice",
      "label": "Alice",
      "token_sha256": "ACCESS_TOKEN_SHA256",
      "client_file": "/etc/omos/alice-client.json",
      "presentation_client_file": "/etc/omos/alice-presentation.json",
      "home": "/var/lib/omos-ui"
    }
  ]
}
```

Configuration and cookie key files must be owned by the UI service account,
have mode `0600`, and have no symlinked parent directories. The principal ID
must equal the signed actor identity. At most 64 principals are configured.
The public origin must match the launcher's origin exactly. HTTP is supported
only on loopback; expose the service through a TLS reverse proxy that preserves
the public `Host` header. Native company routes continue to reject direct
browser-origin requests.

Use `presentation_client_file` when a user may read the interface but may edit
only another part of the company. Give this separate grant `status` and
`export_scope` for `ui/` only. It must bind the same workspace, actor, issuer,
and authority epoch. The renderer can reuse verified source objects after
checking that user's current authorised inventory. The presentation client is
never used for chat mutations or handed to the agent. A separate presentation
grant renders the accepted interface; private UI previews require the main
task grant to cover those UI changes.

A UI customiser can use its main grant for both display and private previews.
That grant needs `export_scope` for presentation reads. It separately needs
the task and mutation permissions appropriate to the user's work. Hosted chat
dispatch requires `execute_task` and a matching live runtime. Definitions and
client configuration cannot create any of these grants.

## Start the UI service

```sh
node bin/company.mjs \
  --config /etc/omos/company-ui.json \
  --companion /opt/omos/lib/company/mcp.mjs \
  --origin https://workspace.example.com \
  --port 3219 \
  --cache /var/cache/omos-ui
```

Select the actual installed companion path. The service listens only on
`127.0.0.1`. Proxy the company UI origin to this port. The cookie is HTTP-only,
secure on HTTPS, and restricted to the same site. Mutations also require the
exact origin and a session-bound CSRF value. Private configuration and keys
are excluded from workspace exports and need a separate protected backup.

## Verify access and interface changes

Sign in as two differently scoped users. Confirm that each recent-conversation
list contains only that actor and grant's tasks. A UI customiser's checkpoint
must change its private preview while the other user retains the accepted UI.
Affected components receive build activity during compilation, followed by the
updated projection or a preview error. Every event delivery rechecks live
authority and the renderer's permission identity. A failed preview keeps the
last working interface; disconnecting removes its event listeners.
Revoking either grant must block further retrieval through that grant. It does
not remove plaintext the recipient has already received.

Presentation reads use the explicit `export_scope` permission. They enforce
scope and revision pins without adding browser rendering reads to an actor's
task dependency set. Actor reads continue to use their normal dependency
tracking. The UI shows completion only after a verified company publication
receipt, and retains partial answers separately from that outcome.

The current company adapter supports task discovery, retained conversations,
new hosted tasks, live native Markdown and tool updates, status subscriptions,
private UI previews, and signed task updates. When the native service advertises
`task_amendments`, steering and follow-up messages retain an authenticated
amendment, stop the old execution owner, and queue independent contract revision.
The current invocation allowance remains in force, and unaffected obligations
are preserved. A literal `continue` does not create an amendment. When
`verification_resume` is advertised and a candidate is retained, it resumes
independent verification without another actor invocation or a live hosted
actor implementation. An interrupted admission receives one signed internal
reconciliation attempt through the existing chat stream.

Owner settings return an explicit unavailable response. The company browser
page shows an availability notice until a scoped browser service is configured.
It does not request or expose the personal host's desktop; floating chat remains
available above that notice. Native input decisions use the trusted browser
shell and a signed, generation-fenced native command. Complete question batches
and their delivery outcomes are retained in Fossil. Cancellation records the
host worker outcome and fences further effects; it does not discard history.
Public activity
is retained in Fossil and replayed through the same text and tool reducer as
personal chats. Bounded pages pin a control revision, finish that snapshot,
and check the live head before accepting completion. Old activity remains
retrievable even when the initial browser display loads only a recent tail.
The personal UI retains its native streaming and browser behavior.
