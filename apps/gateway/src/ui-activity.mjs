// Presentation references only. These never authorize execution or publication.
export function sourceTargets(paths, before, after) {
  const targets = [];
  for (const source of paths) {
    if (!source.startsWith("ui/")) continue;
    if (source === "ui/src/ui.json" && before && after) {
      const old = new Map(before.records.map((r) => [r.value.id, r.value]));
      for (const { value } of after.records) {
        const previous = old.get(value.id);
        if (JSON.stringify(previous) === JSON.stringify(value)) continue;
        if (value.type === "template") {
          for (const [node, definition] of Object.entries(value.nodes))
            if (
              JSON.stringify(previous?.nodes?.[node]) !==
              JSON.stringify(definition)
            )
              targets.push({ template: value.id, node });
          for (const node of Object.keys(previous?.nodes || {}))
            if (!(node in value.nodes))
              targets.push({ template: value.id, node });
        } else if (value.type === "navigation" && !previous)
          targets.push({ template: "template.layout.app-shell", node: "n24" });
        else targets.push({ record: value.id });
        old.delete(value.id);
      }
      for (const [id, value] of old)
        if (!after.records.some((r) => r.value.id === id))
          targets.push({ record: value.id });
    } else if (source !== "ui/src/ui.json") targets.push({ source });
  }
  return targets;
}
export function changingUi(tools) {
  return tools
    .filter(
      (tool) =>
        tool.status === "running" &&
        ((tool.title === "fossil_workspace" && tool.data?.action === "write") ||
          ["write_file", "edit_file"].includes(tool.title)) &&
        tool.data?.path?.startsWith("ui/"),
    )
    .map((tool) => ({ source: tool.data.path }));
}
