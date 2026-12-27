// Loads Cognate Workbench's authoritative Interaction Domain Model (IDM).
// The inherited semantic namespace is preserved for compatibility with persisted evidence.
//
// Per idm-to-cognate.md "Gaps": there is no canonical `.sea/interaction/` -> `domain/*.sea` wiring
// step in the CLI or the domainforge package. This app's decision: `domain/` does NOT copy or
// symlink the `.sea` source — it re-exports it in place, reading directly from
// `APP/.sea/interaction/interaction-model.sea` at startup via `loadSemanticProjection`. That file
// remains the single source of truth for the IDM; this module is the one place that knows its path.
import { readFile } from "node:fs/promises";
import { bindCapabilities, loadSemanticProjection, type CapabilityBinding, type SemanticProjection } from "@godspeedai/cognate-domainforge";
import type { CapabilityContract, SemanticRef } from "@godspeedai/cognate-kernel-api";
import { resourcePath } from "../src/resources.ts";

export interface Domain {
  readonly projection: SemanticProjection;
  /** `${namespace}::${EntityName}` semantic ids used by bindings below. */
  readonly semanticId: (name: string) => string;
}

/** Parse the IDM and fail fast on any error (spec: "fail fast on errors"). */
export async function loadDomain(): Promise<Domain> {
  const path = resourcePath(".sea", "interaction", "interaction-model.sea");
  const source = await readFile(path, "utf8");
  const result = loadSemanticProjection(source, { uri: `domain/${path}` });
  if (!result.ok) {
    throw new Error(`domain: failed to parse interaction-model.sea: ${JSON.stringify(result.error)}`);
  }
  const { projection } = result;
  const namespace = "deepseek-harness.interaction";
  // eslint-disable-next-line no-console
  console.log(`[domain] loaded ${projection.objects.length} semantic objects (digest ${projection.source.digest}) from ${path}`);
  return { projection, semanticId: (name) => `${namespace}::${name}` };
}

/** The executable cognitive capabilities are anchored explicitly to the IDM concepts they realize. */
export const COGNITIVE_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "case.open": "Case",
  "criterion.freeze": "SuccessCriterion",
  "world.freeze": "WorldSnapshot",
  "world.fork": "WorldSnapshot",
  "world.attach": "WorldSnapshot",
  "world.discard": "WorldSnapshot",
  "verification.run": "Verification",
  "case.derive": "Case",
  "affordance.field": "Case",
  "world.settle": "WorldSnapshot",
  "risk.assess": "RiskAssessment",
  "case.observe": "Case",
  "ui.focus.publish": "AttentionFocus",
  "ui.context": "AttentionFocus",
  "ui.request": "AttentionFocus",
  "ui.pending": "AttentionFocus",
  "experiment.round": "Experiment",
  "experiment.status": "Experiment",
  "method.review": "MethodRecommendation",
  "method.accept": "MethodRecommendation",
  "method.active": "MethodRecommendation",
};

export function cognitiveCapabilityBindings(domain: Domain): readonly CapabilityBinding[] {
  return Object.entries(COGNITIVE_CAPABILITY_ANCHORS).map(([id, entity]) => ({
    semanticId: domain.semanticId(entity),
    capability: { id, version: "1.0.0" },
  }));
}

export function bindCognitiveCapabilities(domain: Domain): Readonly<Record<string, SemanticRef>> {
  const bindings = cognitiveCapabilityBindings(domain);
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== 21) throw new Error(`domain: expected 21 cognitive contracts, got ${contracts.length}`);
  const unbound = contracts.find((contract) => !contract.semanticRef);
  if (unbound) throw new Error(`domain: cognitive capability ${unbound.id} has no SemanticRef`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef!])) as Readonly<Record<string, SemanticRef>>;
}

/**
 * Explicit capability bindings for this tranche (T5). Only capabilities this app actually publishes
 * are bound — no speculative bindings (idm-to-cognate.md traceability rule #1, handoff.md "What
 * downstream agents should NOT do").
 */
export function tranche5Bindings(domain: Domain): readonly CapabilityBinding[] {
  return [
    { semanticId: domain.semanticId("ModelProvider"), capability: { id: "model.generate", version: "1.0.0" } },
    { semanticId: domain.semanticId("ModelProvider"), capability: { id: "secret.put", version: "1.0.0" } },
    { semanticId: domain.semanticId("ModelProvider"), capability: { id: "model.configure", version: "1.0.0" } },
    { semanticId: domain.semanticId("WorkspaceRecord"), capability: { id: "workspace.select", version: "1.0.0" } },
    { semanticId: domain.semanticId("Session"), capability: { id: "session.history", version: "1.0.0" } },
  ];
}

export function bindTranche5(domain: Domain) {
  const contracts = bindCapabilities(domain.projection, tranche5Bindings(domain));
  if (contracts.length !== 5) throw new Error(`domain: expected 5 bound contracts, got ${contracts.length}`);
  const [modelGenerate, secretPut, modelConfigure, workspaceSelect, sessionHistory] = contracts as [
    CapabilityContract,
    CapabilityContract,
    CapabilityContract,
    CapabilityContract,
    CapabilityContract,
  ];
  return { modelGenerate, secretPut, modelConfigure, workspaceSelect, sessionHistory };
}

/**
 * T7 additions: `Tool` (`tool.read`/`tool.edit`/`tool.bash`/`tool.run_code`) and `WorkspaceRecord`
 * (`workspace.path`, the tool loop's root-resolution lookup). `ApprovalGate` is deliberately left
 * unbound here — it is realized as a pure decision function (`src/domain/approvalGate.ts`) plus a
 * `ctx.waitFor` continuation inside `agent.coding`, not as a `CapabilityContract`; see BINDINGS.md.
 */
