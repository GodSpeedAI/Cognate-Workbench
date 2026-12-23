// The context window of the configured model: what the operator declared in the environment, what the
// provider's model catalog says, or a conservative default.
import { authHeaderValue, catalogRequest } from "../modelCatalog.ts";
import type { ModelConfig } from "../components/providerRegistry.ts";
import type { CodingModel } from "./codingHost.ts";
import { DEFAULT_CONTEXT_WINDOW } from "./contextCompaction.ts";

/** Anthropic's Messages models have a window at least this large. */
const ANTHROPIC_WINDOW = 200_000;

export function contextWindowFrom(body: unknown, model: string): number | undefined {
  const data = (body as { readonly data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return undefined;
  const entry = data.find((e) => (e as { readonly id?: unknown } | null)?.id === model) as Record<string, unknown> | undefined;
  const size = entry?.context_length ?? entry?.context_window ?? entry?.max_context_length ?? entry?.max_input_tokens;
  return typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? size : undefined;
}

export function modelInfo(options: {
  readonly current: () => ModelConfig | undefined;
  /** The saved key of the current provider; it is only ever sent to that provider. */
  readonly apiKey: (route: ModelConfig) => Promise<string>;
}): (route?: ModelConfig) => Promise<CodingModel> {
  const known = new Map<string, number | undefined>();
  const fromCatalog = async (config: ModelConfig): Promise<number | undefined> => {
    const cacheKey = `${config.baseURL}\n${config.model}`;
    if (known.has(cacheKey)) return known.get(cacheKey);
    const plan = catalogRequest(config.protocol, config.baseURL, { ...(config.auth ? { auth: config.auth } : {}), ...(config.apiVersion ? { apiVersion: config.apiVersion } : {}) });
    let size: number | undefined;
    if (plan.ok) {
      try {
        const auth = authHeaderValue(plan, config.auth === "none" ? "" : await options.apiKey(config));
        const response = await fetch(plan.url, { headers: { accept: "application/json", ...(auth ? { [plan.authHeader]: auth } : {}) }, redirect: "error", signal: AbortSignal.timeout(3_000) });
        if (response.ok) size = contextWindowFrom(await response.json(), config.model);
      } catch {
        // Unknown: the default applies.
      }
    }
    known.set(cacheKey, size);
    return size;
  };
  return async (route) => {
    const config = route ?? options.current();
    const declared = Number(process.env.COGNATE_CONTEXT_WINDOW);
    if (!config) return { model: "", window: declared > 0 ? Math.floor(declared) : DEFAULT_CONTEXT_WINDOW };
    const window = declared > 0 ? Math.floor(declared) : ((await fromCatalog(config)) ?? (config.protocol === "anthropic-messages" ? ANTHROPIC_WINDOW : DEFAULT_CONTEXT_WINDOW));
    return { model: config.model, protocol: config.protocol, window };
  };
}
