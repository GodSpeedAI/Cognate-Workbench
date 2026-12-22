// One fold from tool events to the steps of a turn, used while a run streams and when a session is
// reopened, so both show the same steps, edits and outcomes.
export interface ToolEntry {
  readonly toolCallId: string;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly status: "running" | "success" | "failed";
  readonly result?: unknown;
  readonly error?: string;
  readonly approval?: {
    readonly status: "pending" | "approved" | "denied";
    readonly permission?: string;
    readonly justification?: string;
    readonly diffLines?: readonly string[];
    readonly surface?: unknown;
  };
}

type Steps = Map<string, ToolEntry>;
interface ToolEvent { readonly eventType: string; readonly payload: unknown }

/** Why a run failed, for a run that ended without its own explanation. */
export function runFailureMessage(payload: unknown): string {
  const error = (payload as { readonly error?: unknown } | undefined)?.error;
  const text = typeof error === "string" ? error : (error as { readonly message?: unknown } | undefined)?.message;
  return typeof text === "string" && text ? text : "The run stopped unexpectedly.";
}

/** The steps of a run that has ended: one that never finished was cut short, not still running. */
export function settledSteps(steps: readonly ToolEntry[]): ToolEntry[] {
  return steps.map((s) => (s.status === "running" ? { ...s, status: "failed", error: "Stopped before it finished." } : s));
}

/** Folds one event into `steps`. Returns whether anything changed. */
export function applyToolEvent(steps: Steps, event: ToolEvent): boolean {
  const p = event.payload as {
    readonly toolCallId?: string; readonly tool?: string; readonly args?: Record<string, unknown>; readonly result?: unknown; readonly error?: string;
    readonly permission?: string; readonly justification?: string; readonly surface?: unknown; readonly diffLines?: readonly string[]; readonly approved?: boolean;
  } | null;
  const id = p?.toolCallId;
  if (!p || typeof id !== "string") return false;
  if (event.eventType === "tool.call.started") {
    steps.set(id, { toolCallId: id, tool: p.tool ?? "tool", args: p.args ?? {}, status: "running" });
    return true;
  }
  const prev = steps.get(id);
  if (!prev) return false;
  switch (event.eventType) {
    case "tool.call.completed": steps.set(id, { ...prev, status: "success", result: p.result }); return true;
    case "tool.call.failed": steps.set(id, { ...prev, status: "failed", ...(p.error !== undefined ? { error: p.error } : {}) }); return true;
    case "tool.approval.requested":
      steps.set(id, { ...prev, args: p.args ?? prev.args, approval: { status: "pending", permission: p.permission, justification: p.justification, surface: p.surface, diffLines: p.diffLines } });
      return true;
    case "tool.approval.decided":
      if (!prev.approval) return false;
      steps.set(id, { ...prev, approval: { ...prev.approval, status: p.approved ? "approved" : "denied" } });
      return true;
    default: return false;
  }
}

/** The last successful change to each file, in the order the files were first changed. */
export function editsOf<T extends { readonly file_path: string }>(steps: Iterable<ToolEntry>): readonly T[] {
  const byPath = new Map<string, T>();
  for (const step of steps) {
    const result = (step.tool === "edit" || step.tool === "write") && step.status === "success" ? (step.result as T | undefined) : undefined;
    if (result?.file_path && "diffLines" in result) byPath.set(result.file_path, result);
  }
  return [...byPath.values()];
}
