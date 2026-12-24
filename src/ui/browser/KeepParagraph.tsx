// Keep the selected paragraph so a Desk note can use it as its source. The person sees the exact
// words first; the server keeps what it read itself and answers with a reference to paste in Desk.
import { useCallback, useState } from "react";
import { useCognate } from "@godspeedai/cognate-react";
import type { CaptureReference } from "../../browser/capture.ts";
import { captureReferenceText } from "../../browser/captureReference.ts";

export type SeenParagraph = { readonly captureId: string; readonly text: string } | { readonly refused: string };

type KeepState =
  | { readonly kind: "idle" | "working" }
  | { readonly kind: "kept"; readonly reference: string; readonly copied: boolean }
  | { readonly kind: "failed"; readonly message: string };

export function KeepParagraph({ sessionId, paragraph }: { readonly sessionId: string | undefined; readonly paragraph: SeenParagraph | undefined }) {
  const client = useCognate();
  const [state, setState] = useState<KeepState>({ kind: "idle" });
  const captureId = paragraph && "captureId" in paragraph ? paragraph.captureId : undefined;

  const keep = useCallback(async () => {
    if (!sessionId || !captureId) return;
    setState({ kind: "working" });
    try {
      const kept = (await client.invoke("browser.keepCapture", { sessionId, captureId } as never)) as unknown as CaptureReference;
      setState({ kind: "kept", reference: captureReferenceText(kept), copied: false });
    } catch (error) {
      setState({ kind: "failed", message: error instanceof Error ? error.message : "The paragraph was not kept." });
    }
  }, [captureId, client, sessionId]);

  const copy = useCallback((reference: string) => {
    void navigator.clipboard?.writeText(reference).then(() => setState({ kind: "kept", reference, copied: true }), () => { /* the reference stays selectable */ });
  }, []);

  if (paragraph === undefined) return null;
  if ("refused" in paragraph) return <p className="browser-inspect-hint">For a Desk note: {paragraph.refused}</p>;
  return (
    <section className="browser-keep" aria-label="Use this paragraph in a Desk note">
      <blockquote>{paragraph.text}</blockquote>
      {state.kind === "kept" ? (
        <p role="status">
          Kept. Paste this in a note in Desk, under Add a source.{" "}
          <input readOnly aria-label="Reference for Desk" value={state.reference} onFocus={(event) => event.target.select()} onKeyDown={(event) => event.stopPropagation()} />
          <button type="button" className="term-tab-btn" onClick={() => copy(state.reference)}>{state.copied ? "Copied" : "Copy"}</button>
        </p>
      ) : (
        <button type="button" className="term-tab-btn" disabled={state.kind === "working"} onClick={() => void keep()}>Keep for a Desk note</button>
      )}
      {state.kind === "failed" ? <p role="alert">{state.message}</p> : null}
    </section>
  );
}
