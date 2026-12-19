import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/config/env";
import { GitHubClient } from "@/services/github-client";

const baseConfig = loadConfig({
  GITHUB_TOKEN: "test-token",
  GITHUB_OWNER: "Vedant-Manjrekar",
  GITHUB_REPO: "Task_Flow_API",
  DATABASE_PATH: ":memory:",
  MAX_LOG_ZIP_BYTES: "1024",
});

describe("GitHubClient", () => {
  it("fetches open pull requests with auth header and pagination", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      number: i + 1,
      state: "open",
      title: `PR ${i + 1}`,
      body: null,
      html_url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${i + 1}`,
      user: { login: "octocat" },
      head: { ref: "feat", sha: `sha-${i + 1}` },
      base: { ref: "main", sha: "base-sha" },
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    }));

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(page1), { status: 200 })
      )
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }));

    const client = new GitHubClient(baseConfig, fetchMock);
    const prs = await client.fetchOpenPullRequests();

    expect(prs).toHaveLength(100);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstHeaders = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    expect(firstHeaders.Authorization).toBe("Bearer test-token");
  });

  it("follows cross-origin log redirects without forwarding auth header", async () => {
    const zip = new JSZip();
    zip.file("job/1_step.txt", "hello logs");
    const zipBytes = await zip.generateAsync({ type: "uint8array" });

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://pipelines.actions.githubusercontent.com/signed-zip" },
        })
      )
      .mockResolvedValueOnce(new Response(Buffer.from(zipBytes), { status: 200 }));

    const client = new GitHubClient(baseConfig, fetchMock);
    const result = await client.downloadWorkflowRunLogsZip(999);

    expect(result.outcome).toBe("ok");
    if (result.outcome === "ok") {
      expect(result.buffer.byteLength).toBeGreaterThan(0);
    }
    const redirectHeaders = fetchMock.mock.calls[1][1]?.headers as Record<string, string>;
    expect(redirectHeaders.Authorization).toBeUndefined();
  });

  it("handles missing (404), expired (410), and oversized log archives gracefully", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
      .mockResolvedValueOnce(new Response("Gone", { status: 410 }))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 200,
          headers: { "content-length": "4096" },
        })
      );

    const client = new GitHubClient(baseConfig, fetchMock);

    const missing = await client.downloadWorkflowRunLogsZip(1);
    expect(missing.outcome).toBe("missing");

    const expired = await client.downloadWorkflowRunLogsZip(2);
    expect(expired.outcome).toBe("expired");

    const oversized = await client.downloadWorkflowRunLogsZip(3);
    expect(oversized.outcome).toBe("error");
    if (oversized.outcome === "error") {
      expect(oversized.statusCode).toBe(413);
    }
  });
});
