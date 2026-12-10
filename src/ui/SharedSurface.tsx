// Host wrapper around the shared trusted renderer (#219, R10): legacy material is adapted to
// the /2 envelope first, governed badges arrive only via `SurfaceProjection` (never envelope
// content), and operations stay host buttons because the shared renderer prints operation
// labels without invoking them. Selecting a surface loads evidence detail on demand through the
// host-supplied reader keyed by the ids carried in keyValues (R5) — the list itself stays
// ids-only. Pinned `SemanticRef` resolution is deferred (see conversationProjection.ts header).
import { useRef, useState } from "react";
import type { SemanticRef } from "@godspeedai/cognate-kernel-api";
import { SurfaceView as SharedSurfaceView, type SurfaceProjection } from "@godspeedai/cognate-ui-astryx";
import { isLegacySurface, isWellFormedLegacySurface, legacySurfaceProjection, legacySurfaceToEnvelope } from "../workbench/conversationProjection.ts";

const isTimelineText = (text: string): boolean => {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  return lines.length > 0 && lines.every((l) => /^#\d+\s+\S/.test(l));
};
const rawTextBlocks = (blocks: readonly { readonly kind?: string; readonly text?: string }[]): readonly unknown[] =>
  blocks.filter((b) => !(b.kind === "text" && typeof b.text === "string" && isTimelineText(b.text)));

/** Basis ids carried by a surface envelope's keyValues, for on-demand detail reads. */
export function surfaceDetailIds(surface: unknown): Readonly<Record<string, string>> {
  const envelope = isLegacySurface(surface) ? legacySurfaceToEnvelope(surface) : (surface as { readonly blocks?: readonly { readonly kind?: string; readonly entries?: readonly { readonly key: string; readonly value: string }[] }[] } | null);
  const ids: Record<string, string> = {};
  for (const block of envelope?.blocks ?? []) {
    if (block?.kind === "keyValues") for (const entry of block.entries ?? []) ids[entry.key] = entry.value;
  }
  return ids;
}

export function SharedSurface({
  surface,
  projection,
  loadDetail,
  inspectLabel = "Inspect evidence",
  onWhy,
}: {
  readonly surface: unknown;
  readonly projection?: SurfaceProjection;
  /** Host reader: loads detail for the ids in this surface's keyValues, exactly once per mount. */
  readonly loadDetail?: (ids: Readonly<Record<string, string>>) => Promise<string>;
  readonly inspectLabel?: string;
  /** #220: govern a "why?" lookup for this surface. Rendered only when the envelope declares a
   *  `why` operation (never hardcoded) — the host attaches the pinned ref and invokes at once. */
  readonly onWhy?: (ids: Readonly<Record<string, string>>, refs: readonly SemanticRef[]) => void;
}) {
  const legacy = isLegacySurface(surface);
  // Malformed legacy material is NOT adapted: it flows to the shared reader unchanged so it
  // renders as visible unavailable material carrying its original payload, never a throw.
  const adapted: unknown = legacy ? (isWellFormedLegacySurface(surface) ? legacySurfaceToEnvelope(surface) : surface) : surface;
  const proj: SurfaceProjection | undefined = projection ?? (legacy ? legacySurfaceProjection(surface) : undefined);
  // Timeline-shaped text (`#<position> <label>` lines, the focus timeline and the legacy
  // adapter's timeline flattening) renders as a host ordered list: the shared renderer's text
  // block is one paragraph, which loses per-entry list semantics (and the position order a
  // reader scans). All other blocks go through the trusted renderer unchanged.
  const rawBlocks = (adapted as { readonly blocks?: readonly { readonly kind?: string; readonly text?: string }[] } | null)?.blocks ?? [];
  const timelineTexts = rawBlocks.filter((b) => b.kind === "text" && typeof b.text === "string" && isTimelineText(b.text)).map((b) => b.text as string);
  const envelope: unknown = timelineTexts.length > 0 && adapted && typeof adapted === "object"
    ? { ...(adapted as Record<string, unknown>), blocks: rawTextBlocks(rawBlocks) }
    : adapted;
  const surfaceId =
    surface && typeof surface === "object" && typeof (surface as { surfaceId?: unknown }).surfaceId === "string"
      ? String((surface as { surfaceId: string }).surfaceId)
      : legacy && surface && typeof surface === "object" && typeof (surface as { id?: unknown }).id === "string"
        ? String((surface as { id: string }).id)
        : undefined;
  const [detail, setDetail] = useState<string | undefined>();
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  const loaded = useRef(false);
  const inspect = () => {
    if (!loadDetail) return;
    if (expanded) { setExpanded(false); return; }
    if (detail !== undefined) { setExpanded(true); return; } // loaded text toggles without reloading
    if (loaded.current) return; // a load is already in flight
    loaded.current = true;
    void loadDetail(surfaceDetailIds(envelope))
      .then((text) => { setDetail(text); setExpanded(true); setFailed(false); })
      .catch(() => { loaded.current = false; setFailed(true); }); // guard reset: next click retries
  };
  return (
    <div className="shared-surface" data-surface-id={surfaceId} data-testid="shared-surface">
      <SharedSurfaceView envelope={envelope} {...(proj ? { projection: proj } : {})} />
      {timelineTexts.map((text, bi) => (
        <ol key={bi} className="cf-timeline shared-timeline" aria-label="Timeline">
          {text.split("\n").filter((l) => l.trim() !== "").map((line, li) => <li key={li}>{line}</li>)}
        </ol>
      ))}
      {loadDetail ? (
        <>
          <button type="button" className="shared-surface-inspect" onClick={inspect} aria-expanded={expanded}>
            {inspectLabel}
          </button>
          {failed && <p role="alert">Evidence detail could not be loaded.</p>}
          {expanded && detail !== undefined && <pre className="shared-surface-detail">{detail}</pre>}
        </>
      ) : null}
      {onWhy && ((envelope as { readonly operations?: readonly { readonly id: string }[] } | null)?.operations ?? []).some((o) => o.id === "why") ? (
        <button
          type="button"
          className="shared-surface-why"
          onClick={() => onWhy(surfaceDetailIds(envelope), ((envelope as { readonly references?: readonly SemanticRef[] } | null)?.references ?? []))}
        >
          Why?
        </button>
      ) : null}
    </div>
  );
}
