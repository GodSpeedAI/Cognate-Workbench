// Back and forward between the places a person has looked at. The app window has no browser bar of its own, so the header
// offers both (SEA-Forge #317). Places are kept only while the page is open.
import { useEffect, useRef, useState } from "react";

/** `passing`: a place nobody would go back to, such as a conversation not there yet. The next place takes its entry. */
export function useViewHistory<P>(place: P, go: (to: P) => void, passing: (p: P) => boolean): { readonly back: (() => void) | undefined; readonly forward: (() => void) | undefined } {
  const seen = useRef<{ list: P[]; at: number }>({ list: [place], at: 0 });
  const [moves, redraw] = useState(0);
  /** The app has just been sent to an entry. Where it settles is that entry, also when it cannot be put back exactly. */
  const restored = useRef(false);
  const key = JSON.stringify(place);
  useEffect(() => {
    const h = seen.current;
    if (restored.current) { restored.current = false; h.list[h.at] = place; return; }
    if (JSON.stringify(h.list[h.at]) === key) return;
    const from = passing(h.list[h.at]!) ? h.at : h.at + 1;
    h.list = [...h.list.slice(0, from), place].slice(-50);
    h.at = h.list.length - 1;
    redraw((n) => n + 1);
  }, [key, moves]);
  const { list, at } = seen.current;
  const move = (to: number): (() => void) | undefined => (to < 0 || to >= list.length ? undefined : () => { seen.current.at = to; restored.current = true; redraw((n) => n + 1); go(list[to]!); });
  return { back: move(at - 1), forward: move(at + 1) };
}
