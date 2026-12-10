"use client";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { useUITemplate } from "../layout/ui-projection-context";

/** The executable element supplies only registered bindings. Company records
 * supply presentation and composition. Bound props (handlers, authority flags,
 * values, refs and destinations) cannot be overwritten by a presentation edit. */
export function ProjectedElement({
  template,
  node,
  count,
  element,
  ...injected
}: {
  template: string;
  node: string;
  count: number;
  element: ReactElement<{ children?: ReactNode }>;
  [key: string]: unknown;
}) {
  const definition = useUITemplate(template);
  const record = definition?.nodes[node];
  if (!record)
    return (
      <span role="alert">
        Interface definition unavailable: {template}/{node}
      </span>
    );
  if (record.enabled === false) return null;
  const bound = element.props as { children?: ReactNode };
  const slots =
    count === 0
      ? []
      : count === 1
        ? [bound.children]
        : (bound.children as ReactNode[]);
  const children = record.children.map((child) =>
    "text" in child ? child.text : slots[child.slot],
  );
  const props: Record<string, unknown> = {
    ...bound,
    ...record.props,
    ...injected,
    "data-ui-template": template,
    "data-ui-node": node,
    "data-ui-source":
      "ui/src/components/" +
      template.replace(/^template\./, "").replaceAll(".", "/") +
      ".tsx",
  };
  // Slot primitives such as Radix inject handlers into their child. Preserve the
  // controller handler too, rather than swallowing either side of that contract.
  for (const [key, handler] of Object.entries(injected)) {
    const original = (bound as Record<string, unknown>)[key];
    if (
      /^on[A-Z]/.test(key) &&
      typeof handler === "function" &&
      typeof original === "function"
    )
      props[key] = (...args: unknown[]) => {
        original(...args);
        handler(...args);
      };
  }
  return children.length
    ? cloneElement(element, props, ...children)
    : cloneElement(element, { ...props, children: undefined });
}
