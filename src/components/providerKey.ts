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

/**
 * Saving, switching and deleting a provider each change its key, the live provider and the record. They run
 * one after the other, so that undoing one that failed cannot undo another.
 */
let lastChange: Promise<unknown> = Promise.resolve();
export const changeProviders = <T>(change: () => Promise<T>): Promise<T> => {
  const done = lastChange.then(change);
  lastChange = done.catch(() => {});
  return done;
};

/**
 * A key saved before addresses were kept has no address: nobody can tell where it was entered for, so it
 * counts as no key and is replaced by the next one entered.
 */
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

/** For a route without a key whose provider has one for another address: what to tell the person. */
export async function keyIsElsewhere(secrets: Reader, route: Route): Promise<string | undefined> {
  const others = Object.keys(await load(secrets, route.providerId));
  if (others.length === 0) return undefined;
  return `The saved API key is only sent to ${others.join(" and ")}, the address it was entered for. Enter the key for ${addressOf(route.baseURL) ?? route.baseURL}.`;
}

/**
 * Requests that may carry a key only follow a redirect within the same address: fetch would repeat x-api-key
 * and api-key headers anywhere.
 */
export async function fetchWithoutRedirect(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
  let url = new URL(input instanceof Request ? input.url : String(input));
  for (let hops = 0; ; hops++) {
    const response = await fetch(input instanceof Request ? input : url, { ...init, redirect: "manual" });
    if (response.status < 300 || response.status > 399 || !response.headers.has("location")) return response;
    await response.body?.cancel().catch(() => {});
    const next = new URL(response.headers.get("location")!, url);
    // Another status than 307 and 308 turns a POST into a GET, which no provider answers.
    const sameRequest = !(input instanceof Request) && ((init?.method ?? "GET") === "GET" || response.status === 307 || response.status === 308);
    if (next.origin === url.origin && sameRequest && hops < 5) { url = next; continue; }
    throw new Error(`${url.origin} sends requests on to ${addressOf(next.href) ?? "another address"}. Workbench does not follow that with a key; enter the provider's final address.`);
  }
}
