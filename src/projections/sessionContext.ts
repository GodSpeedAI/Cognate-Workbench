// Public projection `session-context`: per session, how full the model's window is, which instruction files
// are in use, the latest summary of earlier context, and whether the last turn stopped before finishing.
import type { Projection } from "@godspeedai/cognate-projections";

export interface InstructionRef {
  readonly path: string;
  readonly digest: string;
  readonly size: number;
  readonly truncated: boolean;
}

export interface SessionContextRow {
  readonly sessionId: string;
  readonly context?: { readonly used: number; readonly size: number };
  readonly instructions?: readonly InstructionRef[];
  readonly compaction?: { readonly id: string; readonly summary?: string; readonly note?: string };
  readonly paused?: "step-budget" | "repeated-call";
}

const EVENTS = ["agent.instructions.loaded", "agent.context.measured", "agent.context.compacted", "agent.turn.paused", "session.turn.started"];

export const sessionContextProjection: Projection = {
  name: "session-context",
  version: "1.0.0",
  apply(event, state) {
    if (!EVENTS.includes(event.eventType)) return [];
    const p = event.payload as Record<string, unknown>;
    if (typeof p.sessionId !== "string") return [];
    const key = `${event.tenant}/${p.sessionId}`;
    const existing = state.get(key) as SessionContextRow | undefined;
    const row: SessionContextRow = existing ?? { sessionId: p.sessionId };
    if (event.eventType === "session.turn.started") {
      if (!existing?.paused) return [];
      const { paused: _paused, ...rest } = existing;
      return [{ key, value: rest as never }];
    }
    if (event.eventType === "agent.context.measured") {
      if (typeof p.used !== "number" || typeof p.size !== "number") return [];
      return [{ key, value: { ...row, context: { used: p.used, size: p.size } } as never }];
    }
    if (event.eventType === "agent.context.compacted") {
      return [{ key, value: { ...row, compaction: { id: String(p.id), ...(typeof p.summary === "string" ? { summary: p.summary } : {}), ...(typeof p.note === "string" ? { note: p.note } : {}) } } as never }];
    }
    if (event.eventType === "agent.turn.paused") {
      return [{ key, value: { ...row, paused: p.reason === "repeated-call" ? "repeated-call" : "step-budget" } as never }];
    }
    const files = (Array.isArray(p.files) ? p.files : []) as InstructionRef[];
    const before = p.reset === true ? [] : (row.instructions ?? []);
    const instructions = [...before.filter((f) => !files.some((g) => g.path === f.path)), ...files];
    return [{ key, value: { ...row, instructions } as never }];
  },
};
