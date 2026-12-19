import JSZip from "jszip";
import { truncateUtf8Tail } from "@/lib/text";
import type { ExtractedLogFile } from "@/types/domain";

export interface LogExtractionOptions {
  maxExtractedLogBytes: number;
  maxLogFileBytes: number;
}

export interface LogExtractionResult {
  files: ExtractedLogFile[];
  totalOriginalBytes: number;
  totalStoredBytes: number;
  truncated: boolean;
}

function isProbablyBinary(buffer: Uint8Array): boolean {
  const sampleLength = Math.min(buffer.byteLength, 512);
  for (let i = 0; i < sampleLength; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

export async function extractWorkflowLogsZip(
  zipBuffer: Buffer,
  options: LogExtractionOptions
): Promise<LogExtractionResult> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBuffer);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Invalid ZIP archive";
    throw new Error(`Unable to parse workflow logs ZIP archive: ${reason}`);
  }

  const entryPaths = Object.keys(zip.files)
    .filter((entryPath) => !zip.files[entryPath].dir)
    .sort((a, b) => a.localeCompare(b));

  const files: ExtractedLogFile[] = [];
  let remainingBudget = options.maxExtractedLogBytes;
  let totalOriginalBytes = 0;
  let totalStoredBytes = 0;
  let anyTruncated = false;

  for (const entryPath of entryPaths) {
    const entry = zip.files[entryPath];
    const rawBytes = await entry.async("uint8array");
    const originalBytes = rawBytes.byteLength;
    totalOriginalBytes += originalBytes;

    if (isProbablyBinary(rawBytes)) {
      anyTruncated = true;
      continue;
    }

    if (remainingBudget <= 0) {
      anyTruncated = true;
      continue;
    }

    const rawText = Buffer.from(rawBytes).toString("utf8");
    const fileBudget = Math.min(options.maxLogFileBytes, remainingBudget);
    const { content, truncated } = truncateUtf8Tail(rawText, fileBudget);
    const storedBytes = Buffer.byteLength(content, "utf8");

    remainingBudget = Math.max(0, remainingBudget - storedBytes);
    totalStoredBytes += storedBytes;
    if (truncated) {
      anyTruncated = true;
    }

    files.push({
      path: entryPath,
      originalBytes,
      storedBytes,
      truncated,
      content,
    });
  }

  return {
    files,
    totalOriginalBytes,
    totalStoredBytes,
    truncated: anyTruncated,
  };
}
