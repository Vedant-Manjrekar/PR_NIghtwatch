import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { extractWorkflowLogsZip } from "@/services/log-extractor";

describe("extractWorkflowLogsZip", () => {
  it("extracts text log files in deterministic order", async () => {
    const zip = new JSZip();
    zip.folder("build");
    zip.file("build/2_Test.txt", "Tests passed\n");
    zip.file("build/1_Install.txt", "npm ci\n");
    const buffer = await zip.generateAsync({ type: "nodebuffer" });

    const result = await extractWorkflowLogsZip(buffer, {
      maxExtractedLogBytes: 10000,
      maxLogFileBytes: 5000,
    });

    expect(result.truncated).toBe(false);
    expect(result.files.map((f) => f.path)).toEqual([
      "build/1_Install.txt",
      "build/2_Test.txt",
    ]);
    expect(result.files[0].content).toBe("npm ci\n");
    expect(result.files[1].content).toBe("Tests passed\n");
  });

  it("truncates oversized log files while preserving tail lines", async () => {
    const zip = new JSZip();
    const largeLog = `${"INFO line\n".repeat(100)}ERROR: Assertion failed at line 42\n`;
    zip.file("test/1_Run.txt", largeLog);
    const buffer = await zip.generateAsync({ type: "nodebuffer" });

    const result = await extractWorkflowLogsZip(buffer, {
      maxExtractedLogBytes: 250,
      maxLogFileBytes: 200,
    });

    expect(result.truncated).toBe(true);
    expect(result.files).toHaveLength(1);
    expect(result.files[0].truncated).toBe(true);
    expect(result.files[0].storedBytes).toBeLessThanOrEqual(200);
    expect(result.files[0].content).toContain("truncated");
    expect(result.files[0].content).toContain("ERROR: Assertion failed at line 42");
  });

  it("skips binary files and rejects corrupt ZIP archives", async () => {
    const zip = new JSZip();
    zip.file("bin/artifact.bin", Buffer.from([0x00, 0x01, 0x02, 0x03]));
    zip.file("build/log.txt", "ok\n");
    const buffer = await zip.generateAsync({ type: "nodebuffer" });

    const result = await extractWorkflowLogsZip(buffer, {
      maxExtractedLogBytes: 1000,
      maxLogFileBytes: 1000,
    });
    expect(result.files).toHaveLength(1);
    expect(result.files[0].path).toBe("build/log.txt");

    await expect(
      extractWorkflowLogsZip(Buffer.from("not-a-zip"), {
        maxExtractedLogBytes: 1000,
        maxLogFileBytes: 1000,
      })
    ).rejects.toThrow("Unable to parse workflow logs ZIP archive");
  });
});
