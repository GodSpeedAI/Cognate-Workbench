// Deep link to a step another product handed over: `#handoffs/<caseId>/<planItemId>`. Horizon links here.
export interface HandoffLink {
  readonly caseId: string;
  readonly planItemId: string;
}

export function parseHandoffHash(hash: string): HandoffLink | undefined {
  const match = /^#?\/?handoffs\/([^/]+)\/([^/]+)\/?$/.exec(hash);
  if (!match) return undefined;
  try {
    const caseId = decodeURIComponent(match[1]!);
    const planItemId = decodeURIComponent(match[2]!);
    return caseId && planItemId ? { caseId, planItemId } : undefined;
  } catch {
    return undefined;
  }
}

/** The step an expert assignment id names (`assign:<case>:<step>`), if it names one. */
export function stepOfAssignment(assignmentId: string): HandoffLink | undefined {
  const match = /^assign:([^:]+):([^:]+)$/.exec(assignmentId);
  return match ? { caseId: match[1]!, planItemId: match[2]! } : undefined;
}