export function tranche7Bindings(domain: Domain): readonly CapabilityBinding[] {
  return [
    { semanticId: domain.semanticId("Tool"), capability: { id: "tool.read", version: "1.0.0" } },
    { semanticId: domain.semanticId("Tool"), capability: { id: "tool.edit", version: "1.0.0" } },
    { semanticId: domain.semanticId("Tool"), capability: { id: "tool.bash", version: "1.0.0" } },
    { semanticId: domain.semanticId("Tool"), capability: { id: "tool.run_code", version: "1.0.0" } },
    { semanticId: domain.semanticId("WorkspaceRecord"), capability: { id: "workspace.path", version: "1.0.0" } },
  ];
}

export function bindTranche7(domain: Domain) {
  const contracts = bindCapabilities(domain.projection, tranche7Bindings(domain));
  if (contracts.length !== 5) throw new Error(`domain: expected 5 bound contracts, got ${contracts.length}`);
  const [toolRead, toolEdit, toolBash, toolRunCode, workspacePath] = contracts as [
    CapabilityContract,
    CapabilityContract,
    CapabilityContract,
    CapabilityContract,
    CapabilityContract,
  ];
  return { toolRead, toolEdit, toolBash, toolRunCode, workspacePath };
}

/**
 * T9 addition: `PlanMode` (`plan.state`, `agent.coding`'s per-turn read of the session's plan
 * mode/todos/review state — see `src/capabilities/planState.ts`). Plan mode itself is not a
 * `CapabilityContract` a UI action invokes directly; it is app events (`plan.mode.changed`,
 * `plan.todos.updated`, `plan.review.requested`, `plan.review.decided`) emitted by `agent.coding`
 * and folded by the `plans` projection — same shape as `ApprovalGate` (T7-T8: a pure decision
 * function plus a `ctx.waitFor` continuation, not a bound capability). See BINDINGS.md.
 */
export function tranche9Bindings(domain: Domain): readonly CapabilityBinding[] {
  return [{ semanticId: domain.semanticId("PlanMode"), capability: { id: "plan.state", version: "1.0.0" } }];
}

export function bindTranche9(domain: Domain) {
  const contracts = bindCapabilities(domain.projection, tranche9Bindings(domain));
  if (contracts.length !== 1) throw new Error(`domain: expected 1 bound contract, got ${contracts.length}`);
  const [planState] = contracts as [CapabilityContract];
  return { planState };
}

/**
 * T10 addition: `Subagent` (`subagent.start`, this app's own capability the `subagent` tool's
 * fire-and-forget delegation invokes directly — see `src/capabilities/subagentStart.ts` for why the
 * packaged `@godspeedai/cognate-profile-harness` one is not reused).
 */
export function tranche10Bindings(domain: Domain): readonly CapabilityBinding[] {
  return [{ semanticId: domain.semanticId("Subagent"), capability: { id: "subagent.start", version: "1.0.0" } }];
}

export function bindTranche10(domain: Domain) {
  const contracts = bindCapabilities(domain.projection, tranche10Bindings(domain));
  if (contracts.length !== 1) throw new Error(`domain: expected 1 bound contract, got ${contracts.length}`);
  const [subagentStart] = contracts as [CapabilityContract];
  return { subagentStart };
}

/**
 * Usage pass U2: `UserPreferences` — the durable Settings -> General inventory
 * (reference-behavior-matrix.md §11). One `settings.change*` capability per setting group, all
 * realized by the single `settingsChangeComponent` (`src/capabilities/settingsChange.ts`): each
 * validates its field and starts a deterministic `agent.config` run whose `settings.changed`
 * event the `settings` projection folds into its one "current" row. `settings.changeWorkDetails`
 * predates the entity (it was unbound, like `onboarding.dismiss`); creating `UserPreferences`
 * this tranche retroactively gives the whole family its semantic anchor. Order matches
 * SETTING_FIELDS in `src/capabilities/settingsChange.ts`.
 */
export function usage2Bindings(domain: Domain): readonly CapabilityBinding[] {
  return [
    { semanticId: domain.semanticId("UserPreferences"), capability: { id: "settings.changeWorkDetails", version: "1.0.0" } },
    { semanticId: domain.semanticId("UserPreferences"), capability: { id: "settings.changePermission", version: "1.0.0" } },
    { semanticId: domain.semanticId("UserPreferences"), capability: { id: "settings.changeLanguage", version: "1.0.0" } },
    { semanticId: domain.semanticId("UserPreferences"), capability: { id: "settings.changeAppearance", version: "1.0.0" } },
    { semanticId: domain.semanticId("UserPreferences"), capability: { id: "settings.changeFontSize", version: "1.0.0" } },
    { semanticId: domain.semanticId("UserPreferences"), capability: { id: "settings.changePerformanceDetail", version: "1.0.0" } },
    { semanticId: domain.semanticId("UserPreferences"), capability: { id: "settings.changeCodingTools", version: "1.0.0" } },
    { semanticId: domain.semanticId("UserPreferences"), capability: { id: "settings.changeSendBehavior", version: "1.0.0" } },
    { semanticId: domain.semanticId("UserPreferences"), capability: { id: "settings.changePreset", version: "1.0.0" } },
    { semanticId: domain.semanticId("UserPreferences"), capability: { id: "settings.changePlugin", version: "1.0.0" } },
    { semanticId: domain.semanticId("UserPreferences"), capability: { id: "settings.changeSpending", version: "1.0.0" } },
  ];
}

export function bindUsage2(domain: Domain) {
  const contracts = bindCapabilities(domain.projection, usage2Bindings(domain));
  if (contracts.length !== 11) throw new Error(`domain: expected 11 bound contracts, got ${contracts.length}`);
  return { settingsChange: contracts.map((c) => c.semanticRef) };
}

