import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictError } from "@/lib/errors";
import {
  derivePrActionState,
  type PrActionStateInput,
} from "@/lib/dashboard/pr-action-state";
import { createSingleFlight } from "@/lib/dashboard/single-flight";
import { POST } from "@/app/api/approvals/route";
import { resumePrNightwatchWorkflow } from "../omega/run";

vi.mock("../omega/run", () => ({
  resumePrNightwatchWorkflow: vi.fn(),
}));

const RUN_ID = "run-approval-1";

function approvedInput(overrides: Partial<PrActionStateInput> = {}): PrActionStateInput {
  return {
    runStatus: "waiting_approval",
    currentStage: "push_approval",
    approvalDecision: null,
    verificationStatus: "passed",
    qualityGateStatus: "passed",
    qualityGatePassed: true,
    hasProposedFix: true,
    pushStatus: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    ...overrides,
  };
}

function approvalRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://localhost:3000/api/approvals", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("PR approval action state", () => {
  it("offers Approve & Push and Reject for a pending approval", () => {
    const state = derivePrActionState(approvedInput());
    expect(state.kind).toBe("awaiting_approval");
    expect(state.canApprove).toBe(true);
    expect(state.headline).toMatch(/approval/i);
    expect(state.explanation).toMatch(/approval is required before/i);
    expect(state.explanation).toMatch(/never|nothing/i);
  });

  it("shows resulting status instead of buttons after rejection", () => {
    const state = derivePrActionState(
      approvedInput({ runStatus: "succeeded", approvalDecision: "rejected" })
    );
    expect(state.kind).toBe("rejected");
    expect(state.canApprove).toBe(false);
    expect(state.explanation).toMatch(/no push/i);
  });

  it("shows resulting status instead of buttons after approval", () => {
    const approved = derivePrActionState(approvedInput({ approvalDecision: "approved" }));
    expect(approved.kind).toBe("approved");
    expect(approved.canApprove).toBe(false);
  });

  it("shows the pushed outcome and never claims a merge", () => {
    const state = derivePrActionState(
      approvedInput({
        runStatus: "succeeded",
        approvalDecision: "approved",
        pushStatus: "pushed",
      })
    );
    expect(state.kind).toBe("pushed");
    expect(state.canApprove).toBe(false);
    expect(state.explanation).toMatch(/never merges/i);
  });

  it("explains why approval is unavailable when verification failed", () => {
    const state = derivePrActionState(
      approvedInput({
        runStatus: "failed",
        verificationStatus: "failed",
        lastErrorCode: "VERIFICATION_NOT_PASSED",
      })
    );
    expect(state.kind).toBe("blocked_verification");
    expect(state.canApprove).toBe(false);
    expect(state.explanation).toMatch(/verification has not passed/i);
    expect(state.explanation).toMatch(/Recorded verification result: failed/);
  });

  it("explains why approval is unavailable when the SonarQube quality gate failed", () => {
    const state = derivePrActionState(
      approvedInput({
        runStatus: "failed",
        qualityGateStatus: "failed",
        qualityGatePassed: false,
        lastErrorCode: "QUALITY_GATE_NOT_PASSED",
      })
    );
    expect(state.kind).toBe("blocked_quality_gate");
    expect(state.canApprove).toBe(false);
    expect(state.explanation).toMatch(/SonarQube quality gate has not passed/i);
    expect(state.explanation).toMatch(/Recorded SonarQube quality gate result: failed/);
  });

  it("does not offer approval when verification or quality gate results are missing", () => {
    const noVerification = derivePrActionState(
      approvedInput({ verificationStatus: null, qualityGateStatus: null, qualityGatePassed: null })
    );
    expect(noVerification.kind).toBe("blocked_verification");
    expect(noVerification.canApprove).toBe(false);
    expect(noVerification.explanation).toMatch(/No verification result is recorded/);

    const noGate = derivePrActionState(
      approvedInput({ qualityGateStatus: null, qualityGatePassed: null })
    );
    expect(noGate.kind).toBe("blocked_quality_gate");
    expect(noGate.canApprove).toBe(false);
    expect(noGate.explanation).toMatch(/No SonarQube quality gate result is recorded/);
  });

  it("does not offer approval when there is no proposed fix", () => {
    const state = derivePrActionState(approvedInput({ hasProposedFix: false }));
    expect(state.kind).toBe("no_proposed_fix");
    expect(state.canApprove).toBe(false);
  });

  it("shows the current execution status while the workflow is running", () => {
    const state = derivePrActionState(approvedInput({ runStatus: "running", currentStage: "verification" }));
    expect(state.kind).toBe("running");
    expect(state.canApprove).toBe(false);
    expect(state.explanation).toMatch(/running.*verification/);
  });

  it("reports push failure as the resulting status", () => {
    const state = derivePrActionState(
      approvedInput({
        runStatus: "failed",
        approvalDecision: "approved",
        pushStatus: "failed",
        lastErrorMessage: "branch moved",
      })
    );
    expect(state.kind).toBe("push_failed");
    expect(state.canApprove).toBe(false);
    expect(state.explanation).toMatch(/branch moved/);
  });
});

