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
  const toEnd = useCallback(() => { if (pane.current) pane.current.scrollTop = pane.current.scrollHeight; }, []);

  const measure = useCallback(() => {
    const el = pane.current;
    if (!el) return;
    following.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR;
    setAway(!following.current);
  }, []);

  useLayoutEffect(() => { following.current = true; setAway(false); toEnd(); }, [sessionId, sent, toEnd]);
  useEffect(() => {
    const el = pane.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const follow = () => { if (following.current) toEnd(); };
    const size = new ResizeObserver(follow);
    const content = new MutationObserver(follow);
    size.observe(el);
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