/**
 * Usage pass U3: the sidebar's per-workspace actions (reference-behavior-matrix.md §12 — Rename /
 * Delete workspace), anchored on the existing `WorkspaceRecord` entity. Realized by
 * `workspaceManageComponent` (`src/capabilities/workspaceManage.ts`); each validates against the
 * live `workspaces` projection and starts a deterministic `agent.config` run whose
 * `workspace.renamed` / `workspace.deleted` event the projection folds (a deleted current
 * workspace clears the pointer — the UI falls back to the no-workspace state).
 */
export function usage3Bindings(domain: Domain): readonly CapabilityBinding[] {
  return [
    { semanticId: domain.semanticId("WorkspaceRecord"), capability: { id: "workspace.rename", version: "1.0.0" } },
    { semanticId: domain.semanticId("WorkspaceRecord"), capability: { id: "workspace.delete", version: "1.0.0" } },
  ];
}

export function bindUsage3(domain: Domain) {
  const contracts = bindCapabilities(domain.projection, usage3Bindings(domain));
  if (contracts.length !== 2) throw new Error(`domain: expected 2 bound contracts, got ${contracts.length}`);
  return { rename: contracts[0]!.semanticRef, remove: contracts[1]!.semanticRef };
}


/**
 * Remote Workspaces (T4): the execution-world family, anchored on the `ExecutionWorld` and
 * `WorldConnection` entities the T1 model already declares. `process.exec` stands for the framework
 * `filesystem.*` / `process.exec` family (one semantic anchor, published by `@godspeedai/cognate-execution`);
 * the `execution.world.*` capabilities are this app's runtime management of worlds. Pure reads of
 * state (a world list) are not capabilities and are not bound.
 */
export function executionWorldBindings(domain: Domain): readonly CapabilityBinding[] {
  return [
    { semanticId: domain.semanticId("ExecutionWorld"), capability: { id: "process.exec", version: "1.0.0" } },
    { semanticId: domain.semanticId("ExecutionWorld"), capability: { id: "execution.world.connect", version: "1.0.0" } },
    { semanticId: domain.semanticId("ExecutionWorld"), capability: { id: "workspace.contained.select", version: "1.0.0" } },
    { semanticId: domain.semanticId("ExecutionWorld"), capability: { id: "execution.world.disconnect", version: "1.0.0" } },
    { semanticId: domain.semanticId("WorldConnection"), capability: { id: "execution.world.probe", version: "1.0.0" } },
    { semanticId: domain.semanticId("WorldConnection"), capability: { id: "execution.world.check", version: "1.0.0" } },
    { semanticId: domain.semanticId("WorldConnection"), capability: { id: "execution.containment.inspect", version: "1.0.0" } },
    { semanticId: domain.semanticId("WorldConnection"), capability: { id: "containment.measure", version: "1.0.0" } },
    { semanticId: domain.semanticId("WorldConnection"), capability: { id: "containment.attest", version: "1.0.0" } },
  ];
}

export function bindExecutionWorlds(domain: Domain) {
  const contracts = bindCapabilities(domain.projection, executionWorldBindings(domain));
  if (contracts.length !== 9) throw new Error(`domain: expected 9 bound contracts, got ${contracts.length}`);
  const [family, connect, contained, disconnect, probe, check, containmentInspect, containmentMeasure, containmentAttest] = contracts as [(typeof contracts)[number], (typeof contracts)[number], (typeof contracts)[number], (typeof contracts)[number], (typeof contracts)[number], (typeof contracts)[number], (typeof contracts)[number], (typeof contracts)[number], (typeof contracts)[number]];
  return { family: family.semanticRef, connect: connect.semanticRef, contained: contained.semanticRef, disconnect: disconnect.semanticRef, probe: probe.semanticRef, check: check.semanticRef, containmentInspect: containmentInspect.semanticRef, containmentMeasure: containmentMeasure.semanticRef, containmentAttest: containmentAttest.semanticRef };
}

/**
 * Workbench layer (Unified Harness Experience Model v2): every `WORKBENCH_CAPABILITY_IDS` entry is
 * anchored on one of the workbench Entities the IDM extension declares. `authority.check` is the
 * only capability the tool loop invokes; `workbench.seed` is infrastructure (loads the catalog) and
 * is anchored on `SkillCapability`. Explicit, like every binding here — nothing is inferred.
 */
export const WORKBENCH_ANCHORS: Readonly<Record<string, string>> = {
  "task.create": "Task",
  "task.status.change": "Task",
  "task.contract.update": "TaskContract",
  "task.review.request": "ReviewGate",
  "task.review.decide": "ReviewGate",
  "task.criterion.human-close": "ReviewGate",
  "worker.return": "ReviewGate",
  "evidence.record": "EvidenceLedger",
  "authority.check": "ProtectedEvidence",
  "authority.elevate": "ProtectedEvidence",
  "workflow.define": "Workflow",
  "workflow.instantiate": "Workflow",
  "workflow.node.advance": "Workflow",
  "skill.register": "SkillCapability",
  "workbench.seed": "SkillCapability",
  "skill.bind": "CapabilityImplementation",
  "skill.lifecycle.advance": "CapabilityImplementation",
  "automation.create": "Automation",
  "automation.advance": "Automation",
  "usage.record": "UsageLedger",
  "parallelism.plan": "ParallelPlan",
  "steer.enqueue": "SteeringInbox",
  "steer.pending": "SteeringInbox",
  "feedback.record": "GroundedFeedback",
  // RED journeys (J-TASK-scope / J-TASK-move): the Task family's visibility read and the
  // governed move mutation, anchored on the same `Task` entity as `task.create`.
  "task.list": "Task",
  "task.move": "Task",
};

