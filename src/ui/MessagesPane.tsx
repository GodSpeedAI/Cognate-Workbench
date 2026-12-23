// The scrolling conversation. It opens at its end and follows new text while the person is at the
// end. Someone who scrolled up to read stays where they are and gets a way back.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Within this many pixels of the end counts as being at the end. */
const NEAR = 48;

export function MessagesPane({ sessionId, sent, fontSize, children }: {
  readonly sessionId: string | undefined;
  /** How many messages the person sent; sending one returns to the end. */
  readonly sent: number;
  readonly fontSize: number;
  readonly children: ReactNode;
}) {
  const pane = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [away, setAway] = useState(false);
  const top = useRef(0);
  const toEnd = useCallback(() => {
    const el = pane.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    top.current = el.scrollTop;
  }, []);

  const measure = useCallback(() => {
    const el = pane.current;
    if (!el) return;
    const up = el.scrollTop < top.current - 1;
    top.current = el.scrollTop;
    // Only moving up leaves the end: when the text grew or the pane shrank meanwhile, the end is
    // far away although nobody scrolled.
    if (el.scrollHeight - el.scrollTop - el.clientHeight < NEAR) following.current = true;
    else if (up) following.current = false;
    else if (following.current) toEnd();
    setAway(!following.current);
  }, [toEnd]);

  useLayoutEffect(() => { following.current = true; setAway(false); toEnd(); }, [sessionId, sent, toEnd]);
  useEffect(() => {
    const el = pane.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const follow = () => { if (following.current) toEnd(); };
    const size = new ResizeObserver(follow);
    // The parts are watched too: one can grow without anything being added to it.
    const parts = () => { for (const part of el.children) size.observe(part, { box: "border-box" }); };
    const content = new MutationObserver(() => { parts(); follow(); });
    size.observe(el);
    parts();
    content.observe(el, { childList: true, characterData: true, subtree: true });
    return () => { size.disconnect(); content.disconnect(); };
  }, [toEnd]);

  return (
    <div className="messages-frame">
      <div
        ref={pane}
        className="messages"
        aria-live="polite"
        aria-atomic="false"
        aria-relevant="additions text"
        style={{ "--cg-content-font-size": `${fontSize}px` } as React.CSSProperties}
        onScroll={measure}
        onClickCapture={() => { following.current = false; requestAnimationFrame(measure); }} // what they open stays in view
      >
        {children}
      </div>
      {away && <button type="button" className="messages-latest" onClick={() => { following.current = true; setAway(false); toEnd(); }}>Jump to latest</button>}
    </div>
  );
}
