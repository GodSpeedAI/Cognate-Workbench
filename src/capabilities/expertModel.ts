// Per-Expert `expert.model.generate` routing. The route is captured in the trusted Expert run
// input at assignment/conversation start; this capability verifies that snapshot and delegates
// assignment authorization before constructing an isolated provider. It never mutates the global
// ProviderRegistry, and provider credentials remain behind SecretStore.
//
// Economics (J-CONTEXT-BUDGET): the request is tokenized with the route's model-specific
// tokenizer, the frozen attempt budget is enforced, and every dispatch holds a durable billing
// reservation that is settled from provider-reported usage (or the conservative reservation when
// unreported) before the capability returns. A crash between reservation and outcome leaves the
// reservation blocking: reconciliation — never a blind repeat — resolves it.
import type { ModelProvider, ModelRequest, ModelResponse } from "@godspeedai/cognate-capabilities";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { buildProvider, type ModelConfig } from "../components/providerRegistry.ts";
import type { SecretStore } from "../secrets.ts";
import { enforceExpertBudget, estimateRequestTokens, modelAccounting, ModelBudgetError, priorModelConsumption, type ExpertModelBudget, type ModelAccounting } from "../experts/economics.ts";
import type { FrozenRoute } from "../assignments/frozenRoute.ts";
import { bookedCostUsd, gauntletBookedForAssignment, mandateBookedTokens, readBillingState, readSpendingCeilings, reservationBookedTokens, reserveModelCall, releaseModelCall, settleModelCall, type BillingPrices } from "../experts/billing.ts";
import { ContextNotReleasedError, released, type Release } from "./contextRelease.ts";
import { parentAdmissionKey, withAdmissionFence } from "./admissionFence.ts";
import { tokenizerForRoute } from "../experts/tokenizer.ts";
import type { StoredEvent } from "@godspeedai/cognate-events";

export interface ExpertModelGenerateInput {
  readonly route: ModelConfig;
  readonly request: ModelRequest;
}

export interface ExpertModelGenerateOptions {
  readonly secrets: SecretStore;
  readonly getService: () => RuntimeService;
  /** Must confirm run/assignment ownership, active membership, and route against authoritative state. */
  readonly authorize: (ctx: HandlerContext, route: ModelConfig) => Promise<ExpertModelBudget|undefined|void>;
  /** An answer that follows from what is on record, so that no model is asked. Called only for an authorized run. */
  readonly known?: (ctx: HandlerContext, assignmentId: string, request: ModelRequest) => Promise<ModelResponse | null>;
  readonly semanticRef?: SemanticRef;
  /** Deterministic provider seam for tests; production defaults to Workbench's published provider adapters. */
  readonly providerFactory?: (route: ModelConfig, secrets: SecretStore) => ModelProvider;
  /** Asked before anything leaves for a provider. */
  readonly release: Release;
  /** Standing mandate token ceiling for an institutional assignment (including delegated/concurrent children). */
  readonly mandateAllowance?: (ctx: HandlerContext, assignmentId: string) => Promise<{
    readonly mandateId: string;
    readonly caseId: string;
    readonly allowed: number;
    readonly closedUsed: number;
    readonly closedCaseIds: ReadonlySet<string>;
  } | undefined>;
}

const ROUTE_PROTOCOLS = new Set<ModelConfig["protocol"]>([
  "openai-compatible", "openai-completions", "openai-responses", "anthropic-messages",
]);

/** Conservative output reserve when neither the request nor a frozen budget names one. */
const DEFAULT_RESERVED_OUTPUT_TOKENS = 4096;

function isRoute(value: unknown): value is ModelConfig {
  if (!value || typeof value !== "object") return false;
  const route = value as Partial<ModelConfig>;
  return typeof route.providerId === "string" && route.providerId.length > 0 &&
    typeof route.baseURL === "string" && route.baseURL.length > 0 &&
    typeof route.model === "string" && route.model.length > 0 &&
    ROUTE_PROTOCOLS.has(route.protocol as ModelConfig["protocol"]);
}

async function invocationEvents(service: RuntimeService, caller: Caller, runId: string): Promise<StoredEvent[]> {
  const events: StoredEvent[] = [];
  for await (const event of service.events(caller, { runId })) events.push(event);
  return events;
}

function reportedUsageOf(response: ModelResponse): { inputTokens: number; outputTokens: number } | undefined {
  const usage = response.usage;
  return usage && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0
    ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : undefined;
}

