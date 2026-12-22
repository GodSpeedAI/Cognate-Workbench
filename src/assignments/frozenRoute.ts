// The model route frozen at admission: the same shape an Expert Assignment freezes.
import type { ModelConfig } from "../components/providerRegistry.ts";

export type FrozenRoute = { readonly providerId: string; readonly baseURL: string; readonly model: string; readonly protocol: ModelConfig["protocol"] };

export const routeOf = (value: unknown): FrozenRoute | undefined => {
  const r = value as Partial<FrozenRoute> | null | undefined;
  return typeof r?.providerId === "string" && typeof r.baseURL === "string" && typeof r.model === "string" && typeof r.protocol === "string"
    ? { providerId: r.providerId, baseURL: r.baseURL, model: r.model, protocol: r.protocol }
    : undefined;
};

export const currentRouteOf = (rows: readonly { readonly key: string; readonly value: unknown }[]): FrozenRoute | undefined =>
  routeOf(rows.find((row) => row.key === "current" || row.key.endsWith("/current"))?.value);