export function workbenchBindings(domain: Domain): readonly CapabilityBinding[] {
  return Object.entries(WORKBENCH_ANCHORS).map(([id, entity]) => ({ semanticId: domain.semanticId(entity), capability: { id, version: "1.0.0" } }));
}

export function bindWorkbench(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = workbenchBindings(domain);
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} workbench contracts, got ${contracts.length}`);
  return Object.fromEntries(contracts.map((c) => [c.id, c.semanticRef]));
}

/**
 * T11: the completion of the workbench's disabled controls. Capabilities, each anchored on an
 * IDM entity that already described the concept (the `Plugin` entity was added to the model this
 * tranche; the rest predate it):
 *
 * - `session.setArchived` on `Session` — J-SESSION-archive; `session.rename` on `Session` — J-SESSION-rename
 * - `settings.changeShortcuts` and `config.path` on `UserPreferences` — J-PREFS-shortcuts,
 *   J-CFG-config-path (both are operator preference/config surfaces); `config.file.read` and
 *   `config.file.apply` on `UserPreferences` — J-CFG-config-edit
 * - `secrets.backend.describe` on `ModelProvider` — J-SECRETS-storage (where its API keys are kept)
 * - `provider.delete` and `model.catalog` on `ModelProvider` — J-CFG-provider-delete,
 *   J-CFG-model-catalog
 * - `plugin.install` and `plugin.uninstall` on `Plugin` — J-PLG-install
 *
 * Order matches `TRANCHE11_CAPABILITIES` in `src/server.ts`.
 */
export const TRANCHE11_ANCHORS: readonly (readonly [string, string])[] = [
  ["session.setArchived", "Session"],
  ["session.rename", "Session"],
  ["settings.changeShortcuts", "UserPreferences"],
  ["provider.delete", "ModelProvider"],
  ["model.catalog", "ModelProvider"],
  ["config.path", "UserPreferences"],
  ["config.file.read", "UserPreferences"],
  ["config.file.apply", "UserPreferences"],
  ["secrets.backend.describe", "ModelProvider"],
  ["plugin.install", "Plugin"],
  ["plugin.uninstall", "Plugin"],
];

/**
 * F1 (J-SESSION-pin): the session row menu's Pin affordance (the design's donor-parity half of
 * D-23), anchored on the `Session` entity the archive/rename capabilities already use.
 */
export const SESSION_PIN_ANCHORS: readonly (readonly [string, string])[] = [
  ["session.setPinned", "Session"],
];

export function bindSessionPin(domain: Domain) {
  const bindings = SESSION_PIN_ANCHORS.map(([id, entity]) => ({ semanticId: domain.semanticId(entity), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} session-pin contracts, got ${contracts.length}`);
  return Object.fromEntries(contracts.map((c) => [c.id, c.semanticRef])) as Readonly<Record<string, CapabilityContract["semanticRef"]>>;
}

/**
 * WP-23 (J-CASE-ASSIGNMENT-handoff): the operator's Hand off and the controls over the case
 * assignment a run is bound to, anchored on `CaseAssignment` — the FDE case assignment, which is
 * not the team `Assignment`.
 */
export const CASE_ASSIGNMENT_ANCHORS: readonly (readonly [string, string])[] = [
  ["session.caseAssignment.candidates", "CaseAssignment"],
  ["session.caseAssignment.handoff", "CaseAssignment"],
  ["session.caseAssignment.admit", "CaseAssignment"],
  ["assignment.view", "CaseAssignment"],
  ["assignment.interrupt", "CaseAssignment"],
  ["assignment.resume", "CaseAssignment"],
  ["assignment.spend", "CaseAssignment"],
  ["case.handoff.status", "CaseAssignment"],
];

