// `agent.config`: deterministic. All side effects (secret write, provider hot-swap, path
// validation) happen in the `model.configure` / `workspace.select` capability handlers *before*
// this run is started (those handlers call `RuntimeService.startRun`, which is not recorded as an
// event itself, then this run durably records the resulting domain event). The run body only emits
// — no I/O, no randomness, replay-safe by construction.
import type { ForkedFrom } from "../capabilities/sessionRuns.ts";
import type { AgentDefinition } from "@godspeedai/cognate-runtime-api";
import type { Json } from "@godspeedai/cognate-events";
import type { SettingsPatch } from "../settings.ts";
import {
  isAgentPreset, isAppearanceMode, isContainmentQuotas, isFontSizePx, isLanguageCode,
  isPerformanceDetailMode, isPermissionMode, isPluginStatePatch, isSendBehavior, isSpendingCeilings, isToolStepBudget,
} from "../settings.ts";
import { isWorkDetailsMode } from "../workDetails.ts";
import { isShortcutOverrides } from "../shortcuts.ts";
import { WORKBENCH_EVENTS } from "../workbench/types.ts";

/** Session-surface events a validated capability may record through the `session.recorded`
 *  command (J-TASK-scope/link). `session.created` and `session.archived` have their own typed
 *  commands; this list is the recording gate for everything else, mirroring `WORKBENCH_EVENTS`. */
export const SESSION_EVENTS = ["session.task.bound", "session.harness.bound", "session.activation", "session.assignment.bound"] as const;
export type SessionEventType = (typeof SESSION_EVENTS)[number];

/** The recording run is a second validation gate: a settings event that skipped the
 *  `settings.change*` capability (a direct service startRun) still cannot make an invalid
 *  field durable. Every field is optional; present fields must validate exactly as the
 *  capability writers validate them. */
function validateSettingsPatch(patch: Partial<Record<keyof SettingsPatch, unknown>>): void {
  const checks: ReadonlyArray<readonly [string, unknown, (value: unknown) => boolean]> = [
    ["workDetails", patch.workDetails, isWorkDetailsMode],
    ["permission", patch.permission, isPermissionMode],
    ["language", patch.language, isLanguageCode],
    ["appearance", patch.appearance, isAppearanceMode],
    ["fontSize", patch.fontSize, isFontSizePx],
    ["performanceDetail", patch.performanceDetail, isPerformanceDetailMode],
    ["codingTools", patch.codingTools, (v) => typeof v === "boolean"],
    ["sendBehavior", patch.sendBehavior, isSendBehavior],
    ["preset", patch.preset, isAgentPreset],
    ["plugins", patch.plugins, isPluginStatePatch],
    ["shortcuts", patch.shortcuts, isShortcutOverrides],
    ["spending", patch.spending, isSpendingCeilings],
    ["containment", patch.containment, isContainmentQuotas],
    ["maxToolSteps", patch.maxToolSteps, isToolStepBudget],
  ];
  const unknownFields = Object.keys(patch).filter(key => !checks.some(([name]) => name === key));
  if (unknownFields.length > 0) throw new Error(`agent.config: unknown settings field(s): ${unknownFields.join(", ")}`);
  for (const [field, value, check] of checks) {
    if (value !== undefined && !check(value)) throw new Error(`agent.config: settings field ${field} failed validation`);
  }
}

