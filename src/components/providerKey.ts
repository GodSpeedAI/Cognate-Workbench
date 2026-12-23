// A provider's API key is stored together with the address it was entered for, in one secret, and is
// only ever read for that address. A route that names the provider but leads elsewhere (the provider
// was moved, an Expert's address was typed by hand, a frozen route is older than the move) finds no key.
import type { SecretStore } from "../secrets.ts";

type Route = { readonly providerId: string; readonly baseURL: string };

const BOUND = "wb-key-v1 ";

export const providerKeyName = (providerId: string): string => `model-provider:${providerId}`;

/** Scheme, host and port: paths below one server share its key. */
export function addressOf(baseURL: string): string | undefined {
  try {
    const url = new URL(baseURL.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch { return undefined; }
}

function parse(value: string | undefined): { readonly address: string; readonly key: string } | undefined {
  if (!value?.startsWith(BOUND)) return undefined;
  const rest = value.slice(BOUND.length);
  const end = rest.indexOf(" ");
  return end < 0 ? undefined : { address: rest.slice(0, end), key: rest.slice(end + 1) };
}

export const boundKey = (baseURL: string, key: string): string => {
  const address = addressOf(baseURL);
  if (!address) throw new Error("model.configure: baseURL must be an HTTP address");
  return `${BOUND}${address} ${key}`;
};

/** The key for this route, or "" when none was entered for its address. */
export async function readProviderKey(secrets: Pick<SecretStore, "get">, route: Route): Promise<string> {
  const stored = parse(await secrets.get(providerKeyName(route.providerId)));
  return stored && stored.address === addressOf(route.baseURL) ? stored.key : "";
}

/** The other address a saved key belongs to, so the person can be told why it is not used here. */
export async function keyIsForAnotherAddress(secrets: Pick<SecretStore, "get">, route: Route): Promise<string | undefined> {
  const stored = parse(await secrets.get(providerKeyName(route.providerId)));
  return stored?.key && stored.address !== addressOf(route.baseURL) ? stored.address : undefined;
}

/** Keys saved before the address was stored: each belongs to its saved provider, unless that provider is set to use none. */
export async function bindSavedKeys(secrets: SecretStore, saved: readonly (Route & { readonly auth?: string })[]): Promise<void> {
  for (const route of saved) {
    const value = await secrets.get(providerKeyName(route.providerId));
    if (!value || value.startsWith(BOUND) || route.auth === "none" || !addressOf(route.baseURL)) continue;
    await secrets.put(providerKeyName(route.providerId), boundKey(route.baseURL, value));
  }
}
