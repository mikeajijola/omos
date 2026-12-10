// Bound retained events by type. Each delivery checks live user authority and
// the renderer permission identity, including events emitted during a build.
export function relayCompanyProjection({
  artifacts,
  authorize,
  current,
  send,
  failed,
}) {
  const pending = new Map();
  let closed = false,
    draining = false;
  const drain = async () => {
    if (draining || closed) return;
    draining = true;
    try {
      while (pending.size && !closed) {
        const [type, data] = pending.entries().next().value;
        pending.delete(type);
        const auth = await authorize();
        if (!closed && current(auth)) send(type, data);
      }
    } catch {
      if (!closed) {
        close();
        failed();
      }
    } finally {
      draining = false;
    }
  };
  const listeners = [
    ["projection", "projection"],
    ["activity", "ui-activity"],
    ["preview-error", "preview-error"],
  ].map(([name, type]) => {
    const listener = (data) => {
      if (closed) return;
      pending.set(type, data);
      if (type === "preview-error")
        pending.set("ui-activity", { targets: [], phase: "failed" });
      void drain();
    };
    artifacts.on(name, listener);
    return [name, listener];
  });
  const close = () => {
    if (closed) return;
    closed = true;
    pending.clear();
    for (const [name, listener] of listeners) artifacts.off(name, listener);
  };
  return close;
}