export function bindCaseAssignment(domain: Domain) {
  const bindings = CASE_ASSIGNMENT_ANCHORS.map(([id, entity]) => ({ semanticId: domain.semanticId(entity), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} case-assignment contracts, got ${contracts.length}`);
  return Object.fromEntries(contracts.map((c) => [c.id, c.semanticRef])) as Readonly<Record<string, CapabilityContract["semanticRef"]>>;
}

export function tranche11Bindings(domain: Domain): readonly CapabilityBinding[] {
  return TRANCHE11_ANCHORS.map(([id, entity]) => ({ semanticId: domain.semanticId(entity), capability: { id, version: "1.0.0" } }));
}

export function bindTranche11(domain: Domain) {
  const bindings = tranche11Bindings(domain);
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} tranche-11 contracts, got ${contracts.length}`);
  return Object.fromEntries(contracts.map((c) => [c.id, c.semanticRef])) as Readonly<Record<string, CapabilityContract["semanticRef"]>>;
}

/**
 * Conformance gaps closed (2026-10-31 conformance record, items 9-11). Each capability that was
 * registered and granted without a `semanticRef` is anchored explicitly:
 * - `onboarding.dismiss` on `UserPreferences` (the durable first-run progress is an operator
 *   preference) -- J-A-first-use
 * - `execution.wsl.list` on `ExecutionWorld`, beside `process.exec` and `execution.world.connect`
 *   (it enumerates the places a WSL world can be connected) -- J-RW-select-world
 * - `observation.status` / `observation.record` on the `VerificationObservation` resource -- the
 *   read side of J-COG-realitytrace (delivery status and the correlated record)
 */
export const CONFORMANCE_GAP_ANCHORS: Readonly<Record<string, string>> = {
  "onboarding.dismiss": "UserPreferences",
  "execution.wsl.list": "ExecutionWorld",
  "observation.status": "VerificationObservation",
  "observation.record": "VerificationObservation",
};

export function bindConformanceGaps(domain: Domain) {
  const bindings = Object.entries(CONFORMANCE_GAP_ANCHORS).map(([id, concept]) => ({ semanticId: domain.semanticId(concept), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} conformance-gap contracts, got ${contracts.length}`);
  return Object.fromEntries(contracts.map((c) => [c.id, c.semanticRef])) as Readonly<Record<string, CapabilityContract["semanticRef"]>>;
}

/**
 * Native Experts & Teams capability bindings. Each contract is explicitly published by the
 * Experts, model-routing or commitment component. Semantic policies do not grant authority;
 * the mutation boundary validates permissions and commits native shared thread state with CAS.
 */
export const EXPERT_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "expert.save": "Expert",
  "expert.copy": "ExpertDefinition",
  "expert.archive": "Expert",
  "team.save": "Team",
  "team.copy": "Team",
  "team.member": "TeamMembership",
  "team.activate": "Team",
  "team.replaceOrchestrator": "TeamMembership",
  "expert.converse": "Conversation",
  "team.converse": "Conversation",
  "team.delegate": "Assignment",
  "team.handoff": "Handoff",
  "team.message": "ExpertMessage",
  "team.inbox.send": "ExpertMessage",
  "team.inbox.consume": "ExpertMessage",
  "team.inbox.cancel": "ExpertMessage",
  "team.cancel": "Assignment",
  "team.retry": "Assignment",
  "team.review": "Team",
  "team.settle": "Team",
  "expert.memory.write": "ExpertMemory",
  "expert.memory.read": "ExpertMemory",
  "expert.context": "Conversation",
  "expert.model.generate": "ExpertRun",
  "expert.tool.invoke": "ExpertEffectCommitment",
  "expert.effect.resolve": "ExpertEffectCommitment",
  "experts.seed": "ExpertDefinition",
  "experts.restore": "ExpertDefinition",
};

export function expertCapabilityBindings(domain: Domain): readonly CapabilityBinding[] {
  return Object.entries(EXPERT_CAPABILITY_ANCHORS).map(([id, entity]) => ({
    semanticId: domain.semanticId(entity),
    capability: { id, version: "1.0.0" },
  }));
}

/** A reviewed institution made to work with Experts and Teams. It adds no concept of its own: it arranges Teams. */
export const INSTITUTION_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "institution.propose": "Team", "institution.activate": "Team", "institution.rebind": "TeamMembership", "institution.retire": "Team",
  "institution.open_case": "Conversation", "institution.decide": "Assignment", "institution.advance": "Assignment",
  "institution.read": "Team", "institution.list": "Team", "institution.attention": "Assignment", "institution.answer": "Assignment",
  "mandate.propose": "Assignment", "mandate.activate": "Assignment", "mandate.manage": "Assignment", "mandate.observe": "Assignment", "mandate.list": "Assignment",
  "resource.set": "Team",
  "change.list": "Assignment", "change.answer": "Assignment", "organization.overview": "Team",
  "cell.invite": "Team", "cell.join": "Team", "cell.renew": "Team", "cell.withdraw": "Team", "cell.list": "Team",
};
export function bindInstitutionCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(INSTITUTION_CAPABILITY_ANCHORS).map(([id, entity]) => ({ semanticId: domain.semanticId(entity), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} institution contracts, got ${contracts.length}`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef]));
}

/** Reading, correcting and reusing a trajectory (J-TRAJECTORY-OBSERVE, J-TRAJECTORY-REUSE, J-TRAJECTORY-EXPORT). */
export const TRAJECTORY_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "trajectory.list": "Trajectory", "trajectory.read": "Trajectory", "trajectory.step": "Trajectory", "trajectory.chains": "WorkChain",
  "trajectory.correct": "TrajectoryCorrection", "trajectory.candidates": "CapabilityCandidate", "trajectory.keep": "CapabilityCandidate",
  "trajectory.export": "TrajectoryExport",
};
export function bindTrajectoryCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(TRAJECTORY_CAPABILITY_ANCHORS).map(([id, entity]) => ({ semanticId: domain.semanticId(entity), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} trajectory contracts, got ${contracts.length}`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef]));
}

/** Which rules are in force, what they said and what was checked (J-ASSURANCE-GOVERN, J-ASSURANCE-VERIFY, J-ASSURANCE-CHANGE). */
export const ASSURANCE_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "assurance.overview": "GovernancePack", "assurance.pack": "GovernancePack", "assurance.export": "GovernancePack", "assurance.test": "GovernancePack",
  "assurance.propose": "GovernanceChange", "assurance.change": "GovernanceChange", "assurance.decide": "GovernanceChange", "assurance.impact": "GovernanceChange",
  "assurance.gate": "AssuranceDecision", "assurance.try": "AssuranceDecision", "assurance.replay": "AssuranceDecision", "assurance.attest": "AssuranceDecision",
  "assurance.targets": "VerificationCheck", "assurance.check": "VerificationCheck", "assurance.model": "VerificationCheck", "assurance.verify": "VerificationCheck", "assurance.budget": "VerificationCheck", "assurance.tool": "VerificationCheck",
};
export function bindAssuranceCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(ASSURANCE_CAPABILITY_ANCHORS).map(([id, entity]) => ({ semanticId: domain.semanticId(entity), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} assurance contracts, got ${contracts.length}`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef]));
}

export function bindExpertCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = expertCapabilityBindings(domain);
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) {
    throw new Error(`domain: expected ${bindings.length} expert contracts, got ${contracts.length}`);
  }
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef]));
}

