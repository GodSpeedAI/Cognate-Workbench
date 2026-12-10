// Host wrapper around the shared trusted renderer (#219, R10): legacy material is adapted to
// the /2 envelope first, governed badges arrive only via `SurfaceProjection` (never envelope
// content), and operations stay host buttons because the shared renderer prints operation
// labels without invoking them. Selecting a surface loads evidence detail on demand through the
// host-supplied reader keyed by the ids carried in keyValues (R5) — the list itself stays
// ids-only. Pinned `SemanticRef` resolution is deferred (see conversationProjection.ts header).
import { useRef, useState } from "react";
import { SurfaceView as SharedSurfaceView, type SurfaceProjection } from "@godspeedai/cognate-ui-astryx";
import { isLegacySurface, legacySurfaceProjection, legacySurfaceToEnvelope } from "../workbench/conversationProjection.ts";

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
}: {
  readonly surface: unknown;
  readonly projection?: SurfaceProjection;
  /** Host reader: loads detail for the ids in this surface's keyValues, exactly once per mount. */
  readonly loadDetail?: (ids: Readonly<Record<string, string>>) => Promise<string>;
  readonly inspectLabel?: string;
}) {
  const legacy = isLegacySurface(surface);
  const envelope: unknown = legacy ? legacySurfaceToEnvelope(surface) : surface;
  const proj: SurfaceProjection | undefined = projection ?? (legacy ? legacySurfaceProjection(surface) : undefined);
  const surfaceId =
    surface && typeof surface === "object" && typeof (surface as { surfaceId?: unknown }).surfaceId === "string"
      ? String((surface as { surfaceId: string }).surfaceId)
      : legacy && surface && typeof surface === "object" && typeof (surface as { id?: unknown }).id === "string"
        ? String((surface as { id: string }).id)
        : undefined;
  const [detail, setDetail] = useState<string | undefined>();
  const [failed, setFailed] = useState(false);
  const loaded = useRef(false);
  const inspect = () => {
    if (detail !== undefined) { setDetail(undefined); return; }
    if (!loadDetail || loaded.current) return;
    loaded.current = true;
    void loadDetail(surfaceDetailIds(envelope))
      .then((text) => setDetail(text))
      .catch(() => setFailed(true));
  };
  return (
    <div className="shared-surface" data-surface-id={surfaceId} data-testid="shared-surface">
      <SharedSurfaceView envelope={envelope} {...(proj ? { projection: proj } : {})} />
      {loadDetail ? (
        <>
          <button type="button" className="shared-surface-inspect" onClick={inspect} aria-expanded={detail !== undefined}>
            {inspectLabel}
          </button>
          {failed && <p role="alert">Evidence detail could not be loaded.</p>}
          {detail !== undefined && <pre className="shared-surface-detail">{detail}</pre>}
        </>
      ) : null}
    </div>
  );
}
