export interface TruncateResult {
  content: string;
  truncated: boolean;
  originalBytes: number;
  storedBytes: number;
}

export function truncateUtf8Tail(text: string, maxBytes: number): TruncateResult {
  const originalBuffer = Buffer.from(text, "utf8");
  const originalBytes = originalBuffer.byteLength;
  if (originalBytes <= maxBytes) {
    return { content: text, truncated: false, originalBytes, storedBytes: originalBytes };
  }

  const markerPrefix = `...[truncated ${originalBytes - maxBytes} bytes; showing tail]...\n`;
  const markerBytes = Buffer.byteLength(markerPrefix, "utf8");

  if (maxBytes <= markerBytes) {
    const slice = originalBuffer.subarray(originalBytes - maxBytes);
    const content = slice.toString("utf8");
    return {
      content,
      truncated: true,
      originalBytes,
      storedBytes: Buffer.byteLength(content, "utf8"),
    };
  }

  const bodyBudget = maxBytes - markerBytes;
  const tailSlice = originalBuffer.subarray(originalBytes - bodyBudget);
  let tailText = tailSlice.toString("utf8");

  if (tailText.startsWith("\uFFFD")) {
    tailText = tailText.slice(1);
  }

  const content = `${markerPrefix}${tailText}`;
  return {
    content,
    truncated: true,
    originalBytes,
    storedBytes: Buffer.byteLength(content, "utf8"),
  };
}

export function truncateUtf8Head(text: string, maxBytes: number): TruncateResult {
  const originalBuffer = Buffer.from(text, "utf8");
  const originalBytes = originalBuffer.byteLength;
  if (originalBytes <= maxBytes) {
    return { content: text, truncated: false, originalBytes, storedBytes: originalBytes };
  }

  const markerSuffix = `\n...[truncated ${originalBytes - maxBytes} bytes]...`;
  const markerBytes = Buffer.byteLength(markerSuffix, "utf8");

  if (maxBytes <= markerBytes) {
    const content = originalBuffer.subarray(0, maxBytes).toString("utf8");
    return {
      content,
      truncated: true,
      originalBytes,
      storedBytes: Buffer.byteLength(content, "utf8"),
    };
  }

  const bodyBudget = maxBytes - markerBytes;
  let headText = originalBuffer.subarray(0, bodyBudget).toString("utf8");
  if (headText.endsWith("\uFFFD")) {
    headText = headText.slice(0, -1);
  }

  const content = `${headText}${markerSuffix}`;
  return {
    content,
    truncated: true,
    originalBytes,
    storedBytes: Buffer.byteLength(content, "utf8"),
  };
}
