// A provider's API keys, each stored with the address it was entered for and only ever read for that
// address. A route that names the provider but leads elsewhere (the provider was moved, an Expert's
// address was typed by hand, a frozen route is older than the move) finds no key.
//
// One secret per provider holds all its addresses, so entering a key for a new address cannot lose the
// one in use, and deleting the provider deletes them all.
import type { SecretStore } from "../secrets.ts";

type Route = { readonly providerId: string; readonly baseURL: string };
type Reader = Pick<SecretStore, "get">;

const FORMAT = "wb-keys-v1 ";
const PREFIX = "model-provider:";

const providerKeyName = (providerId: string): string => PREFIX + providerId;

/** Provider keys are for model requests only; nothing else may ask for one by its name in the store. */
export const isProviderKeyName = (name: string): boolean => name.startsWith(PREFIX);

/** Scheme, host and port: paths below one server share its key. */
export function addressOf(baseURL: string): string | undefined {
  try {
    const url = new URL(baseURL.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch { return undefined; }
}

async function load(secrets: Reader, providerId: string): Promise<Record<string, string>> {
  const value = await secrets.get(providerKeyName(providerId));
  if (!value?.startsWith(FORMAT)) return {};
  try { return JSON.parse(value.slice(FORMAT.length)) as Record<string, string>; } catch { return {}; }
}

/** The key for this route, or "" when none was entered for its address. */
export async function readProviderKey(secrets: Reader, route: Route): Promise<string> {
  const address = addressOf(route.baseURL);
  const keys = await load(secrets, route.providerId);
  return address !== undefined && Object.hasOwn(keys, address) ? keys[address]! : "";
}

/** Keeps the key for this route's address, beside those of the provider's other addresses. */
export async function writeProviderKey(secrets: SecretStore, route: Route, key: string | undefined): Promise<void> {
  const address = addressOf(route.baseURL);
  if (!address) throw new Error("model.configure: baseURL must be an HTTP address");
  const { [address]: _replaced, ...others } = await load(secrets, route.providerId);
  const keys = key ? { ...others, [address]: key } : others;
  if (Object.keys(keys).length === 0) await secrets.delete(providerKeyName(route.providerId));
  else await secrets.put(providerKeyName(route.providerId), FORMAT + JSON.stringify(keys));
}

export const deleteProviderKeys = (secrets: SecretStore, providerId: string): Promise<void> => secrets.delete(providerKeyName(providerId));

/** The addresses that have a key, so a person can be told why none is used here. */
export const addressesWithKey = async (secrets: Reader, providerId: string): Promise<string[]> => Object.keys(await load(secrets, providerId));

/**
 * Keys saved before the address was stored. At start each is tied to its saved provider's address. A
 * provider set to use no key may have been moved since its key was entered: nobody can tell for which
 * address it was, so that key is dropped and has to be entered again.
 */
export async function bindSavedKeys(secrets: SecretStore, saved: readonly (Route & { readonly auth?: string })[]): Promise<void> {
  for (const route of saved) {
    const value = await secrets.get(providerKeyName(route.providerId));
    if (!value || value.startsWith(FORMAT)) continue;
    if (route.auth === "none" || !addressOf(route.baseURL)) await deleteProviderKeys(secrets, route.providerId);
    else await writeProviderKey(secrets, route, value);
  }
}

/** Requests that may carry a key never follow a redirect: fetch would repeat x-api-key and api-key headers at the new address. */
export async function fetchWithoutRedirect(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
  const response = await fetch(input, { ...init, redirect: "manual" });
  if (response.status < 300 || response.status > 399 || !response.headers.has("location")) return response;
  await response.body?.cancel().catch(() => {});
  const from = new URL(input instanceof Request ? input.url : String(input));
  const to = addressOf(new URL(response.headers.get("location")!, from).href) ?? "another address";
  throw new Error(`${from.origin} sends requests on to ${to}. Workbench does not follow that with a key; enter the provider's final address.`);
}