/** Schedule definitions and occurrence delivery specialize the existing Automation concept. */
export const SCHEDULE_CAPABILITY_ANCHORS: Readonly<Record<string,string>> = {
  "schedule.save":"Automation", "schedule.manage":"Automation",
  "schedule.list":"Automation", "schedule.dispatch":"Automation",
};
export function bindScheduleCapabilities(domain:Domain):Readonly<Record<string,CapabilityContract["semanticRef"]>> {
  const bindings=Object.entries(SCHEDULE_CAPABILITY_ANCHORS).map(([id,concept])=>({semanticId:domain.semanticId(concept),capability:{id,version:"1.0.0"}}));
  const contracts=bindCapabilities(domain.projection,bindings);
  if(contracts.length!==4)throw new Error("domain: expected four native schedule bindings");
  return Object.fromEntries(contracts.map(contract=>[contract.id,contract.semanticRef]));
}

/**
 * J-RLM-CHILD-RUN: the four provider-neutral `rlm.*` capabilities of the published Cognate recursive
 * child-run contract. They are realized by Cognate's `createRlmComponent`, wrapped by this app's
 * `governedRlmComponent` (`src/capabilities/rlmGoverned.ts`), and anchored on the `ChildRun` concept.
 */
export const RLM_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "rlm.providers": "ChildRun",
  "rlm.invoke": "ChildRun",
  "rlm.inspect": "ChildRun",
  "rlm.cancel": "ChildRun",
};
export function bindRlmCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(RLM_CAPABILITY_ANCHORS).map(([id, concept]) => ({ semanticId: domain.semanticId(concept), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} rlm bindings`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef]));
}

/** SEA-Forge as the external authority (P02): status, pending approvals, operator resolution. */
export const GOVERNANCE_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "governance.status": "ApprovalAuthority",
  "governance.approvals.list": "ApprovalAuthority",
  "governance.approval.resolve": "ApprovalAuthority",
};
export function bindGovernanceCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(GOVERNANCE_CAPABILITY_ANCHORS).map(([id, concept]) => ({ semanticId: domain.semanticId(concept), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} governance bindings`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef]));
}

/** Governed settlement (readiness P03): the declared proof and the settlement status. */
export const SETTLEMENT_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "workspace.proof.declare": "Verification",
  "workspace.proof.declare_contract": "Verification",
  "workspace.proof.current": "Verification",
  "settlement.status": "Verification",
  // #220 R-220-4: the governed why-lookup lives with the settlement capabilities (Verification anchor).
  "evidence.why": "Verification",
};
export function bindSettlementCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(SETTLEMENT_CAPABILITY_ANCHORS).map(([id, concept]) => ({ semanticId: domain.semanticId(concept), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} settlement bindings`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef]));
}

/** Operator reconciliation of an interrupted agent capability call (`ambiguous-invocation`). */
export const AMBIGUOUS_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "run.invocation.reconcile": "AgentRun",
};
export function bindAmbiguousCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(AMBIGUOUS_CAPABILITY_ANCHORS).map(([id, concept]) => ({ semanticId: domain.semanticId(concept), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} ambiguous-invocation bindings`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef]));
}

/**
 * RED journeys (J-SESSION-draft, J-WS-directory-discovery, J-TASK-scope, J-TASK-move,
 * J-RUN-task-attribution, J-TASK-expert-provenance — see
 * `docs/specs/session-workspace-task-red-journeys.md` and the journey catalog). `task.create`
 * gains scope fields and `team.converse` gains a validated `taskId` without new bindings — those
 * capabilities were already anchored on `Task`/`Conversation`; `task.list`/`task.move` join the
 * workbench Task family in `WORKBENCH_ANCHORS`. These are the remaining *new* capabilities, each
 * anchored on the entity the model already declares for it:
 *
 * - `session.create` on `Session` — the durable pre-inference draft identity (J-SESSION-draft).
 * - `session.task.bind` on `Session` — the governed Task↔Session binding mutation (J-TASK-scope).
 * - `workspace.directory.suggest` on `ExecutionWorld` — read-only directory completion in the
 *   selected execution world (J-WS-directory-discovery).
 * - `workspace.files.list` and `workspace.file.read` on `WorkspaceRecord` - read-only file
 *   browsing of a workspace for the inspector's Files tab (J-WS-files-browse).
 * - `workspace.files.search` and `workspace.file.write|create|rename|delete|restore` on
 *   `WorkspaceRecord` - a person finding and changing their own files (J-WS-files-find, -edit).
 */
export const RED_JOURNEY_ANCHORS: Readonly<Record<string, string>> = {
  // J-SESSION-compact: the person summarises earlier context by hand; the step budget is a preference.
  "session.compact": "Session",
  "settings.changeToolBudget": "UserPreferences",
  "session.create": "Session",
  "steer.put": "SteeringInbox",
  "steer.list": "SteeringInbox",
  "steer.resend": "SteeringInbox",
  "steer.withdraw": "SteeringInbox",
  "steer.claim": "SteeringInbox",
  "session.task.bind": "Session",
  "workspace.directory.suggest": "ExecutionWorld",
  "workspace.files.list": "WorkspaceRecord",
  "workspace.file.read": "WorkspaceRecord",
  "workspace.files.search": "WorkspaceRecord",
  "workspace.file.write": "WorkspaceRecord",
  "workspace.file.create": "WorkspaceRecord",
  "workspace.file.rename": "WorkspaceRecord",
  "workspace.file.delete": "WorkspaceRecord",
  "workspace.file.restore": "WorkspaceRecord",
};

export function redJourneyBindings(domain: Domain): readonly CapabilityBinding[] {
  return Object.entries(RED_JOURNEY_ANCHORS).map(([id, entity]) => ({
    semanticId: domain.semanticId(entity),
    capability: { id, version: "1.0.0" },
  }));
}

