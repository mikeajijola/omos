import { test } from "node:test";
import assert from "node:assert/strict";
import { sourceTargets, changingUi } from "../src/ui-activity.mjs";
test("presentation changes name exact nodes and leave unrelated components untouched", () => {
  const old = {
    records: [
      {
        value: {
          id: "template.layout.app-shell",
          type: "template",
          nodes: {
            n1: { props: { className: "old" } },
            n2: { props: { className: "same" } },
          },
        },
      },
    ],
  };
  const next = structuredClone(old);
  next.records[0].value.nodes.n1.props.className = "new";
  assert.deepEqual(sourceTargets(["ui/src/ui.json"], old, next), [
    { template: "template.layout.app-shell", node: "n1" },
  ]);
  assert.deepEqual(sourceTargets(["memory/note.md"], old, next), []);
  const added = structuredClone(old);
  added.records.push({ value: { id: "nav.browser", type: "navigation" } });
  assert.deepEqual(sourceTargets(["ui/src/ui.json"], old, added), [
    { template: "template.layout.app-shell", node: "n24" },
  ]);
});
test("only running UI mutations receive an activity target", () => {
  const write = {
    title: "fossil_workspace",
    status: "running",
    data: { path: "ui/src/components/layout/app-shell.tsx", action: "write" },
  };
  assert.deepEqual(changingUi([write]), [{ source: write.data.path }]);
  for (const tool of [
    { ...write, status: "denied" },
    { ...write, data: { ...write.data, action: "read" } },
    { ...write, data: { path: "memory/note.md", action: "write" } },
  ])
    assert.deepEqual(changingUi([tool]), []);
});
