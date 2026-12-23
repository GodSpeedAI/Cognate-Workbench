// `model.configure`: the capability the UI's Settings -> Models "Save" button invokes (via
// `client.invoke`, so this call is never recorded as an event — the API key argument never touches
// the durable log). It writes the secret through the SecretStore (server-side call, still not a
// recorded event), hot-swaps the mounted `model.generate` provider (dispose old, mount new — no
// restart), and only then starts a deterministic `agent.config` run to durably record the
// non-secret `model.configured` fact.
//
// Stored keys are reused (J-CFG-model-provider): `apiKey` omitted or blank keeps the secret already
// stored for that providerId and never clears it; only a non-empty `apiKey` replaces it. Switching
// model (or base URL) on the same provider therefore needs no key. `auth: "none"` marks a keyless
// route (any protocol) and also removes nothing already stored.
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import type { ModelAuthKind, ModelConfig, ModelWireProtocol, ProviderRegistry } from "../components/providerRegistry.ts";
import type { SecretStore } from "../secrets.ts";
import { addressOf, changeProviders, keyIsElsewhere, readProviderKey, writeProviderKey } from "../components/providerKey.ts";
import { isKeylessRoute } from "../components/providerRegistry.ts";
import { recordProviderFact } from "./providerSwitch.ts";
import { requireOperator } from "../workbench/operatorGuard.ts";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";
import { randomUUID } from "node:crypto";
import { parseBillingPrices } from "../experts/billing.ts";

export interface ModelConfigureInput {
  readonly providerId: string;
  readonly baseURL: string;
  readonly protocol: ModelWireProtocol;
  readonly model: string;
  /** Write-only; never echoed, never recorded. Omitted or blank keeps the stored key. */
  readonly apiKey?: string;
  /** Operator-declared price estimates per million tokens. Absent means cost is unknown. */
  readonly prices?: { readonly inputUsdPerMillion: number; readonly outputUsdPerMillion: number };
  /** `none` = keyless route; `api-key` = Azure OpenAI (chat protocol, needs `apiVersion`); default bearer. */
  readonly auth?: ModelAuthKind;
  readonly apiVersion?: string;
  /** Human label for the stored-provider list. */
  readonly displayName?: string;
}

export function modelConfigureComponent(options: {
  readonly registry: ProviderRegistry;
  readonly secrets: SecretStore;
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly semanticRef?: SemanticRef;
}): Component {
  return {
    id: "model:configure",
    provides: [{ id: "model.configure", version: "1.0.0", semanticRef: options.semanticRef }],
    activate(fiber) {
      fiber.provide({ id: "model.configure", version: "1.0.0", semanticRef: options.semanticRef }, async (rawInput, ctx) => {
        // SLP (default 8): reconfiguring the model provider (secrets included) is a direct-operator
        // act — the policy already withholds it from agent principals; this closes the user-kind-
        // inside-a-run hole at the handler and records the refusal.
        await requireOperator(ctx, "model.configure", async (event) => {
          await options.getService().startRun(options.systemCaller, {
            agent: AGENT_CONFIG,
            input: { kind: "workbench.recorded", events: [event] } as never,
            idempotencyKey: randomUUID(),
          });
        });
        const input = rawInput as ModelConfigureInput;
        if (!input.providerId || !input.baseURL || !input.model) throw new Error("model.configure: providerId, baseURL, and model are required");
        const address = addressOf(input.baseURL);
        if (!address) throw new Error("model.configure: baseURL must be an HTTP address");
        const { username, password } = new URL(input.baseURL.trim());
        if (username || password) throw new Error("model.configure: leave the name and password out of the base URL and enter the key in its own field");
        if (!["openai-compatible","openai-completions","openai-responses","anthropic-messages"].includes(input.protocol)) throw new Error("model.configure: unsupported wire protocol");
        if (input.auth !== undefined && !["bearer", "none", "api-key"].includes(input.auth)) throw new Error("model.configure: unsupported auth kind");
        if (input.auth === "api-key") {
          if (input.protocol !== "openai-compatible" && input.protocol !== "openai-completions") throw new Error("model.configure: Azure OpenAI (auth api-key) is only supported on the chat completions protocol");
          if (typeof input.apiVersion !== "string" || input.apiVersion.trim().length === 0) throw new Error("model.configure: Azure OpenAI needs an apiVersion");
        }
        const prices = parseBillingPrices(input.prices);
        const config: ModelConfig = {
          providerId: input.providerId, baseURL: input.baseURL, protocol: input.protocol, model: input.model,
          ...(prices ? { prices } : {}),
          ...(input.auth ? { auth: input.auth } : {}),
          ...(input.auth === "api-key" ? { apiVersion: input.apiVersion!.trim() } : {}),
          ...(typeof input.displayName === "string" && input.displayName.trim() ? { displayName: input.displayName.trim().slice(0, 120) } : {}),
        };
        return changeProviders(async () => {
          const typed = typeof input.apiKey === "string" && input.apiKey.trim().length > 0;
          // A blank key leaves what is stored. The key this address had is remembered, so that a failed
          // configure can restore it (neither the new key nor the new provider survives a configure that failed).
          const previousKey = await readProviderKey(options.secrets, config);
          if (typed) await writeProviderKey(options.secrets, config, input.apiKey!);
          else if (!previousKey && !isKeylessRoute(config)) {
            const elsewhere = await keyIsElsewhere(options.secrets, config);
            if (elsewhere) throw new Error(`model.configure: ${elsewhere}`);
          }
          const service = options.getService();
          const configured: Record<string, unknown> = { kind: "model.configured", providerId: config.providerId, baseURL: config.baseURL, protocol: config.protocol, model: config.model };
          if (prices) configured.prices = prices;
          if (config.auth) configured.auth = config.auth;
          if (config.apiVersion) configured.apiVersion = config.apiVersion;
          if (config.displayName) configured.displayName = config.displayName;
          const before = options.registry.current;
          try {
            await options.registry.swap(config, options.secrets);
            await recordProviderFact(service, options.systemCaller, configured);
          } catch (error) {
            if (typed) await writeProviderKey(options.secrets, config, previousKey).catch(() => {});
            if (options.registry.current === config) {
              await (before ? options.registry.swap(before, options.secrets) : options.registry.clear("configure failed")).catch(() => {});
            }
            throw error;
          }
          return { ok: true, providerId: config.providerId };
        });
      });
    },
  };
}
