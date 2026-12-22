// `containment.measure` (read) and `containment.attest` (act): the person looks at the sandbox program Workbench found
// and says they trust it. Both are a direct act of the one operator; no agent, run or other identity may call them.
import { randomUUID } from "node:crypto";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import type { Json } from "@godspeedai/cognate-events";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";
import { operatorOnly } from "../workbench/operatorGuard.ts";
import { writeContainmentConfig, type ContainmentHost } from "../containment/host.ts";
import { configFor, measureContainment, type MeasureOptions, type Measurement } from "../containment/measure.ts";

export interface ContainmentMeasurement extends Measurement {
  readonly configured: boolean;
  /** Present when trusting a program here would do nothing. */
  readonly attestRefusal?: string;
  readonly problem?: string;
}

export function containmentAdminComponent(options: {
  readonly host: ContainmentHost;
  readonly home: string;
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly operator: { readonly tenant: string; readonly actorId: string };
  readonly measureOptions?: MeasureOptions;
  /** Runs once after the sandbox becomes available in this server. */
  readonly onActivated: () => Promise<void>;
  readonly semanticRefs?: { readonly measure?: SemanticRef; readonly attest?: SemanticRef };
}): Component {
  const measureContract = { id: "containment.measure", version: "1.0.0", semanticRef: options.semanticRefs?.measure };
  const attestContract = { id: "containment.attest", version: "1.0.0", semanticRef: options.semanticRefs?.attest };

  async function onlyOperator(ctx: Parameters<typeof operatorOnly>[0] & { readonly tenant?: string }, capability: string): Promise<void> {
    const message = `${capability}: only a direct human operator may set up the sandbox`;
    await operatorOnly(ctx, capability, message);
    if (ctx.tenant !== options.operator.tenant || ctx.actor.id !== options.operator.actorId) throw new Error(message);
  }

  async function measure(trustedSha256?: string): Promise<Measurement> {
    const rows = (await options.getService().readProjection(options.systemCaller, { name: "workspaces" })).rows;
    const writableRoots = rows.flatMap((row) => {
      const root = (row.value as { readonly root?: unknown } | null)?.root;
      return typeof root === "string" ? [root] : [];
    });
    return measureContainment({ ...options.measureOptions, writableRoots, ...(trustedSha256 ? { trustedSha256 } : {}) });
  }

  const refusal = (problem?: string): string | undefined =>
    options.host.current() ? problem ? "Restart Workbench to trust the program that is there now." : "The sandbox is already set up. Restart Workbench to change it."
      : options.host.fromEnvironment ? "This server's sandbox is set by COGNATE_LINUX_CONTAINMENT_CONFIG. Change or unset it, then restart."
        : undefined;

  async function record(payload: Record<string, unknown>): Promise<void> {
    const service = options.getService();
    const { runId } = await service.startRun(options.systemCaller, {
      agent: AGENT_CONFIG,
      input: { kind: "containment.attested", attestation: payload } as unknown as Json,
      idempotencyKey: randomUUID(),
    });
    for (let i = 0; i < 400; i++) {
      const run = await service.getRun(options.systemCaller, { runId });
      if (run.status === "completed") return;
      if (run.status === "failed" || run.status === "cancelled") break;
      await Bun.sleep(15);
    }
    throw new Error("containment.attest: the attestation could not be recorded, so nothing was changed");
  }

  let attesting = false;
  return {
    id: "containment:admin",
    provides: [measureContract, attestContract],
    activate(fiber) {
      fiber.provide(measureContract, async (_raw, ctx): Promise<ContainmentMeasurement> => {
        await onlyOperator(ctx, measureContract.id);
        const problem = await options.host.problem();
        const attestRefusal = refusal(problem);
        return { ...(await measure()), configured: await options.host.ready(), ...(attestRefusal ? { attestRefusal } : {}), ...(problem ? { problem } : {}) };
      });
      fiber.provide(attestContract, async (raw, ctx) => {
        await onlyOperator(ctx, attestContract.id);
        const input = raw as { readonly executablePath?: unknown; readonly binarySha256?: unknown; readonly version?: unknown } | null;
        // The version is present only when the program could be run before being trusted.
        if (!input || typeof input !== "object" || Object.keys(input).some((key) => !["binarySha256", "executablePath", "version"].includes(key))
          || typeof input.executablePath !== "string" || typeof input.binarySha256 !== "string" || !["string", "undefined"].includes(typeof input.version)) {
          throw new Error("containment.attest: accepts the executablePath, binarySha256 and version you were shown");
        }
        const blocked = refusal(await options.host.problem());
        if (blocked) throw new Error(`containment.attest: ${blocked}`);
        if (attesting) throw new Error("containment.attest: already in progress");
        attesting = true;
        try {
          // The person's act: the program with the digest they were shown may now be run and checked.
          const measured = await measure(input.binarySha256);
          if (measured.binarySha256 !== input.binarySha256 || measured.executablePath !== input.executablePath || (input.version !== undefined && measured.version !== input.version)) {
            throw new Error("containment.attest: the program on this computer is not the one you were shown. Check again before trusting it.");
          }
          if (!measured.usable) throw new Error(`containment.attest: ${measured.reason}`);
          const config = await configFor(measured);
          await record({
            attestedBy: ctx.actor.id, tenant: ctx.tenant, attestedAt: new Date().toISOString(),
            executablePath: config.executablePath, binarySha256: config.provenance.binarySha256, version: config.provenance.version,
            source: config.provenance.source, runtimeRoots: [...config.runtimeRoots], ...(config.bunExecutable ? { bunExecutable: config.bunExecutable } : {}),
          });
          await writeContainmentConfig(options.home, config);
          options.host.activate(config);
          await options.onActivated();
          return { ok: true };
        } finally {
          attesting = false;
        }
      });
    },
  };
}
