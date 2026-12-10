import { z } from "zod";
/** Records choose from this bounded vocabulary. Endpoints still enforce access. */
export const workBindingsSchema = z
  .object({
    query: z.literal("work.list"),
    kind: z.enum(["work", "artifact"]),
    title: z.string().max(200),
    description: z.string().max(2000),
    filters: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9_-]*$/),
            label: z.string().max(100),
            statuses: z.array(z.string().max(100)).max(20),
            action: z.literal("filter.select"),
          })
          .strict(),
      )
      .min(1)
      .max(20),
    actions: z
      .object({
        open: z.enum(["work.open", "artifact.open"]),
        download: z.literal("artifact.download").nullable(),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (new Set(value.filters.map((f) => f.id)).size !== value.filters.length)
      ctx.addIssue({ code: "custom", message: "Duplicate work filter" });
  });
export type WorkBindings = z.infer<typeof workBindingsSchema>;
export function workQuery(binding: WorkBindings["query"], id?: string) {
  if (binding !== "work.list") throw new Error("Unknown work query");
  return id ? `/api/work?id=${encodeURIComponent(id)}` : "/api/work";
}
export function safeDecodeId(value?: string): string {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
export function matchesWorkItemId(
  nodeId: string,
  routeId?: string,
  nodePath?: unknown,
): boolean {
  if (!routeId) return false;
  if (nodeId === routeId) return true;
  const decodedRoute = safeDecodeId(routeId);
  if (nodeId === decodedRoute || safeDecodeId(nodeId) === decodedRoute)
    return true;
  if (typeof nodePath === "string" && nodePath) {
    return nodePath === routeId || nodePath === decodedRoute;
  }
  return false;
}
export function workSectionLabel(section: "work" | "artifacts"): string {
  return section === "artifacts" ? "documents" : "work";
}
export function workAction(
  binding: WorkBindings["actions"]["open"] | "artifact.download",
  id?: string,
) {
  const base =
    binding === "work.open"
      ? "/work"
      : binding === "artifact.open"
        ? "/artifacts"
        : "/api/artifacts";
  if (binding === "artifact.download" && !id)
    throw new Error("Document identity required");
  let normalized = id;
  if (normalized) {
    const decoded = safeDecodeId(normalized);
    if (decoded !== normalized && encodeURIComponent(decoded) === normalized)
      normalized = decoded;
  }
  return `${base}${normalized ? `/${encodeURIComponent(normalized)}` : ""}${binding === "artifact.download" ? "/download" : ""}`;
}
export function matchesWorkFilter(
  bindings: WorkBindings,
  filterId: string,
  status: unknown,
) {
  const filter =
    bindings.filters.find((f) => f.id === filterId) ?? bindings.filters[0];
  return (
    filter.statuses.length === 0 || filter.statuses.includes(String(status))
  );
}
