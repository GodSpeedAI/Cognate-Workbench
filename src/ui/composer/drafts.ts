// What is typed while a new session is being made belongs to that session, not to the one left behind.
export interface Draft {
  readonly get: () => string;
  readonly set: (next: string) => void;
}

/** Move what was typed into `from` to `to`, after anything already waiting there. */
export function carryTyped(from: Draft, to: Draft): void {
  const typed = from.get();
  if (!typed || from === to) return;
  from.set("");
  to.set([to.get(), typed].filter(Boolean).join("\n"));
}
