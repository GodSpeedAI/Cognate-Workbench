// A message gets its identity once, when the person writes it, and keeps it until it has started a turn:
// parked, steered and returned, or put back in the box and sent again unchanged. Its id is the request id of
// the turn it starts, so asking twice gives the same run back.
export const NATIVE = "native";

export interface Outgoing {
  readonly id: string;
  /** "" only for the first message of a conversation that sending it makes. */
  readonly sessionId: string;
  /** The agent the person wrote it for: "native" or a harness id. */
  readonly writtenFor: string;
  readonly text: string;
  /** Set on a message that was steered first (the same as its id), with the version of its record when it was queued. */
  readonly steerId?: string;
  readonly version?: number;
}

/** Words that went back to their box, so that the same words for the same agent are the same message. */
export function returnedMessages() {
  const kept = new Map<string, Outgoing>();
  const key = (m: Omit<Outgoing, "id">) => JSON.stringify([m.sessionId, m.writtenFor, m.text]);
  return {
    keep: (message: Outgoing): void => void kept.set(key(message), message),
    identify(message: Omit<Outgoing, "id">): Outgoing {
      const again = kept.get(key(message));
      kept.delete(key(message));
      return again ?? { ...message, id: crypto.randomUUID() };
    },
  };
}

const REFUSALS = new Set(["failed_precondition", "permission_denied", "invalid_argument", "not_found", "unauthenticated", "resource_exhausted"]);

/** Whether the server answered that it started nothing. Anything else may have lost the answer on the way. */
export function isRefusal(error: unknown): boolean {
  return REFUSALS.has((error as { code?: string } | undefined)?.code ?? "");
}

/** The run a message started, or null when it started none. Asks until the server answers. */
export async function runOfMessage(
  invoke: (capability: string, input: unknown) => Promise<unknown>,
  message: Pick<Outgoing, "id" | "sessionId">,
  onUnanswered: () => void,
): Promise<string | null> {
  for (let wait = 250; ; wait = Math.min(wait * 2, 5_000)) {
    try {
      return ((await invoke("session.turn.find", { sessionId: message.sessionId, messageId: message.id })) as { runId: string | null }).runId;
    } catch {
      onUnanswered();
      await new Promise((done) => setTimeout(done, wait));
    }
  }
}
