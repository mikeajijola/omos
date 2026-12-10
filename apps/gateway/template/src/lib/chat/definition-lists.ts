// The CLI accepts an adjacent term followed by ': ' definitions. Transform
// parsed inline nodes, never raw HTML, so code and links retain their grammar.
type Node = {
  type: string;
  value?: string;
  children?: Node[];
  data?: { hName: string };
};
function lines(children: Node[]) {
  const result: Node[][] = [[]];
  for (const child of children) {
    if (child.type === "text") {
      const parts = (child.value || "").split("\n");
      parts.forEach((value, index) => {
        if (index) result.push([]);
        if (value) result.at(-1)!.push({ ...child, value });
      });
    } else result.at(-1)!.push(child);
  }
  return result;
}
export function definitionLists() {
  return (tree: Node) => {
    const visit = (parent: Node) => {
      if (!parent.children) return;
      parent.children = parent.children.map((child) => {
        if (child.type !== "paragraph") {
          visit(child);
          return child;
        }
        const rows = lines(child.children || []);
        if (rows.length < 2 || !rows[0].length) return child;
        const definitions: Node[] = [];
        for (const row of rows.slice(1)) {
          const first = row[0];
          if (first?.type !== "text" || !/^:[ \t]+/.test(first.value || ""))
            return child;
          if (!first.value!.replace(/^:[ \t]+/, "").trim() && row.length === 1)
            return child;
          definitions.push({
            type: "definitionDescription",
            data: { hName: "dd" },
            children: [
              { ...first, value: first.value!.replace(/^:[ \t]+/, "") },
              ...row.slice(1),
            ],
          });
        }
        return {
          type: "definitionList",
          data: { hName: "dl" },
          children: [
            {
              type: "definitionTerm",
              data: { hName: "dt" },
              children: rows[0],
            },
            ...definitions,
          ],
        };
      });
    };
    visit(tree);
  };
}
