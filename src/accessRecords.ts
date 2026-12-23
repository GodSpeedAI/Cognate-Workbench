// The access a person chose for a session, as its shared state records it. The server and the page read
// it here, so neither can answer from something the other does not know.

export interface AccessChoice {
  readonly id: string;
  readonly mode: string;
}

/** The choices in the order they were made. A session from before the list has its one value in `access`. */
export function recordedChoices(state: unknown): readonly AccessChoice[] {
  const held = state as { readonly accessChoices?: readonly AccessChoice[]; readonly access?: AccessChoice } | null | undefined;
  return held?.accessChoices ?? (held?.access ? [held.access] : []);
}
