import { describe, expect, it } from "vitest";
import { normalizeGitHubStatus, summarizeCiChecks } from "@/lib/ci-status";

describe("normalizeGitHubStatus", () => {
  it("maps non-completed statuses to pending", () => {
    expect(normalizeGitHubStatus("queued", null)).toBe("pending");
    expect(normalizeGitHubStatus("in_progress", null)).toBe("pending");
    expect(normalizeGitHubStatus("waiting", null)).toBe("pending");
    expect(normalizeGitHubStatus("pending", "success")).toBe("pending");
  });

  it("maps completed conclusions to passing, failing, or neutral", () => {
    expect(normalizeGitHubStatus("completed", "success")).toBe("passing");
    expect(normalizeGitHubStatus("completed", "failure")).toBe("failing");
    expect(normalizeGitHubStatus("completed", "timed_out")).toBe("failing");
    expect(normalizeGitHubStatus("completed", "startup_failure")).toBe("failing");
    expect(normalizeGitHubStatus("completed", "action_required")).toBe("failing");
    expect(normalizeGitHubStatus("completed", "neutral")).toBe("neutral");
    expect(normalizeGitHubStatus("completed", "skipped")).toBe("neutral");
    expect(normalizeGitHubStatus("completed", "cancelled")).toBe("neutral");
    expect(normalizeGitHubStatus("completed", "stale")).toBe("neutral");
  });
});

describe("summarizeCiChecks", () => {
  it("computes counts and overall status precedence", () => {
    expect(summarizeCiChecks([])).toEqual({
      overallStatus: "none",
      total: 0,
      passing: 0,
      failing: 0,
      pending: 0,
      neutral: 0,
    });

    expect(
      summarizeCiChecks([
        { normalizedStatus: "passing" },
        { normalizedStatus: "neutral" },
        { normalizedStatus: "failing" },
        { normalizedStatus: "pending" },
      ])
    ).toEqual({
      overallStatus: "failing",
      total: 4,
      passing: 1,
      failing: 1,
      pending: 1,
      neutral: 1,
    });

    expect(
      summarizeCiChecks([
        { normalizedStatus: "passing" },
        { normalizedStatus: "pending" },
      ]).overallStatus
    ).toBe("pending");

    expect(
      summarizeCiChecks([
        { normalizedStatus: "passing" },
        { normalizedStatus: "neutral" },
      ]).overallStatus
    ).toBe("passing");

    expect(summarizeCiChecks([{ normalizedStatus: "neutral" }]).overallStatus).toBe(
      "neutral"
    );
  });
});