export type AgentConfigInput =
  | { readonly kind: "model.configured"; readonly providerId: string; readonly baseURL: string; readonly protocol: "openai-compatible" | "openai-completions" | "openai-responses" | "anthropic-messages"; readonly model: string; readonly displayName?: string; readonly auth?: "bearer" | "none" | "api-key"; readonly apiVersion?: string; readonly prices?: { readonly inputUsdPerMillion: number; readonly outputUsdPerMillion: number } }
  /** `root` is provider-owned and opaque above the execution-world boundary; `executionWorldId`
   *  names where that root lives (see `@godspeedai/cognate-execution`). */
  | { readonly kind: "workspace.added"; readonly workspaceId: string; readonly root: string; readonly title: string; readonly executionWorldId: string }
  /** One replay-safe typed configuration run records the preflighted world and workspace. */
  | { readonly kind: "workspace.contained.added"; readonly requestId: string; readonly workspaceId: string; readonly root: string; readonly title: string; readonly executionWorldId: string; readonly worldLabel: string; readonly worldMetadata: Readonly<Record<string, string>>; readonly connection: Json }
  | { readonly kind: "workspace.selected"; readonly workspaceId: string }
  /** Usage pass U3: the sidebar's per-workspace Rename action (reference-behavior-matrix.md §12). */
  | { readonly kind: "workspace.renamed"; readonly workspaceId: string; readonly title: string }
  /** Usage pass U3: the sidebar's Delete workspace action — removes the record (and a current
   *  pointer to it); the workspace's sessions' events stay in history. */
  | { readonly kind: "workspace.deleted"; readonly workspaceId: string; readonly archiveSessionIds?: readonly string[] }
  /** #222: the operator-only settlement-writer boundary. `epoch` is monotonic (never decreases);
   *  cutover moves the workspace to the converged writer, paused is the rollback state (R6). */
  | { readonly kind: "workspace.settlement.cutover"; readonly workspaceId: string; readonly epoch: number }
  | { readonly kind: "workspace.settlement.paused"; readonly workspaceId: string; readonly epoch: number }
  /** T11 (J-CFG-provider-delete): removes a provider configuration. The handler removes the stored
   *  secret *before* this run records the deletion, so a secret is never orphaned by a crash. */
  | { readonly kind: "provider.deleted"; readonly providerId: string }
  /** T11 (J-PLG-install): durable plugin registration. `implementation` names what the catalog entry
   *  declares it can drive; a catalog entry with no implementation installs inert and the UI says so
   *  rather than pretending it runs. */
  | { readonly kind: "plugin.installed"; readonly pluginId: string; readonly implementation?: string }
  | { readonly kind: "plugin.uninstalled"; readonly pluginId: string }
  /** T11 (J-SESSION-archive): reversible, durable archiving of a conversation. The flag only changes
   *  sidebar visibility; no turn, run or event is ever deleted. */
  | { readonly kind: "session.archived"; readonly sessionId: string; readonly archived: boolean }
  | { readonly kind: "session.renamed"; readonly sessionId: string; readonly title: string }
  /** F1 (J-SESSION-pin): durable, sort-independent pinning of a conversation to the top of its
   *  sidebar list. A view-ordering fact with event-log durability; history is untouched. */
  | { readonly kind: "session.pinned"; readonly sessionId: string; readonly pinned: boolean }
  /** J-SESSION-draft: durable creation of a conversation identity *before* any prompt. The
   *  capability layer already validated the workspace and derived the deterministic session id;
   *  this run only records the fact. `title` is the literal pre-turn sidebar label. */
  | { readonly kind: "session.created"; readonly sessionId: string; readonly workspaceId: string; readonly title: string; readonly forkedFrom?: ForkedFrom }
  /** J-TASK-scope/link: an ordered batch of session-scoped events a validated capability decided to
   *  record (task bindings and binding invalidations). Same shape as `workbench.recorded`: the
   *  run body only emits, so it is replay-safe by construction. */
  | { readonly kind: "session.recorded"; readonly events: readonly { readonly type: string; readonly payload: Json }[] }
  /** A remote execution world (SSH host / WSL distribution) the operator connected. `connection` and
   *  `metadata` carry only safe facts (host, user, auth *kind*, key *path*, pinned host-key fingerprint) —
   *  never a password, passphrase or key material. */
  | { readonly kind: "execution.world.connected"; readonly worldId: string; readonly worldKind: string; readonly label: string; readonly metadata: Readonly<Record<string, string>>; readonly connection: Json }
  | { readonly kind: "execution.world.disconnected"; readonly worldId: string }
  | { readonly kind: "onboarding.dismissed"; readonly step: "notice" | "apikey" }
  /** Workbench layer: an ordered batch of `workbench.*` events a validated capability decided to record. */
  | { readonly kind: "workbench.recorded"; readonly events: readonly { readonly type: string; readonly payload: Json }[] }
  /** One paragraph the browser service observed itself; only a system recording run may write it. */
  | { readonly kind: "browser.captured"; readonly capture: Json }
  /** Word-free activity entry for a single-call disclosure; only the server's system recording run may write it. */
  | { readonly kind: "disclosure.recorded"; readonly record: Json }
  /** Who trusted which sandbox program, recorded by `containment.attest` before the settings are written. */
  | { readonly kind: "containment.attested"; readonly attestation: Json }
  | ({ readonly kind: "settings.changed" } & SettingsPatch);

