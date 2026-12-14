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

const INTERNAL_XML_TAG_NAMES =
  "thread_repo_status|branch_handoff|omos_realisation_assignment|vault_login_hint|browser_help_hint|company_promotion_hint|personal_uploads|uploaded_files|group_speaker_context|system-reminder|system-update";

const INTERNAL_XML_BLOCKS_RE = new RegExp(
  `<(?:${INTERNAL_XML_TAG_NAMES})\\b[^>]*>[\\s\\S]*?<\\/(?:${INTERNAL_XML_TAG_NAMES})>`,
  "gi",
);
const LEADING_UNCLOSED_XML_RE = new RegExp(
  `^\\s*<(?:${INTERNAL_XML_TAG_NAMES})\\b[^>]*>[\\s\\S]*$`,
  "i",
);
const LEADING_OPEN_XML_TAG_RE = new RegExp(
  `^\\s*<(?:${INTERNAL_XML_TAG_NAMES})\\b[^>]*>`,
  "i",
);
const SPEAKER_PREFIX_RE = /^\s*\[(?:Speaker|Trust|Channel|From):[^\]]*\]\s*/i;

export function stripInternalPromptWrappers(text) {
  if (typeof text !== "string") return "";
  let s = text.replace(INTERNAL_XML_BLOCKS_RE, " ");
  // Handle truncated native preview strings where the opening tag was cut off before closing tag.
  if (LEADING_UNCLOSED_XML_RE.test(s)) {
    const afterCloseBracket = s.replace(LEADING_OPEN_XML_TAG_RE, "");
    // If nothing looks like an actual user prompt after the truncated tag, drop it cleanly.
    if (
      /^(?:\s*$|[\s\S]{0,60}(?:Isolated\s+stream\s+branch|The\s+following\s+streams|Focus\s+strictly|Your\s+central\s+company\s+promotion|For\s+logins,\s+passwords|If\s+authentication,\s+login|If\s+a\s+CAPTCHA|Group\s+speaker:|Shared\s+group\s+context))/i.test(
        afterCloseBracket,
      )
    ) {
      return "";
    }
    s = afterCloseBracket;
  }
  while (SPEAKER_PREFIX_RE.test(s)) {
    s = s.replace(SPEAKER_PREFIX_RE, "");
  }
  return s.trim();
}
