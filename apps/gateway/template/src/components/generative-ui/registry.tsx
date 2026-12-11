import { useShowToolTraces } from "../../lib/ui/tool-trace-pref";

type Tool = {
  id?: string;
  title?: string;
  status?: string;
  data?: {
    path?: string;
    action?: string;
    progress?: string;
    summary?: string;
    output?: string;
  };
};
export function GenerativeUI({
  components = [],
  component,
  showTraces,
  isRunning = false,
  suppressLivePill = false,
}: {
  components?: Tool[];
  component?: Tool;
  showTraces?: boolean;
  isRunning?: boolean;
  suppressLivePill?: boolean;
  onApproval?: () => void;
}) {
  const [prefShowTraces] = useShowToolTraces();
  const tracesEnabled = showTraces ?? prefShowTraces;
  const tools = component ? [component] : components;
  const hasRunningTool = tools.some((tool) => tool.status === "running");

  if (!tracesEnabled) {
    if (!suppressLivePill && (isRunning || hasRunningTool)) {
      return (
        <div
          className="tool-activity-pill"
          aria-label="Agent activity"
          role="status"
          aria-live="polite"
        >
          <span className="tool-indicator tool-running" aria-hidden="true" />
          <span>Working on your request…</span>
        </div>
      );
    }
    return null;
  }

  if (!tools.length) return null;
  return (
    <div
      className="tool-activity"
      aria-label="Agent activity"
      role="log"
      aria-live="polite"
      aria-relevant="additions text"
    >
      {tools.map((tool, index) => {
        const failed = ["denied", "failed", "error", "cancelled"].includes(
          tool.status || "",
        );
        const label = [
          tool.title || "Tool activity",
          tool.data?.action,
          tool.data?.path || tool.data?.progress?.trim(),
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <details
            className={`tool-card ${failed ? "tool-failed" : ""}`}
            key={tool.id || index}
            open={failed || undefined}
          >
            <summary>
              <span
                className={`tool-indicator ${tool.status === "running" ? "tool-running" : ""}`}
                aria-hidden="true"
              />
              <span title={label}>{label}</span>
              <small>{tool.status || "completed"}</small>
            </summary>
            {tool.data?.summary && (
              <p role={failed ? "alert" : undefined}>{tool.data.summary}</p>
            )}
            {tool.data?.output && <pre>{tool.data.output}</pre>}
            {tool.data?.path && <code>{tool.data.path}</code>}
          </details>
        );
      })}
    </div>
  );
}
