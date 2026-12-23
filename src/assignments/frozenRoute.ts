// The model route frozen at admission: the same shape an Expert Assignment freezes.
import type { ModelConfig } from "../components/providerRegistry.ts";

export type FrozenRoute = {
  readonly providerId: string; readonly baseURL: string; readonly model: string; readonly protocol: ModelConfig["protocol"];
  /** How the provider is signed in to, as it was frozen: without it an Azure route would be asked with the wrong header. */
  readonly auth?: ModelConfig["auth"]; readonly apiVersion?: string;
  /** The prices in force when the route was frozen: spend under it is reserved at these. */
  readonly prices?: { readonly inputUsdPerMillion: number; readonly outputUsdPerMillion: number };
};
/** The one place a route is built from anything that names a provider: an Expert's route and an admitted step's alike. */
export const routeOf = (value: unknown): FrozenRoute | undefined => {
  const r = value as Partial<FrozenRoute> | null | undefined;
  if (typeof r?.providerId !== "string" || typeof r.baseURL !== "string" || typeof r.model !== "string" || typeof r.protocol !== "string") return undefined;
  const prices = typeof r.prices?.inputUsdPerMillion === "number" && typeof r.prices.outputUsdPerMillion === "number"
    ? { inputUsdPerMillion: r.prices.inputUsdPerMillion, outputUsdPerMillion: r.prices.outputUsdPerMillion } : undefined;
  return { providerId: r.providerId, baseURL: r.baseURL, model: r.model, protocol: r.protocol, ...(r.auth ? { auth: r.auth } : {}), ...(typeof r.apiVersion === "string" ? { apiVersion: r.apiVersion } : {}), ...(prices ? { prices } : {}) };
};

/**
 * The one way a coding run asks its model. A run with a frozen route (an Expert's or an admitted step's) names it; only
 * a run without one uses whichever provider is mounted. `model.generate` refuses a run that has one.
 */
export function modelCallFor(route: ModelConfig | FrozenRoute | undefined, request: unknown): { readonly capability: string; readonly input: unknown } {
  return route ? { capability: "expert.model.generate", input: { route, request } } : { capability: "model.generate", input: request };
}
export const currentRouteOf = (rows: readonly { readonly key: string; readonly value: unknown }[]): FrozenRoute | undefined =>
  routeOf(rows.find((row) => row.key === "current" || row.key.endsWith("/current"))?.value);