export function bindRedJourneys(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = redJourneyBindings(domain);
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) {
    throw new Error(`domain: expected ${bindings.length} RED journey contracts, got ${contracts.length}`);
  }
  const unbound = contracts.find((contract) => !contract.semanticRef);
  if (unbound) throw new Error(`domain: RED journey capability ${unbound.id} has no SemanticRef`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef!])) as Readonly<
    Record<string, CapabilityContract["semanticRef"]>
  >;
}

/**
 * J-CHECKOUT (PandaCode worktree affordance): the governed Task-to-checkout family, anchored on
 * the `Task` entity exactly as `task.move` is — each capability reads or mutates a Task-scoped
 * association. The `TaskCheckoutRecord` resource plays the same role `TaskBindingRecord` plays
 * for session bindings: the durable record type in the model, never a binding anchor.
 * - `git.branch.list` — read-only local branch inventory of the workspace's repository.
 * - `git.checkout.attach` — create/adopt a worktree and bind it to a Task (J-CHECKOUT-BIND).
 * - `git.checkout.status` / `git.checkout.merge` / `git.checkout.remove` / `git.checkout.recreate`
 *   — the guarded lifecycle (J-CHECKOUT-LIFECYCLE).
 * - `task.checkout.resolve` — read the live binding; the agent loop's recorded step
 *   (J-CHECKOUT-EXECUTION).
 */
export const CHECKOUT_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "git.branch.list": "Task",
  "git.checkout.attach": "Task",
  "git.checkout.status": "Task",
  "git.checkout.merge": "Task",
  "git.checkout.remove": "Task",
  "git.checkout.recreate": "Task",
  "task.checkout.resolve": "Task",
};

export function bindCheckoutCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(CHECKOUT_CAPABILITY_ANCHORS).map(([id, resource]) => ({
    semanticId: domain.semanticId(resource),
    capability: { id, version: "1.0.0" },
  }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) {
    throw new Error(`domain: expected ${bindings.length} checkout contracts, got ${contracts.length}`);
  }
  const unbound = contracts.find((contract) => !contract.semanticRef);
  if (unbound) throw new Error(`domain: checkout capability ${unbound.id} has no SemanticRef`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef!])) as Readonly<
    Record<string, CapabilityContract["semanticRef"]>
  >;
}

/** J-WS-git-deliver: the person's review and delivery of a workspace's changes. */
export function bindWorkspaceGitCapabilities(domain: Domain, ids: readonly string[]): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = ids.map((id) => ({ semanticId: domain.semanticId("WorkspaceRecord"), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length || contracts.some((contract) => !contract.semanticRef)) {
    throw new Error("domain: a workspace git capability has no SemanticRef");
  }
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef!]));
}

/**
 * J-HARNESS-*: external agent-harness CLIs. Detection anchors on `HarnessCli`; the durable per-
 * session binding, its resolution and the recorded turn-advance step anchor on `HarnessBinding`.
 */
export const HARNESS_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "agent.harness.list": "HarnessCli",
  "session.harness.bind": "HarnessBinding",
  "session.harness.resolve": "HarnessBinding",
  "harness.turn.advance": "HarnessBinding",
  "harness.patch.apply": "HarnessBinding",
  "harness.patch.show": "HarnessBinding",
  "harness.recovery.list": "HarnessBinding",
  "harness.recovery.remove": "HarnessBinding",
  "harness.recovery.settle": "HarnessBinding",
};

export function bindHarnessCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(HARNESS_CAPABILITY_ANCHORS).map(([id, entity]) => ({
    semanticId: domain.semanticId(entity),
    capability: { id, version: "1.0.0" },
  }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} harness contracts, got ${contracts.length}`);
  const unbound = contracts.find((contract) => !contract.semanticRef);
  if (unbound) throw new Error(`domain: harness capability ${unbound.id} has no SemanticRef`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef!])) as Readonly<
    Record<string, CapabilityContract["semanticRef"]>
  >;
}

/**
 * J-TERMINAL-session / J-BROWSER-session / J-BROWSER-inspect / J-PREVIEW-register: the desktop
 * collaboration surfaces. Terminal lifecycle anchors on `TerminalSession` (a human surface: agents
 * keep tool.bash and never hold a PTY). Browser observation, control and element feedback anchor on
 * `BrowserSession` (an annotation is a fact about a browser session's page; the durable feedback
 * handed to the agent is the PageFeedback flow). Development-server registration anchors on
 * `DevPreview`.
 */
export const SURFACES_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "terminal.open": "TerminalSession",
  "terminal.close": "TerminalSession",
  "terminal.note": "TerminalSession",
  "terminal.state": "TerminalSession",
  "browser.open": "BrowserSession",
  "browser.close": "BrowserSession",
  "browser.navigate": "BrowserSession",
  "browser.snapshot": "BrowserSession",
  "browser.screenshot": "BrowserSession",
  "browser.input": "BrowserSession",
  "browser.control": "BrowserSession",
  "browser.inspect": "BrowserSession",
  "browser.annotate": "BrowserSession",
  "browser.keepCapture": "BrowserSession",
  "preview.register": "DevPreview",
  "preview.stop": "DevPreview",
};

export function bindSurfaceCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(SURFACES_CAPABILITY_ANCHORS).map(([id, entity]) => ({
    semanticId: domain.semanticId(entity),
    capability: { id, version: "1.0.0" },
  }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} surface contracts, got ${contracts.length}`);
  const unbound = contracts.find((contract) => !contract.semanticRef);
  if (unbound) throw new Error(`domain: surface capability ${unbound.id} has no SemanticRef`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef!])) as Readonly<
    Record<string, CapabilityContract["semanticRef"]>
  >;
}

