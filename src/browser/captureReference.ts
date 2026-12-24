// The reference a person carries from Workbench to Desk: ids and digest only, no words and no address.
// Horizon reads the same form (`src/domain/source.ts` there).
export function captureReferenceText(kept: { readonly runId: string; readonly browserSessionId: string; readonly captureId: string; readonly digest: string }): string {
  return `workbench-capture:${[kept.runId, kept.browserSessionId, kept.captureId, kept.digest.replace(/^sha256:/, "")].join("/")}`;
}
