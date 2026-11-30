// Pure UTF-8 byte-length and code-point-safe truncation utilities (no Node/DOM deps).

export function utf8CodePointLength(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) ?? 0;
    bytes += utf8CodePointLength(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return bytes;
}

/** Truncates from the end keeping a valid UTF-8 prefix of at most `maxBytes` bytes. */
export function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let last = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) ?? 0;
    const width = cp > 0xffff ? 2 : 1;
    const next = bytes + utf8CodePointLength(cp);
    if (next > maxBytes) break;
    bytes = next;
    i += width;
    last = i;
  }
  return text.slice(0, last);
}

/** Keeps the tail of `text` fitting within `maxBytes` UTF-8 bytes on code-point boundaries. */
export function sliceUtf8Tail(text: string, maxBytes: number): { text: string; removedBytes: number } {
  const total = utf8ByteLength(text);
  if (total <= maxBytes) return { text, removedBytes: 0 };
  if (maxBytes <= 0) return { text: "", removedBytes: total };

  // Walk backwards from end by code point.
  let keptBytes = 0;
  let start = text.length;
  for (let i = text.length; i > 0; ) {
    let charStart = i - 1;
    const low = text.charCodeAt(charStart);
    if (low >= 0xdc00 && low <= 0xdfff && charStart > 0) {
      const high = text.charCodeAt(charStart - 1);
      if (high >= 0xd800 && high <= 0xdbff) {
        charStart -= 1;
      }
    }
    const cp = text.codePointAt(charStart) ?? 0;
    const cpBytes = utf8CodePointLength(cp);
    if (keptBytes + cpBytes > maxBytes) break;
    keptBytes += cpBytes;
    start = charStart;
    i = charStart;
  }
  return { text: text.slice(start), removedBytes: total - keptBytes };
}