/**
 * J-CFG-provider-switch / J-CFG-provider-test: stored-provider listing, activation and connection
 * test. All three anchor on `ModelProvider`, like `model.configure`, `provider.delete` and
 * `model.catalog`.
 */
export const PROVIDER_CAPABILITY_ANCHORS: Readonly<Record<string, string>> = {
  "provider.list": "ModelProvider",
  "provider.activate": "ModelProvider",
  "provider.test": "ModelProvider",
};

export function bindProviderCapabilities(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(PROVIDER_CAPABILITY_ANCHORS).map(([id, entity]) => ({
    semanticId: domain.semanticId(entity),
    capability: { id, version: "1.0.0" },
  }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} provider contracts, got ${contracts.length}`);
  const unbound = contracts.find((contract) => !contract.semanticRef);
  if (unbound) throw new Error(`domain: provider capability ${unbound.id} has no SemanticRef`);
  return Object.fromEntries(contracts.map((contract) => [contract.id, contract.semanticRef!])) as Readonly<
    Record<string, CapabilityContract["semanticRef"]>
  >;
}

/** Effective native capacity is inspection data, distinct from advisory parallelism plans. */
export function bindRuntimeExecution(domain: Domain): CapabilityContract["semanticRef"] {
  const contracts = bindCapabilities(domain.projection, [{
    semanticId: domain.semanticId("NativeExecutionSlots"),
    capability: { id: "execution.runtime.inspect", version: "1.0.0" },
  }]);
  if (contracts.length !== 1) throw new Error("domain: expected one native runtime execution binding");
  return contracts[0]!.semanticRef;
}

/**
 * T8 production trust: durable identities/revocable sessions (J-AUTH-SESSION,
 * J-AUTH-TENANT-ISOLATION) and aggregate containment quotas (J-RW-AGGREGATE-CONTAINMENT). Session
 * administration capabilities anchor on `DurableSession` (the durable session record is the truth;
 * a browser or agent never supplies its own identity); the aggregate quota setting anchors on
 * `ContainmentQuota` (an operator preference that the containment ledger enforces fail-closed
 * across processes — it is deliberately NOT a per-user preference, so it gets its own anchor).
 */
export function bindT8Identity(domain: Domain) {
  const bindings: readonly CapabilityBinding[] = [
    { semanticId: domain.semanticId("DurableSession"), capability: { id: "identity.session.issue", version: "1.0.0" } },
    { semanticId: domain.semanticId("DurableSession"), capability: { id: "identity.session.revoke", version: "1.0.0" } },
    { semanticId: domain.semanticId("DurableSession"), capability: { id: "identity.inspect", version: "1.0.0" } },
    { semanticId: domain.semanticId("DurableSession"), capability: { id: "identity.connectHorizon", version: "1.0.0" } },
    { semanticId: domain.semanticId("ContainmentQuota"), capability: { id: "settings.changeContainment", version: "1.0.0" } },
  ];
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} T8 identity contracts, got ${contracts.length}`);
  const byId = Object.fromEntries(contracts.map(contract => [contract.id, contract.semanticRef])) as Record<string, CapabilityContract["semanticRef"]>;
  return {
    identity: { issue: byId["identity.session.issue"]!, revoke: byId["identity.session.revoke"]!, inspect: byId["identity.inspect"]!, connectHorizon: byId["identity.connectHorizon"]! },
    containment: byId["settings.changeContainment"]!,
  };
}

/**
 * Capability-bundles tranche M (§9.1): anchors for the dynamically extensible capability system.
 * Grant administration anchors on `AuthorityGrant` (the operator's durable grant of specified
 * powers to a responsible agent principal); bundle lifecycle and the runtime enablement gate
 * anchor on `CapabilityActivation` (the activation row is the invocation-gating record); the
 * dispatcher's model-facing tools anchor on `CapabilityBundle` (the packaging form of everything
 * they serve). The ten J-CAP-* canonical journeys entered the catalog in this same change set.
 */
export const CAPABILITY_RUNTIME_ANCHORS: Readonly<Record<string, string>> = {
  "authority.grant.issue": "AuthorityGrant",
  "authority.grant.revoke": "AuthorityGrant",
  "authority.grant.list": "AuthorityGrant",
  "capability.runtime.enable": "CapabilityActivation",
  "capability.bundle.register": "CapabilityBundle",
  "capability.bundle.activate": "CapabilityBundle",
  "capability.bundle.deactivate": "CapabilityBundle",
  "capability.bundle.uninstall": "CapabilityBundle",
  "workbench.safemode.status": "CapabilityBundle",
  "workbench.safemode.clear": "CapabilityBundle",
  "tool.capability_invoke": "CapabilityBundle",
  "tool.skill_load": "CapabilityBundle",
  "capability.harness.resolve": "CapabilityBundle",
  "capability.harness.refresh": "CapabilityBundle",
  "capability.mcp.start": "CapabilityBundle",
  "capability.mcp.stop": "CapabilityBundle",
  "capability.bundle.suspend": "CapabilityBundle",
  "capability.bundle.resume": "CapabilityBundle",
};

export function bindCapabilityRuntime(domain: Domain): Readonly<Record<string, CapabilityContract["semanticRef"]>> {
  const bindings = Object.entries(CAPABILITY_RUNTIME_ANCHORS).map(([id, entity]) => ({ semanticId: domain.semanticId(entity), capability: { id, version: "1.0.0" } }));
  const contracts = bindCapabilities(domain.projection, bindings);
  if (contracts.length !== bindings.length) throw new Error(`domain: expected ${bindings.length} capability-runtime contracts, got ${contracts.length}`);
  return Object.fromEntries(contracts.map((c) => [c.id, c.semanticRef])) as Readonly<Record<string, CapabilityContract["semanticRef"]>>;
}