describe("approval decision API delegation", () => {
  beforeEach(() => {
    vi.mocked(resumePrNightwatchWorkflow).mockReset();
  });

  it("delegates approval to the existing resume workflow", async () => {
    vi.mocked(resumePrNightwatchWorkflow).mockResolvedValue({
      runId: RUN_ID,
      workflowId: "pr-nightwatch",
      status: "succeeded",
      output: { status: "completed" },
      runStorePath: "/tmp/run-store.json",
      steps: [],
    });

    const response = await POST(
      approvalRequest({ runId: RUN_ID, decision: "approved", reason: "verified locally" })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      runId: RUN_ID,
      status: "succeeded",
      decision: "approved",
    });
    expect(resumePrNightwatchWorkflow).toHaveBeenCalledTimes(1);
    expect(resumePrNightwatchWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: RUN_ID,
        approved: true,
        reason: "verified locally",
        approvedBy: "dashboard-operator",
      })
    );
  });

  it("delegates rejection to the existing resume workflow", async () => {
    vi.mocked(resumePrNightwatchWorkflow).mockResolvedValue({
      runId: RUN_ID,
      workflowId: "pr-nightwatch",
      status: "failed",
      output: { status: "rejected" },
      runStorePath: "/tmp/run-store.json",
      steps: [],
    });

    const response = await POST(approvalRequest({ runId: RUN_ID, decision: "rejected" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      runId: RUN_ID,
      status: "failed",
      decision: "rejected",
    });
    expect(resumePrNightwatchWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ runId: RUN_ID, approved: false })
    );
  });

  it("surfaces verification refusal and never calls the push agent directly", async () => {
    vi.mocked(resumePrNightwatchWorkflow).mockRejectedValue(
      new ConflictError(
        "Refusing to resume: authoritative verification evidence is missing or not passed",
        { code: "VERIFICATION_NOT_PASSED" }
      )
    );

    const response = await POST(approvalRequest({ runId: RUN_ID, decision: "approved" }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: "CONFLICT",
        message: expect.stringMatching(/verification evidence/i),
      },
    });
    expect(resumePrNightwatchWorkflow).toHaveBeenCalledTimes(1);
  });

  it("surfaces SonarQube quality gate refusal", async () => {
    vi.mocked(resumePrNightwatchWorkflow).mockRejectedValue(
      new ConflictError(
        "Refusing to resume: authoritative SonarQube Quality Gate evidence is missing or not passed",
        { code: "QUALITY_GATE_NOT_PASSED" }
      )
    );

    const response = await POST(approvalRequest({ runId: RUN_ID, decision: "approved" }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: "CONFLICT",
        message: expect.stringMatching(/SonarQube Quality Gate/i),
      },
    });
  });

  it("rejects duplicate approval submissions via workflow conflict handling", async () => {
    vi.mocked(resumePrNightwatchWorkflow)
      .mockResolvedValueOnce({
        runId: RUN_ID,
        workflowId: "pr-nightwatch",
        status: "succeeded",
        output: { status: "succeeded" },
        runStorePath: "/tmp/run-store.json",
        steps: [],
      })
      .mockRejectedValueOnce(
        new ConflictError(`Omega run '${RUN_ID}' is already being resumed by another instance`, {
          code: "RESUME_ALREADY_RUNNING",
        })
      );

    const first = await POST(approvalRequest({ runId: RUN_ID, decision: "approved" }));
    const second = await POST(approvalRequest({ runId: RUN_ID, decision: "approved" }));

    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      error: { message: expect.stringMatching(/already being resumed/i) },
    });
  });

  it("rejects malformed approval payloads before delegating", async () => {
    const response = await POST(approvalRequest({ runId: RUN_ID, decision: "merge" }));

    expect(response.status).toBe(400);
    expect(resumePrNightwatchWorkflow).not.toHaveBeenCalled();
  });

  it("rejects client-supplied approvedBy before delegating", async () => {
    const response = await POST(
      approvalRequest({
        runId: RUN_ID,
        decision: "approved",
        approvedBy: "spoofed-operator",
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "VALIDATION_ERROR" },
    });
    expect(resumePrNightwatchWorkflow).not.toHaveBeenCalled();
  });
});
