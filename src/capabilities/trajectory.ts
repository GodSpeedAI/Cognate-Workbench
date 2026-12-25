// `trajectory.*`: read a piece of work whole, correct how it was understood, and keep what could be used again. Reading
// changes nothing. A correction and a kept candidate are recorded as events of their own; the records they speak about stay
// as they were.
import { randomUUID } from "node:crypto";
import type { Json } from "@godspeedai/cognate-events";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import type { Trajectory } from "@godspeedai/cognate-ui-astryx/trajectory";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";
import type { ExpertState } from "../experts/types.ts";
import { acceptedBy, candidatesOf, standingOf, wasChecked, type Acceptance, type Candidate } from "../trajectory/candidates.ts";
import { listTrajectories, readStep, readTrajectory, type TrajectoryCorrection } from "../trajectory/read.ts";
import { EXPORT_FORMATS, exportTrajectory, type ExportFormat } from "../trajectory/export.ts";
import type { GauntletSource } from "../trajectory/gauntletSource.ts";
import { requireOperator } from "../workbench/operatorGuard.ts";

export const TRAJECTORY_CAPABILITY_IDS = ["trajectory.list", "trajectory.read", "trajectory.step", "trajectory.candidates", "trajectory.correct", "trajectory.keep", "trajectory.export"] as const;
export interface KeptCandidate extends Candidate { readonly trajectoryId: string; readonly at: string; readonly by: string; readonly accepted?: Acceptance; readonly checked: boolean; readonly objective: string; readonly workspace?: string }

const id = (v: unknown): string => { if (typeof v !== "string" || !/^(session|assignment|task|gauntlet|check):.{1,300}$/.test(v)) throw new Error("Name a conversation, an objective, a task or a Gauntlet run."); return v; };
const evidence = (t: Trajectory): Pick<KeptCandidate, "accepted" | "checked"> => { const accepted = acceptedBy(t); return { checked: wasChecked(t), ...(accepted ? { accepted } : {}) }; };

