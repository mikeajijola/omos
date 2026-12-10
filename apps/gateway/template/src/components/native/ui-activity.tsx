import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
type Target = {
  source?: string;
  template?: string;
  node?: string;
  record?: string;
};
function selector(target: Target) {
  if (target.template && target.node)
    return `[data-ui-template="${CSS.escape(target.template)}"][data-ui-node="${CSS.escape(target.node)}"]`;
  if (target.record) return `[data-ui-record="${CSS.escape(target.record)}"]`;
  if (target.source) return `[data-ui-source="${CSS.escape(target.source)}"]`;
  return "";
}
export function UIActivity() {
  const [targets, setTargets] = useState<Target[]>([]);
  const [rects, setRects] = useState<DOMRect[]>([]);
  useEffect(() => {
    const receive = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.type === "ui.activity") setTargets(detail.targets || []);
    };
    addEventListener("omos:host-event", receive);
    return () => removeEventListener("omos:host-event", receive);
  }, []);
  useEffect(() => {
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const matched = new Set<Element>();
        for (const target of targets) {
          if (target.source?.endsWith(".css"))
            matched.add(document.getElementById("root")!);
          const query = selector(target);
          if (query)
            document.querySelectorAll(query).forEach((el) => matched.add(el));
        }
        const elements = [...matched].filter(
          (el) =>
            el &&
            ![...matched].some((other) => other !== el && other.contains(el)),
        );
        setRects(
          elements
            .slice(0, 100)
            .map((el) => el.getBoundingClientRect())
            .filter((r) => r.width && r.height),
        );
      });
    };
    measure();
    addEventListener("resize", measure);
    addEventListener("scroll", measure, true);
    const observer = new MutationObserver(measure);
    const root = document.getElementById("root");
    if (root) observer.observe(root, { childList: true, subtree: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      removeEventListener("resize", measure);
      removeEventListener("scroll", measure, true);
    };
  }, [targets]);
  return createPortal(
    <div
      className="ui-update-indicators"
      aria-label={rects.length ? "Updating interface components" : undefined}
    >
      {rects.map((rect, index) => (
        <div
          key={index}
          className="ui-update-sheen"
          style={{
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          }}
        />
      ))}
    </div>,
    document.body,
  );
}
