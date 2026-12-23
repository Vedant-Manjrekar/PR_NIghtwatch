/**
 * Pure state helpers for independent per-card technical details collapse/expand.
 * All approval cards start collapsed by default.
 */
export type ExpandedRunMap = Record<string, boolean>;

export function createInitialExpandedState(): ExpandedRunMap {
  return {};
}

export function isRunExpanded(
  expandedByRun: ExpandedRunMap,
  omegaRunId: string
): boolean {
  return expandedByRun[omegaRunId] === true;
}

export function toggleRunExpanded(
  expandedByRun: ExpandedRunMap,
  omegaRunId: string
): ExpandedRunMap {
  return {
    ...expandedByRun,
    [omegaRunId]: !expandedByRun[omegaRunId],
  };
}
