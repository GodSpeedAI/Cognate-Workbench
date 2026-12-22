// The model a person was shown before a delegate was given a step. The delegate's run uses the current default
// model, so admission and the start both refuse when that is no longer the one shown.
export interface ExpectedRoute { readonly providerId: string; readonly baseURL: string; readonly model: string }

export const expectedRouteOf = (value: unknown): ExpectedRoute | undefined => {
  const route = value as Partial<ExpectedRoute> | null | undefined;
  return typeof route?.providerId === "string" && typeof route.baseURL === "string" && typeof route.model === "string"
    ? { providerId: route.providerId, baseURL: route.baseURL, model: route.model }
    : undefined;
};

export const DELEGATE_MODEL_CHANGED = "the delegate's model changed after it was shown. Nothing was started; look at the preview again.";

export function sameAsCurrent(expected: ExpectedRoute, rows: readonly { readonly key: string; readonly value: unknown }[]): boolean {
  const current = expectedRouteOf(rows.find((row) => row.key.endsWith("current"))?.value);
  return current !== undefined && current.providerId === expected.providerId && current.baseURL === expected.baseURL && current.model === expected.model;
}