export const AGENT_CONFIG = "agent.config";

export const agentConfigAgent: AgentDefinition = {
  id: AGENT_CONFIG,
  version: "1.0.0",
  records: true,
  async run(input, ctx) {
    const command = input as AgentConfigInput;
    switch (command.kind) {
      case "model.configured": {
        const { kind: _kind, ...payload } = command;
        await ctx.emit("model.configured", payload);
        return { ok: true };
      }
      case "workspace.added": {
        const { kind: _kind, ...payload } = command;
        await ctx.emit("workspace.added", payload);
        await ctx.emit("workspace.selected", { workspaceId: payload.workspaceId });
        return { ok: true };
      }
      case "workspace.contained.added": {
        const { kind: _kind, requestId: _requestId, workspaceId, root, title, executionWorldId, worldLabel, worldMetadata, connection } = command;
        await ctx.emit("execution.world.connected", {
          worldId: executionWorldId,
          worldKind: "linux-bubblewrap",
          label: worldLabel,
          metadata: worldMetadata,
          connection,
        });
        await ctx.emit("workspace.added", { workspaceId, root, title, executionWorldId });
        await ctx.emit("workspace.selected", { workspaceId });
        return { ok: true };
      }
      case "workspace.selected": {
        const { kind: _kind, ...payload } = command;
        await ctx.emit("workspace.selected", payload);
        return { ok: true };
      }
      case "workspace.renamed": {
        const { kind: _kind, ...payload } = command;
        await ctx.emit("workspace.renamed", payload);
        return { ok: true };
      }
      case "workspace.deleted": {
        const { kind: _kind, archiveSessionIds, ...payload } = command;
        // J-WS-delete: archive the workspace's sessions first so no moment shows them orphaned.
        for (const sessionId of archiveSessionIds ?? []) await ctx.emit("session.archived", { sessionId, archived: true });
        await ctx.emit("workspace.deleted", payload);
        return { ok: true };
      }
      case "workspace.settlement.cutover":
      case "workspace.settlement.paused": {
        // #73 T1: the boundary contract (drained-or-invalidated preflight, epoch = current+1,
        // mode transition rules) is enforced by the operator-only capability BEFORE it starts
        // this recording run as the system principal. A direct agent.config start by any other
        // principal (operator client, agent) must not record a boundary behind those checks —
        // the recorded starter identity below is runtime-sealed, not agent-suppliable.
        if (ctx.actor.kind !== "system") {
          throw new Error(`agent.config: ${command.kind} may only be recorded by a system recording run started by the validated workspace.settlement capability, not by ${ctx.actor.kind} "${ctx.actor.id}"`);
        }
        // Second validation gate (the capability already validated): a malformed boundary
        // never becomes durable. The epoch is the writer boundary identity (AC7).
        const { kind, workspaceId, epoch } = command;
        if (typeof workspaceId !== "string" || !workspaceId) throw new Error(`agent.config: ${kind} needs a workspaceId`);
        if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 1) throw new Error(`agent.config: ${kind} needs a positive integer epoch`);
        await ctx.emit(kind, { workspaceId, epoch });
        return { ok: true };
      }
      case "execution.world.connected":
      case "execution.world.disconnected": {
        const { kind, ...payload } = command;
        await ctx.emit(kind, payload as unknown as Json);
        return { ok: true };
      }
      case "workbench.recorded": {
        // Only workbench (and, for the session-task binding the workbench family owns, session)
        // events may be minted this way; the capability layer already validated them. One batch
        // keeps the ordering: `task.create` records the task row before its initial binding.
        const recordable: readonly string[] = [...WORKBENCH_EVENTS, ...SESSION_EVENTS];
        for (const event of command.events) {
          if (!recordable.includes(event.type)) throw new Error(`agent.config: ${event.type} is not a recordable workbench or session event`);
          await ctx.emit(event.type, event.payload);
        }
        return { ok: true };
      }
      case "browser.captured": {
        // Whoever could start this run could claim to have seen any text. The checks live in the
        // browser service, so only its recording run, started as the system principal, is accepted.
        if (ctx.actor.kind !== "system") throw new Error(`agent.config: ${command.kind} may only be recorded by the browser service, not by ${ctx.actor.kind} "${ctx.actor.id}"`);
        await ctx.emit("workbench.browser.captured", command.capture);
        return { ok: true };
      }
      case "disclosure.recorded": {
        if (ctx.actor.kind !== "system") throw new Error(`agent.config: ${command.kind} may only be recorded by the disclosure service, not by ${ctx.actor.kind} "${ctx.actor.id}"`);
        await ctx.emit("workbench.disclosure.recorded", command.record);
        return { ok: true };
      }
      case "containment.attested": {
        await ctx.emit("containment.attested", command.attestation);
        return { ok: true };
      }
      case "onboarding.dismissed": {
        const { kind: _kind, ...payload } = command;
        await ctx.emit("onboarding.dismissed", payload);
        return { ok: true };
      }
      case "provider.deleted": {
        const { kind: _kind, ...payload } = command;
        await ctx.emit("provider.deleted", payload);
        return { ok: true };
      }
      case "plugin.installed":
      case "plugin.uninstalled": {
        const { kind, ...payload } = command;
        await ctx.emit(kind, payload as unknown as Json);
        return { ok: true };
      }
      case "session.archived": {
        const { kind: _kind, ...payload } = command;
        await ctx.emit("session.archived", payload);
        return { ok: true };
      }
      case "session.renamed": {
        const { kind: _kind, ...payload } = command;
        await ctx.emit("session.renamed", payload);
        return { ok: true };
      }
      case "session.pinned": {
        const { kind: _kind, ...payload } = command;
        await ctx.emit("session.pinned", payload);
        return { ok: true };
      }
      case "session.created": {
        const { kind: _kind, ...payload } = command;
        await ctx.emit("session.created", payload as unknown as Json);
        return { ok: true };
      }
      case "session.recorded": {
        // Only session events may be minted this way; the capability layer already validated them.
        for (const event of command.events) {
          if (!(SESSION_EVENTS as readonly string[]).includes(event.type)) throw new Error(`agent.config: ${event.type} is not a session event`);
          await ctx.emit(event.type, event.payload);
        }
        return { ok: true };
      }
      case "settings.changed": {
        const { kind: _kind, ...payload } = command;
        // T8 (independent review finding): a settings event records durable operator-tenant
        // state — containment quotas included — so the recording run validates exactly what the
        // `settings.change*` capabilities validate. An unvalidated field never becomes durable.
        validateSettingsPatch(payload);
        await ctx.emit("settings.changed", payload);
        return { ok: true };
      }
      default: {
        const exhaustive: never = command;
        throw new Error(`agent.config: unknown command ${JSON.stringify(exhaustive)}`);
      }
    }
  },
};
