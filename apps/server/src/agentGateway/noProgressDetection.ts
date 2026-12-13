export interface GoalProgressReport {
  readonly revisionId: string;
  readonly turnId: string | null;
  readonly evidence: string;
  readonly noProgress: boolean;
  readonly qualifying: boolean;
}

const normalize = (evidence: string): string => evidence.trim().replace(/\s+/g, " ").toLocaleLowerCase();

/**
 * Returns true when the current report is the third distinct qualifying turn
 * reporting the same blocker for the same goal revision. Reports from one turn
 * are deliberately collapsed so retries/tool replay cannot advance the count.
 */
export function hasThreeTurnNoProgress(
  reports: readonly GoalProgressReport[],
  current: GoalProgressReport,
): boolean {
  if (!current.qualifying || current.turnId === null || current.evidence.trim() === "") return false;
  const blocker = normalize(current.evidence);
  let streak = 0;
  let streakBlocker = "";
  let streakRevision = current.revisionId;
  const seenTurns = new Set<string>();
  for (const report of [...reports.filter((report) => report.turnId !== current.turnId), current]) {
    // The event log contains the just-recorded report as well as the report
    // supplied by the caller.  Historical reports must not let that turn be
    // counted twice (or make the current report look like a duplicate).
    if (
      report.turnId === null ||
      seenTurns.has(report.turnId)
    ) {
      continue;
    }
    seenTurns.add(report.turnId);
    if (report.revisionId !== streakRevision) {
      streak = 0;
      streakBlocker = "";
      streakRevision = report.revisionId;
    }
    if (!report.qualifying || !report.noProgress) {
      streak = 0;
      streakBlocker = "";
      continue;
    }
    const reportBlocker = normalize(report.evidence);
    if (reportBlocker !== streakBlocker) {
      streak = 0;
      streakBlocker = reportBlocker;
    }
    streak += 1;
  }
  return streak >= 3 && streakBlocker === blocker && streakRevision === current.revisionId;
}

export function isWaitOrMaintenanceActivity(kind: string): boolean {
  return (
    kind === "approval.requested" ||
    kind === "approval.resolved" ||
    kind === "provider.approval.respond.failed" ||
    kind === "user-input.requested" ||
    kind === "user-input.resolved" ||
    kind === "provider.user-input.respond.failed" ||
    kind === "turn.tasks.updated" ||
    kind === "context-window.updated" ||
    kind === "runtime.warning"
  );
}