export function expertModelGenerateComponent(options: ExpertModelGenerateOptions): Component {
  const contract = { id: "expert.model.generate", version: "1.0.0", semanticRef: options.semanticRef };
  const createProvider = options.providerFactory ?? ((route, secrets) => buildProvider(route, secrets));
  return {
    id: "expert:model-generate",
    provides: [contract],
    activate(fiber) {
      fiber.provide(contract, async (rawInput, ctx): Promise<ModelResponse & {accounting:ModelAccounting}> => {
        const input = rawInput as ExpertModelGenerateInput;
        if (!ctx.runId) throw new Error("expert.model.generate: requires an Expert run");
        if (!input || !isRoute(input.route) || !input.request || !Array.isArray(input.request.messages)) {
          throw new Error("expert.model.generate: invalid route or model request");
        }
        const caller: Caller = { actor: ctx.actor, tenant: ctx.tenant ?? "local" };
        const service = options.getService();
        const run = await service.getRun(caller, { runId: ctx.runId });
        if (run.agent !== "agent.expert" && run.agent !== "agent.coding") {
          throw new Error("expert.model.generate: only a registered Expert run may select an Expert route");
        }
        // Assignment ownership and the frozen route live in ExpertsService's durable registry,
        // not in the public run input. This callback is the authoritative assignment check.
        const budget = await options.authorize(ctx, input.route) || undefined;

        const own = (run.input as { assignmentId?: string }).assignmentId, known = own && options.known ? await options.known(ctx, own, input.request) : null;
        if (known) return { ...known, accounting: modelAccounting(input.request, known, budget, await tokenizerForRoute(input.route.model, input.route.protocol)) };

        // A provider belongs only to this call. Reconfiguration for another Expert cannot alter
        // this run's endpoint, model, credentials, or in-flight provider instance.
        const provider = released(createProvider(input.route, options.secrets), input.route, options.release, { material: "workspace", actor: ctx.actor, tenant: caller.tenant, runId: ctx.runId });
        const tokenizer = await tokenizerForRoute(input.route.model, input.route.protocol);
        const events = await invocationEvents(service, caller, ctx.runId);
        const runInput = run.input as { assignmentId?: string; attempt?: number };
        const assignmentId = runInput.assignmentId ?? null;
        const attempt = runInput.attempt ?? null;
        const expertRunId = ctx.runId;
        // The durable pre-dispatch reservation. The invocation index keeps the id deterministic
        // across crash recovery, so a replayed attempt collides with its own interrupted
        // reservation and fails closed instead of double-dispatching.
        const invocationIndex = events.filter(event => event.eventType === "run.invocation" && event.metadata?.capability === "expert.model.generate").length;
        const reservationId = `${ctx.runId}:expert-model:${invocationIndex}`;
        const mandate = assignmentId && options.mandateAllowance ? await options.mandateAllowance(ctx, assignmentId) : undefined;
        let request=input.request;
        let inputTokens = 0;
        let reservedOutputTokens = DEFAULT_RESERVED_OUTPUT_TOKENS;
        let reservation!: Awaited<ReturnType<typeof reserveModelCall>>;
        const admit = async (): Promise<void> => {
          const billingNeeded = Boolean(budget && assignmentId) || Boolean(mandate);
          const billing = billingNeeded ? (await readBillingState(service, caller)).state : undefined;
          if(budget){
            let prior = priorModelConsumption(events,budget,tokenizer);
            // Thread 29: the same per-attempt admission also folds gauntlet bookings and
            // in-flight (reserved, not yet invoked-event) model reservations for this
            // Assignment attempt — settled model rows are already in `prior` via invocation
            // events and are NOT counted again; only still-reserved rows are. The check and
            // the reservation commit run inside the shared parent fence (released before the
            // provider dispatch below), so a gauntlet claim cannot interleave between them.
            if (assignmentId && billing) {
              const gauntlet = gauntletBookedForAssignment(billing, assignmentId, expertRunId, attempt);
              let inflightTokens = 0;
              let inflightUsd = 0;
              let inflightUnknown = false;
              for (const row of Object.values(billing.reservations)) {
                if (row.kind !== "expert-model" || row.status !== "reserved" || row.id === reservationId) continue;
                if (row.assignmentId !== assignmentId) continue;
                if (attempt !== null && row.attempt !== null && row.attempt !== attempt) continue;
                inflightTokens += reservationBookedTokens(row);
                const cost = bookedCostUsd(row);
                if (cost === null) inflightUnknown = true;
                else inflightUsd += cost;
              }
              const costUsd = prior.costUsd === null || gauntlet.unknown || inflightUnknown ? null : prior.costUsd + gauntlet.knownUsd + inflightUsd;
              prior = { tokens: prior.tokens + gauntlet.tokens + inflightTokens, costUsd };
            }
            request=enforceExpertBudget(request,budget,provider.features.context_limit,prior,tokenizer);
          }
          inputTokens = estimateRequestTokens(request, tokenizer);
          reservedOutputTokens = request.maxTokens ?? budget?.maxOutputTokens ?? DEFAULT_RESERVED_OUTPUT_TOKENS;
          if (mandate && billing) {
            const liveBooked = mandateBookedTokens(billing, mandate.mandateId, mandate.closedCaseIds, reservationId);
            const alreadyBooked = mandate.closedUsed + liveBooked;
            const remaining = mandate.allowed - alreadyBooked;
            if (remaining <= 0 || inputTokens + 1 > remaining) {
              throw new ModelBudgetError(`Mandate token ceiling exhausted before model invocation (${alreadyBooked} of ${mandate.allowed} tokens booked; request needs at least ${inputTokens + 1})`);
            }
            if (inputTokens + reservedOutputTokens > remaining) {
              reservedOutputTokens = Math.max(1, remaining - inputTokens);
              request = { ...request, maxTokens: reservedOutputTokens };
            }
          }
          // An admitted step has no Expert budget: its spend is reserved at the prices frozen with its route.
          const prices: BillingPrices | null = budget?.prices ?? (input.route as FrozenRoute).prices ?? null;
          reservation = await reserveModelCall(service, caller, {
            id: reservationId, kind: "expert-model", runId: expertRunId, assignmentId, attempt,
            sessionId: (run.input as { sessionId?: string }).sessionId ?? null, model: input.route.model,
            inputTokens, reservedOutputTokens, prices,
            ...(mandate ? { mandate: { mandateId: mandate.mandateId, caseId: mandate.caseId } } : {}),
          }, await readSpendingCeilings(service, caller));
        };
        const fenceKeys = [
          ...(mandate ? [`mandate:${mandate.mandateId}`] : []),
          ...(budget && assignmentId ? [parentAdmissionKey(assignmentId)] : []),
        ];
        if (fenceKeys.length) {
          await withAdmissionFence(fenceKeys, admit);
        } else {
          await admit();
        }
        const bookedReservationId = reservation.id;
        const settleFrom = (response: ModelResponse) => {
          const reported = reportedUsageOf(response);
          return settleModelCall(service, caller, bookedReservationId,
            reported ? { ...reported, source: "provider" } : { inputTokens, outputTokens: reservedOutputTokens, source: "unreported" },
            reported ? "settled from provider-reported usage" : "settled conservatively; provider usage unreported");
        };
        try {
          if (!provider.features.stream || !ctx.progress) {
            const response=await provider.generate(request,ctx.signal);
            await settleFrom(response);
            return {...response,accounting:modelAccounting(request,response,budget,tokenizer)};
          }
          let text = "";
          let final: ModelResponse | undefined;
          for await (const delta of provider.stream(request, ctx.signal)) {
            if (delta.type === "text") {
              text += delta.text;
              await ctx.progress({ kind: "text", text: delta.text });
            } else if (delta.type === "done") {
              final = delta.response;
            }
          }
          const response = final ?? {
            message: { role: "assistant", content: text },
            toolCalls: [],
            finishReason: "stop" as const,
            model: provider.model,
          };
          await settleFrom(response);
          return {...response,accounting:modelAccounting(request,response,budget,tokenizer)};
        } catch (error) {
          // A failed dispatch still consumes its pessimistic reservation; a crash does not,
          // leaving the reservation blocking until reconciliation resolves it.
          // Refused by SEA-Forge before anything was sent: nothing was spent.
          if (error instanceof ContextNotReleasedError) await releaseModelCall(service, caller, bookedReservationId, "host-proven no-dispatch: the content was not released").catch(() => {});
          else await settleModelCall(service, caller, bookedReservationId,
            { inputTokens, outputTokens: reservedOutputTokens, source: "unreported" },
            "settled conservatively; the provider dispatch failed").catch(() => {});
          throw error;
        }
      });
    },
  };
}
