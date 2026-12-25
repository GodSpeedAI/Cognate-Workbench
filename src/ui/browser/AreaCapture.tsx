/** @jsxImportSource react */
import { useEffect, useRef, useState } from "react";
import { mapViewportPoint } from "./viewportMath.ts";

type Spot = { x: number; y: number };
/** Pictures larger than this make a composition slow to save. */
const LONGEST = 1400;

/** Drag over the live page to keep a picture of that part. The picture is cut from the frame already on screen, so
 *  the page is not asked for anything and cannot tell. With a keyboard, Enter keeps the whole view. */
export function AreaCapture({ canvas, done, cancel }: { canvas: HTMLCanvasElement; done: (image: string) => void; cancel: () => void }) {
  const layer = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ from: Spot; to: Spot }>();
  useEffect(() => { layer.current?.focus(); }, []);
  const cut = (x: number, y: number, w: number, h: number): void => {
    if (w < 1 || h < 1) return; // No picture has arrived yet.
    const k = Math.min(1, LONGEST / Math.max(w, h)), out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(w * k));
    out.height = Math.max(1, Math.round(h * k));
    out.getContext("2d")!.drawImage(canvas, x, y, w, h, 0, 0, out.width, out.height);
    done(out.toDataURL("image/webp", 0.9));
  };
  const box = drag && layer.current ? (() => {
    const r = layer.current.getBoundingClientRect();
    return { left: Math.min(drag.from.x, drag.to.x) - r.left, top: Math.min(drag.from.y, drag.to.y) - r.top, width: Math.abs(drag.to.x - drag.from.x), height: Math.abs(drag.to.y - drag.from.y) };
  })() : undefined;
  return (
    <div
      ref={layer}
      className="browser-area"
      role="button"
      tabIndex={0}
      aria-label="Drag over the part of the page to keep. Enter keeps the whole view, Escape cancels."
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape") cancel();
        if (event.key === "Enter") cut(0, 0, canvas.width, canvas.height);
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const at = { x: event.clientX, y: event.clientY };
        setDrag({ from: at, to: at });
      }}
      onPointerMove={(event) => { if (drag) setDrag({ ...drag, to: { x: event.clientX, y: event.clientY } }); }}
      onPointerCancel={() => setDrag(undefined)}
      onPointerUp={(event) => {
        if (!drag) return;
        setDrag(undefined);
        const r = canvas.getBoundingClientRect();
        const a = mapViewportPoint(drag.from.x, drag.from.y, r, canvas.width, canvas.height);
        const b = mapViewportPoint(event.clientX, event.clientY, r, canvas.width, canvas.height);
        const w = Math.abs(a.x - b.x), h = Math.abs(a.y - b.y);
        // A press without a drag is a slip, not a choice.
        if (w >= 8 && h >= 8) cut(Math.min(a.x, b.x), Math.min(a.y, b.y), w, h);
      }}
    >
      {box && <div className="browser-area-box" style={box} />}
    </div>
  );
}
