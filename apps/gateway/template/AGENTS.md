# Workspace interface

This is the workspace-owned OmniSeedOS frontend. The external omos host owns agent execution, saved sessions, permissions, contracts and publication.

The CLI agent runs outside this repository. This interface projects the capabilities and live execution state of that same agent; it does not run a separate agent or own a competing product database.

Read and edit these files through fossil_workspace on the current task branch. All pages, React components, styles, assets and presentation definitions are editable here. Use branches, previews, retained evidence and revision restoration to recover from mistakes. Keep the native bridge contract and renderer identity compatible.

When a requested interface needs an existing CLI capability that the host has not exposed, implement the missing host adapter using the available coding tools within the user's requested scope. External host source lives in omos-ui outside this artifact tree. A missing adapter is implementation work, not a prohibition on continuing. Keep host source changes versioned in its Git repository, test them, and restart the host when needed. Preserve native execution, permissions, independent assessments, publication receipts and the recovery interface. Interface metadata itself cannot grant permissions or manufacture host receipts.

The existing BrowserOS neo desktop is exposed by GET /api/native/browser through hostFetch. The workspace Browser component uses notify("browser.surface", { visible: true, rect: { x, y, width, height } }) to project that live desktop at its element's viewport bounds, and visible: false on unmount. The parent host supplies the authenticated desktop and forwards browser.status events through omos:host-event. Reuse this browser session rather than starting a replacement.

The host compiles checkpointed UI source and presents a private preview. The build receipt covers compilation only. Inspect the rendered preview with an available browser capability before claiming visual correctness. Independent completion review and publication remain required. A failed preview retains the last working interface. Source changes invalidate earlier build evidence.

The initial UI reuses the SaaS shell, chat and Work components. Keep their existing interaction patterns unless the user requests a change. Advanced repository details belong in Settings.

For restoration, use fossil_workspace with action restore_ui and the exact historical revision. This restores the UI tree on the task branch without changing other workspace records.
