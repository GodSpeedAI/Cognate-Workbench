// One case step is executed once, whether an Expert takes it or a session is admitted to its
// case assignment. Both start paths look for the other's record under one gate before writing theirs.

/** `assign:<case>:<step>` for an execution id of a case step, else null. */
export function caseStepOf(assignmentId: string): string | null {
  const found = /^assign:([^:]+):([^:]+)(?::\d+:\d+)?$/.exec(assignmentId);
  return found ? `assign:${found[1]}:${found[2]}` : null;
}

/** Whether another execution of the same step is already on record. */
export function stepTakenBy(assignmentId: string, others: Iterable<string>): string | undefined {
  const step = caseStepOf(assignmentId);
  if (step === null) return undefined;
  for (const other of others) if (other !== assignmentId && caseStepOf(other) === step) return other;
  return undefined;
}

export const STEP_ALREADY_STARTED = "This case step has already been given to an agent. It was not started again.";
