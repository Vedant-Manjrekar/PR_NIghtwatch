import { isSonarQubeCheck } from "@/lib/ci-status";
import type { CiCheckRecord, QualityGateEvaluation } from "@/types/domain";

function isSonarLikeUnrecognizedCheck(check: CiCheckRecord): boolean {
  if (isSonarQubeCheck(check)) {
    return false;
  }

  const fields = [check.name, check.appName ?? "", check.appSlug ?? ""];
  return fields.some((value) => value.toLowerCase().includes("sonar"));
}

function buildResult(
  base: Omit<
    QualityGateEvaluation,
    "checkName" | "appName" | "appSlug" | "checkStatus" | "conclusion" | "detailsUrl"
  >,
  check?: CiCheckRecord | null
): QualityGateEvaluation {
  return {
    ...base,
    checkName: check?.name ?? null,
    appName: check?.appName ?? null,
    appSlug: check?.appSlug ?? null,
    checkStatus: check?.status ?? null,
    conclusion: check?.conclusion ?? null,
    detailsUrl: check?.detailsUrl ?? null,
  };
}

function pickPrimarySonarCheck(checks: CiCheckRecord[]): CiCheckRecord {
  const rank = (check: CiCheckRecord): number => {
    const status = check.status.toLowerCase();
    const conclusion = (check.conclusion ?? "").toLowerCase();
    if (status === "completed" && conclusion !== "success") {
      return 0; // Surface failures/non-success first
    }
    if (status !== "completed") {
      return 1; // Pending next
    }
    return 2; // Success
  };

  return [...checks].sort((a, b) => rank(a) - rank(b) || b.id - a.id)[0];
}

export function evaluateSonarQubeQualityGate(params: {
  prNumber: number;
  currentHeadSha: string;
  expectedHeadSha?: string;
  checks: CiCheckRecord[];
}): QualityGateEvaluation {
  const { prNumber, currentHeadSha, expectedHeadSha, checks } = params;

  if (expectedHeadSha && expectedHeadSha !== currentHeadSha) {
    return buildResult({
      status: "stale",
      passed: false,
      reason: `PR #${prNumber} head SHA changed from ${expectedHeadSha} to ${currentHeadSha}; SonarQube check must be evaluated for current head SHA.`,
      prNumber,
      headSha: currentHeadSha,
    });
  }

  const currentShaChecks = checks.filter((check) => check.headSha === currentHeadSha);
  const recognizedOnCurrentSha = currentShaChecks.filter(
    (check) => check.checkKind === "sonarqube" || isSonarQubeCheck(check)
  );

  if (recognizedOnCurrentSha.length === 0) {
    const unrecognizedSonarCheck = currentShaChecks.find(isSonarLikeUnrecognizedCheck);
    if (unrecognizedSonarCheck) {
      return buildResult(
        {
          status: "unrecognized",
          passed: false,
          reason: `Unrecognized Sonar check "${unrecognizedSonarCheck.name}" (app: "${unrecognizedSonarCheck.appName ?? "unknown"}") for head SHA ${currentHeadSha}.`,
          prNumber,
          headSha: currentHeadSha,
        },
        unrecognizedSonarCheck
      );
    }

    const staleSonarCheck = checks.find(
      (check) =>
        check.headSha !== currentHeadSha &&
        (check.checkKind === "sonarqube" || isSonarQubeCheck(check))
    );
    if (staleSonarCheck) {
      return buildResult(
        {
          status: "stale",
          passed: false,
          reason: `SonarQube check "${staleSonarCheck.name}" belongs to stale head SHA ${staleSonarCheck.headSha}, not current PR head SHA ${currentHeadSha}.`,
          prNumber,
          headSha: currentHeadSha,
        },
        staleSonarCheck
      );
    }

    return buildResult({
      status: "missing",
      passed: false,
      reason: `No SonarQube Quality Gate check found for PR #${prNumber} at head SHA ${currentHeadSha}.`,
      prNumber,
      headSha: currentHeadSha,
    });
  }

  const primaryCheck = pickPrimarySonarCheck(recognizedOnCurrentSha);
  const checkStatus = primaryCheck.status.toLowerCase();
  const conclusion = (primaryCheck.conclusion ?? "").toLowerCase();

  if (checkStatus !== "completed") {
    return buildResult(
      {
        status: "pending",
        passed: false,
        reason: `SonarQube check "${primaryCheck.name}" is ${primaryCheck.status} for head SHA ${currentHeadSha}.`,
        prNumber,
        headSha: currentHeadSha,
      },
      primaryCheck
    );
  }

  if (conclusion === "success") {
    return buildResult(
      {
        status: "passed",
        passed: true,
        reason: `SonarQube check "${primaryCheck.name}" completed with conclusion "success" for head SHA ${currentHeadSha}.`,
        prNumber,
        headSha: currentHeadSha,
      },
      primaryCheck
    );
  }

  if (conclusion === "stale") {
    return buildResult(
      {
        status: "stale",
        passed: false,
        reason: `SonarQube check "${primaryCheck.name}" completed with conclusion "stale" for head SHA ${currentHeadSha}.`,
        prNumber,
        headSha: currentHeadSha,
      },
      primaryCheck
    );
  }

  return buildResult(
    {
      status: "failed",
      passed: false,
      reason: `SonarQube check "${primaryCheck.name}" completed with conclusion "${primaryCheck.conclusion ?? "none"}" for head SHA ${currentHeadSha}.`,
      prNumber,
      headSha: currentHeadSha,
    },
    primaryCheck
  );
}
