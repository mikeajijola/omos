import { createContext, useContext } from "react";
import type { UIRecord } from "../../lib/ui/contracts";
import { projection } from "../../bridge/client";
const Context = createContext(projection);
export function UIProjectionProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  return <Context.Provider value={projection}>{children}</Context.Provider>;
}
export function useUIProjection() {
  return { projection: useContext(Context), error: "" };
}
export function useUITemplate(id: string) {
  return useContext(Context)
    .records.map((r) => r.value)
    .find(
      (r): r is Extract<UIRecord, { type: "template" }> =>
        r.type === "template" && r.id === id,
    );
}
export function useUIConfiguration(name: string) {
  return useContext(Context)
    .records.map((r) => r.value)
    .find(
      (r): r is Extract<UIRecord, { type: "configuration" }> =>
        r.type === "configuration" && r.name === name,
    );
}
export function UIProjectionNotice() {
  return (
    <div role="alert">
      The workspace interface could not load. Use the protected recovery
      control.
    </div>
  );
}
