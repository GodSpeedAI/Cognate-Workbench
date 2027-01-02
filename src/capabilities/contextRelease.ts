// What may go to which model provider. A model call hands material to somebody else, so with SEA-Forge as the authority each one is
// asked about there first, and nothing is sent without its yes. SEA-Forge matches resources word for word, so the resource names both
// the kind of material and the host that would get it: `context.send:workspace:api.example.com`. What is sent is recorded there by
// digest and size, never in words. Without SEA-Forge nothing is asked, as before: the person chose the provider.
import { createHash } from "node:crypto";
import type { ModelProvider, ModelRequest } from "@godspeedai/cognate-capabilities";
import type { Principal } from "@godspeedai/cognate-kernel-api";
import type { GovernanceDecision, GovernedOperation } from "@godspeedai/cognate-runtime-bun";

/** `workspace`: whatever a session, an Expert, a sandboxed agent or a recursive run sends. `selection`: passages a person picked and confirmed. */
export type Material = "workspace" | "selection";
export interface Sender { readonly material: Material; readonly actor: Principal; readonly tenant: string; readonly runId: string }
export interface ReleaseAuthority { readonly authority: { decide(operation: GovernedOperation, worldRef: string): Promise<GovernanceDecision> | GovernanceDecision }; readonly worldRef: string | undefined }
export type Release = (route: { readonly providerId: string; readonly baseURL: string; readonly model: string }, content: unknown, sender: Sender) => Promise<void>;

/**
 * An address outside this machine that is not encrypted is another place than the encrypted one of the same name: `http:api.example.com`.
 * An address on this machine, or one without encryption, may belong to a bridge or a local gateway, which is not where the material
 * ends up. The model tells such a one which provider to use, so that provider is named too: `127.0.0.1:3199/openrouter`.
 */
export function releaseResource(material: Material, baseURL: string, model: string): string {
  const { protocol, host, hostname } = new URL(baseURL), here = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(hostname), plain = protocol !== "https:";
  return `context.send:${material}:${plain && !here ? protocol : ""}${host}${(plain || here) && model.includes("/") ? `/${model.slice(0, model.indexOf("/"))}` : ""}`;
}

export class ContextNotReleasedError extends Error {
  override readonly name = "ContextNotReleasedError";
  constructor(host: string, why: string) { super(`Nothing was sent to ${host}: ${why}`); }
}

/** Nothing is asked: SEA-Forge is not the authority here. */
const UNASKED: Release = async () => {};

export function contextRelease(options: ReleaseAuthority | undefined): Release {
  if (!options) return UNASKED;
  return async (route, content, sender) => {
    const host = new URL(route.baseURL).host, sent = JSON.stringify(content);
    const worldRef = options.worldRef;
    if (!worldRef) throw new ContextNotReleasedError(host, "no governed world is configured, so SEA-Forge cannot be asked");
    const decision = await (async () => options.authority.decide({
      kind: "capability",
      request: { operation: "invoke", actor: sender.actor, tenant: sender.tenant, scopeId: sender.runId, capability: { id: releaseResource(sender.material, route.baseURL, route.model), version: "1.0.0" }, providerId: "workbench-model-door", correlationId: sender.runId },
      claims: { provider: route.providerId.slice(0, 200), model: route.model.slice(0, 200), content: `sha256:${createHash("sha256").update(sent).digest("hex")}`, characters: sent.length },
    }, worldRef))().catch((e: unknown) => { throw new ContextNotReleasedError(host, `SEA-Forge could not be asked (${e instanceof Error ? e.message : String(e)})`); });
    // Only a plain yes. An approval asked for here would wait inside a model call, so a rule that wants one is a no.
    if (decision.disposition !== "allow") throw new ContextNotReleasedError(host, decision.disposition === "unknown" ? `SEA-Forge gave no answer (${decision.reason})` : `SEA-Forge does not allow ${sender.material} material to go there (${decision.reason})`);
  };
}

/** The provider, asking before each call. There is no other way to it from here on. */
export function released(provider: ModelProvider, route: Parameters<Release>[0], release: Release, sender: Sender): ModelProvider {
  if (release === UNASKED) return provider;
  return {
    // Named one by one, so nothing a provider may gain later gets past the question.
    id: provider.id, model: provider.model, features: provider.features,
    async generate(request, signal) { await release(route, request, sender); return provider.generate(request, signal); },
    async *stream(request, signal) { await release(route, request, sender); yield* provider.stream(request, signal); },
  };
}
