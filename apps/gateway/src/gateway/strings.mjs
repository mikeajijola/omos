// Flat UTF-8 string helpers. V8 represents `str.slice(...)` as a SlicedString
// pinning its parent and `(a + b).slice(-N)` as a ConsString -> SlicedString
// chain that resists flattening until JSON.stringify / Buffer.byteLength,
// exhausting the V8 heap inside v8::internal::String::SlowFlatten on streaming
// command output or long session event replays.

export function flattenUtf8(value) {
  if (!value) return "";
  const buf = Buffer.isBuffer(value)
    ? value
    : Buffer.from(String(value), "utf8");
  return buf.toString("utf8");
}

export function tailUtf8(prev, next, maxBytes) {
  const a = prev
    ? Buffer.isBuffer(prev)
      ? prev
      : Buffer.from(String(prev), "utf8")
    : Buffer.alloc(0);
  const b = next
    ? Buffer.isBuffer(next)
      ? next
      : Buffer.from(String(next), "utf8")
    : Buffer.alloc(0);
  if (a.length === 0 && b.length === 0) return "";
  let combined;
  if (b.length >= maxBytes) {
    combined = b.subarray(b.length - maxBytes);
  } else if (a.length + b.length <= maxBytes) {
    combined = a.length === 0 ? b : b.length === 0 ? a : Buffer.concat([a, b]);
  } else {
    const keepA = maxBytes - b.length;
    combined = Buffer.concat([a.subarray(a.length - keepA), b], maxBytes);
  }
  let start = 0;
  if (a.length + b.length > maxBytes) {
    while (
      start < combined.length &&
      start < 3 &&
      (combined[start] & 0xc0) === 0x80
    ) {
      start++;
    }
  }
  return combined.subarray(start).toString("utf8");
}