export function trajectoryComponent(options: { readonly gauntlet?: GauntletSource; readonly getService: () => RuntimeService; readonly systemCaller: Caller; readonly semanticRefs: Readonly<Record<string, SemanticRef | undefined>> }): Component {
  const contracts = TRAJECTORY_CAPABILITY_IDS.map((name) => ({ id: name, version: "1.0.0", semanticRef: options.semanticRefs[name] }));
  const record = async (type: string, payload: unknown): Promise<void> => {
    const service = options.getService();
    const { runId } = await service.startRun(options.systemCaller, { agent: AGENT_CONFIG, input: { kind: "workbench.recorded", events: [{ type, payload }] } as unknown as Json, idempotencyKey: randomUUID() });
    for (let i = 0; i < 400; i++) {
      const run = await service.getRun(options.systemCaller, { runId });
      if (run.status === "completed") return;
      if (run.status === "failed" || run.status === "cancelled") throw new Error("This could not be recorded.");
      await new Promise((go) => setTimeout(go, 15));
    }
    throw new Error("It is not known yet whether this was recorded. Reload before you try again.");
  };
  return {
    id: "workbench:trajectory",
    provides: contracts,
    activate(fiber) {
      const provide = (name: (typeof TRAJECTORY_CAPABILITY_IDS)[number], work: (input: Record<string, unknown>, caller: Caller, ctx: HandlerContext) => Promise<unknown>) =>
        fiber.provide(contracts.find((c) => c.id === name)!, async (raw, ctx) => work((raw ?? {}) as Record<string, unknown>, { actor: ctx.actor, tenant: ctx.tenant ?? "local" }, ctx));
      const service = () => options.getService();
      const kept = async (caller: Caller): Promise<readonly KeptCandidate[]> => (await service().readProjection(caller, { name: "workbench" })).rows.flatMap((r) => (r.key.startsWith("candidate/") ? [r.value as unknown as KeptCandidate] : []));
      provide("trajectory.list", async (_input, caller) => ({ trajectories: await listTrajectories(service(), caller, options.gauntlet) }));
      provide("trajectory.read", async (input, caller) => ({ trajectory: await readTrajectory(service(), caller, id(input.id), options.gauntlet) }));
      provide("trajectory.step", async (input, caller) => readStep(service(), caller, String(input.runId ?? ""), String(input.eventId ?? "")));
      provide("trajectory.candidates", async (input, caller) => {
        const t = await readTrajectory(service(), caller, id(input.id), options.gauntlet), all = await kept(caller);
        const state = (await service().readProjection(caller, { name: "experts" })).rows.find((r) => r.key === "current")?.value as unknown as ExpertState | undefined;
        const now = evidence(t), found = candidatesOf(t, state);
        const with_ = (c: Candidate) => {
          // The same kind of thing kept from other work on the same objective adds to what is known about it.
          // One piece of work counts once, however much was kept from it.
          const others = all.filter((k, n) => k.kind === c.kind && k.trajectoryId !== t.id && k.objective === t.terms.objective && all.findIndex((x) => x.kind === k.kind && x.trajectoryId === k.trajectoryId) === n);
          return { ...c, kept: all.some((k) => k.id === c.id), standing: standingOf([now, ...others]) };
        };
        return { offered: found.offered.map(with_), not: found.not, kept: all };
      });
      provide("trajectory.correct", async (input, caller, ctx) => {
        await requireOperator(ctx, "correcting a trajectory", (event) => record(event.type, event.payload));
        const t = await readTrajectory(service(), caller, id(input.id), options.gauntlet), link = t.links.find((l) => l.id === input.linkId);
        if (!link) throw new Error("That link is not in this trajectory.");
        // What was recorded as it happened is evidence. A person may disagree with a reading of it, not with the record.
        if (link.basis === "observed" || link.basis === "declared") throw new Error("This was recorded as it happened, so it cannot be changed here.");
        if (input.verdict !== "confirmed" && input.verdict !== "rejected") throw new Error("Say whether the link is right or wrong.");
        const correction: TrajectoryCorrection = { trajectoryId: t.id, linkId: link.id, verdict: input.verdict, by: ctx.actor.id, at: new Date().toISOString(), ...(typeof input.reason === "string" && input.reason.trim() ? { reason: input.reason.trim().slice(0, 500) } : {}) };
        await record("workbench.trajectory.corrected", { correction });
        return { ok: true, correction };
      });
      provide("trajectory.keep", async (input, caller, ctx) => {
        await requireOperator(ctx, "keeping something for reuse", (event) => record(event.type, event.payload));
        const t = await readTrajectory(service(), caller, id(input.id), options.gauntlet);
        const state = (await service().readProjection(caller, { name: "experts" })).rows.find((r) => r.key === "current")?.value as unknown as ExpertState | undefined;
        const found = candidatesOf(t, state).offered.find((c) => c.id === input.candidateId);
        if (!found) throw new Error("This trajectory no longer offers that.");
        const candidate: KeptCandidate = { ...found, trajectoryId: t.id, objective: t.terms.objective, at: new Date().toISOString(), by: ctx.actor.id, ...(t.terms.workspace ? { workspace: t.terms.workspace } : {}), ...evidence(t) };
        await record("workbench.candidate.kept", { candidate });
        return { ok: true, candidate };
      });
      provide("trajectory.export", async (input, caller, ctx) => {
        await requireOperator(ctx, "exporting a trajectory", (event) => record(event.type, event.payload));
        if (!EXPORT_FORMATS.includes(input.format as ExportFormat)) throw new Error("Choose an audit export or a training export.");
        const format = input.format as ExportFormat, texts = input.texts === true, at = new Date().toISOString();
        const t = await readTrajectory(service(), caller, id(input.id), options.gauntlet), made = exportTrajectory(t, format, { by: ctx.actor.id, at, texts });
        // Recorded before it is handed over: what leaves is on record even when the download fails.
        await record("workbench.trajectory.exported", { export: { id: randomUUID(), trajectoryId: t.id, through: t.through, format, texts, hash: made.hash, by: ctx.actor.id, at } });
        return { name: made.name, mediaType: made.mediaType, hash: made.hash, base64: Buffer.from(made.bytes).toString("base64") };
      });
    },
  };
}
