// Queued follow-ups and steering status (plan T04).
//
// Two things live here, both deliberately free of React so they can be proven without a DOM:
//
// 1. The composer's parked-message queue. Today the composer holds a single `string`; this models a
//    FIFO of individually identifiable messages so several can be parked while a run streams and each
//    one can be cancelled or steered on its own.
// 2. The *honesty* rule for steering: the transcript claims a steer was applied only when its record on the server says
//    a run's model has answered a request that carried it (`workbench/steerRecords.ts`).

/** A follow-up typed while an agent works, parked until the run settles. */
export interface QueuedMessage {
  readonly id: string;
  readonly text: string;
  readonly createdAt: number;
  /** The session it was written in; it is sent there and nowhere else. */
  readonly sessionId: string;
  /** Set on a message that was steered first: its identity wherever it goes next. */
  readonly steerId?: string;
  /** The version of that instruction's record when it was queued. */
  readonly version?: number;
}

/** How a steering message stands, as far as the durable log actually confirms. */
export type SteerStatus = "pending" | "applied" | "not-applied" | "rejected" | "unknown";

/** Append to the queue. Ids are unique, so a re-enqueue of the same id is a no-op rather than a duplicate row. */
export function enqueue(list: readonly QueuedMessage[], message: QueuedMessage): readonly QueuedMessage[] {
  if (list.some((m) => m.id === message.id)) return list;
  return [...list, message];
}

/** Remove one parked message by id. Unknown ids leave the queue untouched. */
export function remove(list: readonly QueuedMessage[], id: string): readonly QueuedMessage[] {
  return list.filter((m) => m.id !== id);
}

/** Take the oldest message parked for `sessionId` (FIFO); others stay where they are. */
export function shift(list: readonly QueuedMessage[], sessionId: string): { readonly next: QueuedMessage | undefined; readonly rest: readonly QueuedMessage[] } {
  const next = list.find((m) => m.sessionId === sessionId);
  return next === undefined ? { next, rest: list } : { next, rest: list.filter((m) => m !== next) };
}

/** The line while the server has not yet said it has the write. */
export const STEER_SENDING = "steering · sending to the running agent.";

/**
 * The transcript line for a steering message.
 *
 * Only the `applied` case may claim the message was taken up. The `pending` wording states what is
 * true at that moment — the text reached the run and nothing has confirmed it yet — and every other
 * case says plainly that it did not apply.
 */
export function steerStatusLine(status: SteerStatus): string {
  switch (status) {
    case "pending":
      return "steering · sent to the running agent; waiting for it to be picked up.";
    case "applied":
      return "steering · applied at the next step.";
    case "not-applied":
      return "steering · not applied — the run ended first. The message is back in the composer.";
    case "rejected":
      return "steering · not sent — the agent did not accept it. The message is back in the composer.";
    case "unknown":
      return "steering · it is not known whether the agent got this.";
  }
}

/** The composer's queue summary. One message keeps the pre-T04 wording verbatim. */
export function queueNotice(count: number): string {
  if (count === 1) return "Queued — sends when the current run finishes";
  return `${count} messages queued — sent in order when the current run finishes`;
}
