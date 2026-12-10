// Coalesce text fragments into one display update per frame. Flush boundaries
// preserve their ordering relative to snapshots, replacements and completion.
export function streamTextBatcher(
  append: (id: string, text: string) => void,
  schedule = (callback: () => void) => {
    const frame = requestAnimationFrame(callback);
    const deadline = setTimeout(callback, 32);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(deadline);
    };
  },
) {
  let id = "",
    text = "",
    cancel: (() => void) | undefined;
  function flush() {
    cancel?.();
    cancel = undefined;
    if (!text) return;
    const value = text,
      target = id;
    text = "";
    id = "";
    append(target, value);
  }
  return {
    push(target: string, value: string) {
      if (text && target !== id) flush();
      id = target;
      text += value;
      if (!cancel) cancel = schedule(flush);
    },
    flush,
    cancel() {
      cancel?.();
      cancel = undefined;
      text = "";
      id = "";
    },
  };
}
