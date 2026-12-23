import type { PersistedInvestigationRecord } from "@/db/repositories/investigations";
import type { FixValidationResult } from "./types";

export function parseFindingIndexFromWorkspaceId(workspaceId: string): number {
  const match = workspaceId.match(/^pr-\d+-f(\d+)-/);
  if (!match) {
    return 0;
  }
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/^\.\//, "").trim();
}

function extractEvidenceTokens(evidence: string): string[] {
  return evidence
    .split("\n")
    .map((line) => line.replace(/^[+-]\s*/, "").trim())
    .filter((line) => line.length >= 6);
}

export function validateIntendedFix(options: {
  workspaceId: string;
  modifiedFiles: string[];
  diff: string;
  investigation: PersistedInvestigationRecord | null;
}): FixValidationResult {
  const findingIndex = parseFindingIndexFromWorkspaceId(options.workspaceId);

  if (
    !options.investigation ||
    findingIndex >= options.investigation.findings.length
  ) {
    return {
      status: "no_investigation",
      findingIndex: null,
      findingTitle: null,
      targetFile: null,
      targetFileModified: false,
      modifiedFiles: options.modifiedFiles,
      unrelatedFiles: [],
      evidenceAddressed: null,
      notes: [
        "No matching persisted investigation finding found; fix validation skipped.",
      ],
    };
  }

  const finding = options.investigation.findings[findingIndex];
  const normalizedModified = options.modifiedFiles.map(normalizeRepoPath);
  const targetFile = finding.file ? normalizeRepoPath(finding.file) : null;

  if (normalizedModified.length === 0) {
    return {
      status: "not_validated",
      findingIndex,
      findingTitle: finding.title,
      targetFile,
      targetFileModified: false,
      modifiedFiles: options.modifiedFiles,
      unrelatedFiles: [],
      evidenceAddressed: false,
      notes: ["No files were modified in the workspace."],
    };
  }

  const targetFileModified = targetFile
    ? normalizedModified.includes(targetFile)
    : true;

  const unrelatedFiles = targetFile
    ? normalizedModified.filter((file) => file !== targetFile)
    : [];

  const tokens = extractEvidenceTokens(finding.evidence);
  const evidenceAddressed =
    tokens.length > 0
      ? tokens.some((token) => options.diff.includes(token))
      : null;

  const notes: string[] = [];
  if (targetFile && !targetFileModified) {
    notes.push(`Expected target file '${targetFile}' was not modified.`);
  }
  if (unrelatedFiles.length > 0) {
    notes.push(
      `Additional file(s) modified outside target file: ${unrelatedFiles.join(", ")}.`
    );
  }
  if (evidenceAddressed === false) {
    notes.push(
      "Diff does not clearly reference the evidence snippet from the finding."
    );
  }

  if (targetFile && !targetFileModified) {
    return {
      status: "not_validated",
      findingIndex,
      findingTitle: finding.title,
      targetFile,
      targetFileModified: false,
      modifiedFiles: options.modifiedFiles,
      unrelatedFiles,
      evidenceAddressed,
      notes,
    };
  }

  if (unrelatedFiles.length > 0 || evidenceAddressed === false) {
    return {
      status: "partial",
      findingIndex,
      findingTitle: finding.title,
      targetFile,
      targetFileModified,
      modifiedFiles: options.modifiedFiles,
      unrelatedFiles,
      evidenceAddressed,
      notes:
        notes.length > 0
          ? notes
          : ["Target file modified with partial alignment to finding."],
    };
  }

  return {
    status: "validated",
    findingIndex,
    findingTitle: finding.title,
    targetFile,
    targetFileModified,
    modifiedFiles: options.modifiedFiles,
    unrelatedFiles,
    evidenceAddressed,
    notes: ["Modified file and diff align with the investigated finding."],
  };
}
