import { recordFact, shownLater } from "./workbench/record.ts";
import { serveNotebooks } from "@godspeedai/cognate-ui-astryx/notebooks";
import { serveArtifacts } from "@godspeedai/cognate-ui-astryx/artifacts";
import { serveModel } from "@godspeedai/cognate-domainforge";
import { serveWorkbenchSurfaces } from "./surfaceCatalog.ts";
import { claimTools, serveClaims } from "@godspeedai/cognate-realitytrace";
// Single Bun process: runtime + Connect RuntimeService + bundled React UI + CSS.
// See docs/explanation/why-single-bun-process.md for why this is a hand-composed
// `createRuntime` rather than `createHarness`.
import { fingerprint } from "./experts/state.ts";
import type { SessionAssignmentBindingRow } from "./projections/sessionAssignmentBindings.ts";
import type { FrozenRoute } from "./assignments/frozenRoute.ts";
import { FONT_CSS, FONT_FILES } from "./ui/fonts.ts";
import { bundleBrowser } from "./ui/bundle.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultHome, packaged, resourcePath } from "./resources.ts";
import { allowCapabilities, rulePolicy } from "@godspeedai/cognate-kernel-api";
import type { Policy } from "@godspeedai/cognate-kernel-api";
import { ServiceError, type AssignmentAdmission, type Caller, type RuntimeService } from "@godspeedai/cognate-runtime-api";
import { createRlmAgent, createRlmComponent, createRlmRegistry, createRuntime, type RlmProviderRegistration } from "@godspeedai/cognate-runtime-bun";
import { authorizeAssignmentAction } from "./assignments/assignmentBinding.ts";
import { detectLegacyPg0, storeConfigForHome } from "./store.ts";
import { containedLocalWorld } from "./localContainment.ts";
import { EXECUTION_POSTURE_ENV, parseExecutionPosture, postureRegistry, type ExecutionPosture } from "./executionPosture.ts";
import type { ActionPolicy, Runtime } from "@godspeedai/cognate-runtime-bun";
import { devTokenAuthenticator, seaAssignmentAdmission, ENV_SEA_ASSIGNMENT_ACTOR, ENV_SEA_ASSIGNMENT_SEMANTIC_REF, ENV_SEA_ASSIGNMENT_SOCKET, type SeaAdmissionOptions } from "@godspeedai/cognate-protocol-connect-bun";
import { registerRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { createConnectRouter } from "@connectrpc/connect";
import { createFetchHandler } from "@connectrpc/connect/protocol";
import { cobaltCss, compositionCss, explorerCss, trajectoryCss, stylesheetPaths } from "@godspeedai/cognate-ui-astryx/styles";

import { bindAssuranceCapabilities, bindRuntimeExecution, bindScheduleCapabilities, SCHEDULE_CAPABILITY_ANCHORS, bindCognitiveCapabilities, bindExpertCapabilities, EXPERT_CAPABILITY_ANCHORS, bindRlmCapabilities, RLM_CAPABILITY_ANCHORS, bindAmbiguousCapabilities, AMBIGUOUS_CAPABILITY_ANCHORS, bindGovernanceCapabilities, GOVERNANCE_CAPABILITY_ANCHORS, bindSettlementCapabilities, SETTLEMENT_CAPABILITY_ANCHORS, bindExecutionWorlds, bindWorkbench, bindTranche5, bindTranche7, bindTranche9, bindTranche10, bindSessionPin, bindTranche11, bindUsage2, bindUsage3, bindT8Identity, bindRedJourneys, bindCheckoutCapabilities, bindHarnessCapabilities, bindSurfaceCapabilities, SURFACES_CAPABILITY_ANCHORS, bindProviderCapabilities, bindConformanceGaps, loadDomain, bindCapabilityRuntime, bindCaseAssignment, bindWorkspaceGitCapabilities, bindTrajectoryCapabilities, bindInstitutionCapabilities, INSTITUTION_CAPABILITY_ANCHORS } from "../domain/index.ts";
import { trajectoryComponent, TRAJECTORY_CAPABILITY_IDS } from "./capabilities/trajectory.ts";
import { gauntletSource } from "./trajectory/gauntletSource.ts";
import { assuranceComponent, assuranceScratch, ASSURANCE_CAPABILITY_IDS, ASSURANCE_OPERATOR_IDS } from "./capabilities/assurance.ts";
import { toolbox, type Toolbox } from "./assurance/tools.ts";
import { AuthorityIndex } from "./workbench/authorityIndex.ts";
import { createRuntimeMutex } from "./workbench/runtimeMutex.ts";
import { withRequestTraceparent } from "./workbench/requestTrace.ts";
import { LifecycleRecorder } from "./workbench/lifecycleRecorder.ts";
import { authorityGrantsComponent, classifyCapabilityStore, seedOperatorRootGrant, sweepExpiredGrants } from "./capabilities/authorityGrants.ts";
import { capabilityBundlesComponent } from "./capabilities/capabilityBundles.ts";
import { capabilityRuntimeComponent, type CapabilityRuntimeHooks } from "./capabilities/capabilityRuntime.ts";
import { SafeModeController } from "./workbench/safeMode.ts";
import { loopbackRefusal } from "./loopbackGuard.ts";
import { SAFE_MODE_AUDIT_FILE, readOuterSafeModeStatus, replaySafeModeIntents, withOuterSafeModeAdmissionGate } from "./workbench/outerSafeMode.ts";
import { createMcpSupervisor, reconcileAfterIndex, type McpSupervisor } from "./capabilities/mcpManage.ts";
import { acquireLongLeaseSlot, releaseAllLongLeaseSlots, releaseLongLeaseSlot } from "./capabilities/aggregateContainment.ts";
import type { PostureRecord } from "./capabilities/execSpawn.ts";
import { runStartResolverComponent } from "./agents/runStartResolver.ts";
import { SchedulesService, schedulesComponent } from "./schedules/service.ts";
import { ScheduleEvaluator } from "./schedules/evaluator.ts";
import { SCHEDULES_THREAD } from "./schedules/types.ts";
import { createAgentExpert } from "./agents/agentExpert.ts";
import { expertsComponent, ExpertsService } from "./experts/service.ts";
import { institutionsComponent, InstitutionsService } from "./institutions/service.ts";
import { headIn, StandingWork } from "./institutions/mandates.ts";
import { seaForgeWork, type WorkAuthority } from "./institutions/authority.ts";
import { Cells, serveCells } from "./institutions/cells.ts";
import { INSTITUTIONS_THREAD_PREFIX } from "./institutions/store.ts";
import { ExpertCompletionBridge } from "./experts/bridge.ts";
import { reconcileBilling, runInvocationInspector } from "./experts/billing.ts";
import { EXPERT_AGENT, EXPERTS_THREAD } from "./experts/types.ts";
import { expertsProjection } from "./projections/experts.ts";
import { expertsBillingProjection } from "./projections/expertsBilling.ts";
import { providerRoutesProjection } from "./projections/providerRoutes.ts";
import { expertModelGenerateComponent, type ExpertModelGenerateOptions } from "./capabilities/expertModel.ts";
import { containedStdioSpawnPort } from "./capabilities/containedStdioPort.ts";
import type { ContainedStdioPortConfig } from "./capabilities/containedLaunch.ts";
import { currentEgressAdmission, rlmAdmissionGuard } from "./capabilities/rlmAdmissionGuard.ts";
import { prepareHostEgress } from "./capabilities/containedEgress.ts";
import { runInContainedLease } from "./capabilities/containedRunContext.ts";
import { profileAuthorize, type ProfileAuthority, type ProfileAuthorization } from "./capabilities/containedProfileAuthority.ts";
import { containedWorkspaceComponent, type ContainmentConfig } from "./capabilities/containedWorkspace.ts";
import { containmentAdminComponent } from "./capabilities/containmentAdmin.ts";
import { CONTAINMENT_ENV, loadContainmentHost } from "./containment/host.ts";
import type { MeasureOptions } from "./containment/measure.ts";
import { runtimeExecutionComponent, RUNTIME_EXECUTION_INSPECT } from "./capabilities/runtimeExecution.ts";
import { createExpertAdmissionResourceKeys, parseExpertAdmissionCapacity } from "./experts/admission.ts";
import { expertEffectComponent } from "./capabilities/expertEffect.ts";
import { ambiguousStepComponent } from "./capabilities/ambiguousStep.ts";
import { oneQuestionPerEffect } from "./capabilities/effectAuthority.ts";
import { contextRelease } from "./capabilities/contextRelease.ts";
import { artifactCell, externalAuthorityFromEnv, governanceComponent, type ExternalAuthority } from "./capabilities/governance.ts";
import { CriterionAdmissionAuthority } from "./capabilities/criterionAdmission.ts";
import { recordWorkbenchEvents, settlementComponent } from "./capabilities/settlement.ts";
import { createSettlementOrchestrator } from "./settlement/orchestrator.ts";
import { receiptRelayFromEnv } from "./settlement/receiptRelay.ts";
import { createShowingSink } from "./settlement/criterionChain.ts";
import { sxrIngestFromEnv } from "./settlement/sxrIngest.ts";
import { hostSignerFromEnv } from "./settlement/sxrSigning.ts";
import { realityTraceFromEnv, type RealityTraceSettings } from "./settlement/realitytrace.ts";
import { sweSeedFromEnv, type SweSeedSettings } from "./settlement/sweSeed.ts";
import { expertGovernedService } from "./experts/governance.ts";
import { AGENT_CONFIG, agentConfigAgent } from "./agents/agentConfig.ts";
import { AGENT_CODING, createAgentCodingAgent } from "./agents/agentCoding.ts";
import { createAgentHarness, type KeepFiles } from "./agents/agentHarness.ts";
import { withSessionAgent } from "./capabilities/sessionAgentGate.ts";
import { LiveConnections, WITHDRAWN } from "./auth/live.ts";
import { harnessComponent, GOVERNED_POSTURE } from "./capabilities/harness.ts";
import { harnessPatchComponent } from "./capabilities/harnessPatch.ts";
import { governedHarnessFor, sandboxDirectory, type GovernedHarnessLimits } from "./capabilities/harnessGoverned.ts";
import { harnessRecoveryComponent } from "./capabilities/harnessRecovery.ts";
import { terminalComponent } from "./capabilities/terminal.ts";
import { TerminalService } from "./terminal/service.ts";
import { localTerminalPort, wslTerminalPort } from "./terminal/local.ts";
import { sshTerminalPort } from "./terminal/ssh.ts";
import { terminalWsController, type TerminalSocketData } from "./terminal/wsController.ts";
import type { Json } from "@godspeedai/cognate-events";
import { browserComponent } from "./capabilities/browser.ts";
import { BrowserService } from "./browser/service.ts";
import { agentBrowserProvider } from "./browser/agentBrowser.ts";
import { browserWsController, type BrowserSocketData } from "./browser/wsController.ts";
import { HarnessDetector, type HarnessHostEnv } from "./agents/harness/detect.ts";
import { HarnessSessionHost } from "./agents/harness/sessions.ts";
import { sessionHarnessBindingsProjection } from "./projections/sessionHarnessBindings.ts";
import { sessionContextProjection } from "./projections/sessionContext.ts";
import { sessionCompactComponent } from "./capabilities/sessionCompact.ts";
import { createCodingHost } from "./agents/codingHost.ts";
import { resolveGeneralSettings } from "./settings.ts";
import { modelInfo } from "./agents/modelWindow.ts";
import { secretPutComponent } from "./capabilities/secretPut.ts";
import { identityAdminComponent } from "./capabilities/identityAdmin.ts";
import { connectHorizonComponent } from "./capabilities/connectHorizon.ts";
import { aggregateContainedRegistry, CONTAINMENT_THREAD, reconcileContainmentAtBoot } from "./capabilities/aggregateContainment.ts";
import { readCapture } from "./browser/capture.ts";
import { captureRead } from "./browser/captureRoute.ts";
import { disclosureAsk, disclosureRecipients, recordDisclosureActivity, DISCLOSURE_EVENT } from "./disclosure/route.ts";
import { readStoredRoutes } from "./capabilities/providerSwitch.ts";
import { accessWithdrawn, withdrawalDone, ageExpiredSessions, authenticateCaptureToken, createSessionAuthenticator, ensureIdentity, issueSession, OPERATOR_SESSION_TTL_MS, supersedeBootSessions, BOOT_SESSION_CAUSE, IDENTITY_THREAD } from "./auth/identity.ts";
import { sessionHistoryComponent } from "./capabilities/sessionHistory.ts";
import { sessionCreateComponent } from "./capabilities/sessionCreate.ts";
import { STEER_OPERATOR_IDS, STEER_RECORD_CAPABILITY_IDS, steerRecordsComponent } from "./capabilities/steerRecords.ts";
import { sessionTaskBindComponent } from "./capabilities/sessionTaskBind.ts";
import { taskCheckoutComponent } from "./capabilities/taskCheckout.ts";
import { workspaceGitComponent, WORKSPACE_GIT_CAPABILITY_IDS } from "./capabilities/workspaceGit.ts";
import { sessionTaskBindingsProjection } from "./projections/sessionTaskBindings.ts";
import { outcomeProjection } from "./projections/outcome.ts";
import { conversationProjection } from "./projections/conversation.ts";
import { createCriterionBindingResolver, type CriterionBindingReaders } from "./workbench/criterionBinding.ts";
import { withEstablishmentAuthority, type Projection } from "./workbench/establishment.ts";
import { sessionAssignmentBindingsProjection } from "./projections/sessionAssignmentBindings.ts";
import { sessionCaseAssignmentComponent } from "./capabilities/sessionCaseAssignment.ts";
import { assignmentControlsComponent } from "./capabilities/assignmentControls.ts";
import { caseHandoffStatusComponent } from "./capabilities/caseHandoffStatus.ts";
import type { HandoffSource } from "./assignments/handoffSource.ts";
import { taskCheckoutBindingsProjection } from "./projections/taskCheckoutBindings.ts";
import { modelConfigureComponent } from "./capabilities/modelConfigure.ts";
import { EXECUTION_CAPABILITY_IDS, createExecutionWorldRegistry, executionWorldsComponent } from "@godspeedai/cognate-execution";
import { executionWorldsManageComponent, restoreExecutionWorlds } from "./capabilities/executionWorlds.ts";
import { executionWorldsProjection } from "./projections/executionWorlds.ts";
import { sandboxedRootsProjection } from "./projections/sandboxedRoots.ts";
import { cognitiveComponent } from "./capabilities/cognitive.ts";
import { caseEscalateComponent, containedGauntletRunner, type GauntletRunner } from "./capabilities/caseEscalate.ts";
import { AGENT_COGNITIVE, agentCognitiveAgent } from "./agents/agentCognitive.ts";
import type { MediatorSpec } from "./cognitive/mediation.ts";
import { workspaceSelectComponent } from "./capabilities/workspaceSelect.ts";
import { workspaceFilesComponent } from "./capabilities/workspaceFiles.ts";
import { FILE_EDIT_CAPABILITIES, workspaceFileEditsComponent } from "./capabilities/workspaceFileEdits.ts";
import { workspaceSearchComponent } from "./capabilities/workspaceSearch.ts";
import { workspaceDirectorySuggestComponent } from "./capabilities/workspaceDirectorySuggest.ts";
import { workspacePathComponent } from "./capabilities/workspacePath.ts";
import { toolCapabilitiesComponent } from "./capabilities/tools.ts";
import { agentPortsComponent, readAccessChoices } from "./capabilities/agentPorts.ts";
import { gatedRegistry } from "./effectGate.ts";
import { planStateComponent } from "./capabilities/planState.ts";
import { subagentStartComponent } from "./capabilities/subagentStart.ts";
import { governedRlmComponent, type WorkbenchRlmProviderRegistration } from "./capabilities/rlmGoverned.ts";
import { onboardingDismissComponent } from "./capabilities/onboardingDismiss.ts";
import { SETTING_FIELDS, settingsChangeComponent } from "./capabilities/settingsChange.ts";
import { sessionArchiveComponent } from "./capabilities/sessionArchive.ts";
import { sessionPinComponent } from "./capabilities/sessionPin.ts";
import { previewComponent } from "./capabilities/preview.ts";
import { PreviewService } from "./preview/service.ts";
import { sessionRenameComponent } from "./capabilities/sessionRename.ts";
import { providerManageComponent } from "./capabilities/providerManage.ts";
import { providerSwitchComponent } from "./capabilities/providerSwitch.ts";
import { configPathComponent } from "./capabilities/configPath.ts";
import { configFileComponent } from "./capabilities/configFile.ts";
import { pluginInstallComponent } from "./capabilities/pluginInstall.ts";
import { pluginsProjection } from "./projections/plugins.ts";
import { PluginRegistry } from "./components/pluginRegistry.ts";
import { observationCapabilityComponent, observationOutboxFor, wireObservations, defaultSxrBin, type ObservationWiring } from "./observations.ts";
import { workspaceManageComponent } from "./capabilities/workspaceManage.ts";
import { workspaceSettlementComponent } from "./capabilities/workspaceSettlement.ts";
import { CUTOVER_EVENT, PAUSED_EVENT, createWorkspaceFence, writerEventEstablishes, writerStateFromRow } from "./settlement/writer.ts";
import { workbenchComponent, WORKBENCH_CAPABILITY_IDS } from "./capabilities/workbench.ts";
import { workbenchProjection } from "./projections/workbench.ts";
import { buildProvider, ProviderRegistry } from "./components/providerRegistry.ts";
import { isProviderKeyName, readProviderKey } from "./components/providerKey.ts";
import { modelConfigProjection } from "./projections/modelConfig.ts";
import { cognitiveProjection } from "./projections/cognitive.ts";
import { workspacesProjection } from "./projections/workspaces.ts";
import { sessionsProjection } from "./projections/sessions.ts";
import { plansProjection } from "./projections/plans.ts";
import { subagentsProjection } from "./projections/subagents.ts";
import { onboardingProjection } from "./projections/onboarding.ts";
import { settingsProjection } from "./projections/settings.ts";
import { sessionTraceProjection } from "./projections/sessionTrace.ts";
import { openSecretStore, secretScope, SECRET_SERVICE, secretBackendLabel } from "./secrets.ts";
import { secretsBackendDescribeComponent } from "./capabilities/secretsBackendDescribe.ts";

export const LOCAL_OPERATOR = { actor: { id: "operator", kind: "user" as const }, tenant: "local" };
const SYSTEM_CALLER = { actor: { id: "system", kind: "system" as const }, tenant: "local" };

export interface RunOwnershipMode {
  readonly mode: "single-process" | "multi-process";
}

/** T7 (J-EXPERT-PARALLEL): resolve the multi-process run-ownership configuration. "multi-process"
 * is exposed only behind this verified configuration, backed by the published fenced run-write
 * ownership release: every execution pass claims authoritative store-time ownership, a stale
 * owner's late run-scoped writes are fenced, and a killed process's in-flight effect requires
 * explicit reconciliation instead of a blind repeat (ambiguousSteps: "wait"). Single-process
 * restarts also wait for reconciliation of an interrupted effect; they never silently repeat it. */
export function parseRunOwnershipMode(raw: string | undefined): "single-process" | "multi-process" {
  if (raw === undefined || raw === "") return "single-process";
  if (raw === "single-process" || raw === "multi-process") return raw;
  throw new Error("COGNATE_RUN_OWNERSHIP must be 'single-process' or 'multi-process'");
}

// #147 slice 2: `loopbackRefusal` is defined in `./loopbackGuard.ts` (shared verbatim with the
// outer safe-mode shell) and re-exported below for the existing importers (`test/J-AUTH-REBIND`).
export { loopbackRefusal };

/** T8 (J-AUTH-SESSION): the dev authenticator is opt-in and loud. Any value other than an explicit
 *  "1" keeps the production posture (durable sessions only). */
export function parseDevAuth(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return false;
  if (raw === "1") return true;
  throw new Error("COGNATE_DEV_AUTH must be '1' (explicit test/dev arming) or unset");
}

/** #141 S6/R4: the public base path Horizon's `/workbench` proxy mounts this server under.
 *  The proxy strips the prefix before forwarding, so WB itself keeps serving root paths on
 *  loopback; the configured value only changes the URLs the browser side emits (entry asset
 *  refs, the Connect transport base, panel websocket URLs). Unset/empty/root = no prefix,
 *  byte-identical to direct loopback. Malformed values fail boot loudly: a half-valid prefix
 *  would emit URLs no proxy shape can honour. */
export const PUBLIC_BASE_PATH_ENV = "COGNATE_PUBLIC_BASE_PATH";
export function parsePublicBasePath(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  if (value === "" || value === "/") return "";
  const normalized = value.endsWith("/") ? value.slice(0, -1) : value;
  const segments = normalized.startsWith("/") ? normalized.slice(1).split("/") : [];
  const valid = normalized.startsWith("/")
    && !normalized.includes("//")
    && segments.length > 0
    && segments.every((segment) => /^[A-Za-z0-9._~-]+$/.test(segment) && segment !== "." && segment !== "..");
  if (!valid) throw new Error(`COGNATE_PUBLIC_BASE_PATH must be an absolute path like "/workbench" (no query, fragment, or empty segments); got ${JSON.stringify(raw)}`);
  return normalized;
}

/** The admitted coding turn for one assignment, resolved from established projection rows only:
 *  the `session-assignment-bindings` row naming the assignment (hence its session), then that
 *  session's workspace from the `sessions` row (the same source `session.caseAssignment.handoff`
 *  reads) or its `session-task-bindings` row. Ambiguous or absent state resolves to `undefined`:
 *  no session is ever invented and no client input is ever consulted. */
async function admittedCodingTurn(
  readers: CriterionBindingReaders,
  caller: Caller,
  assignmentId: string,
): Promise<{ readonly sessionId: string; readonly workspaceId: string; readonly taskId?: string; readonly route: FrozenRoute } | "unfrozen" | undefined> {
  // A read that fails stops the start: taken for "never admitted here", what was frozen would be passed over.
  const rows: readonly { readonly value: unknown }[] = await readers.readProjection(caller, "session-assignment-bindings");
  const bound = rows.map((row) => row.value as Partial<SessionAssignmentBindingRow> | null).filter((v): v is SessionAssignmentBindingRow => v?.assignmentId === assignmentId && typeof v.sessionId === "string" && v.sessionId.length > 0);
  if (new Set(bound.map((row) => row.sessionId)).size !== 1) return undefined;
  const [row] = bound;
  if (!row!.workspaceId || !row!.route) return "unfrozen";
  return { sessionId: row!.sessionId, workspaceId: row!.workspaceId, ...(row!.taskId ? { taskId: row!.taskId } : {}), route: row!.route };
}

/** WP-23 production seam (#120, PR #70): adapt a SEA provider's `{brief}` input into the turn the
 *  Workbench coding agent actually runs. The Cognate provider resolves the approved Brief but
 *  returns it as `{brief}`; `agent.coding` requires `{sessionId, workspaceId, message}` and trims
 *  the message — forwarding the brief bare would fail every assigned turn. This wrapper builds
 *  the turn from the validated assignment's Brief instruction and the admitted session/workspace
 *  state above (the `sessionCaseAssignment` pattern), never from client input: the assigned-start
 *  wire request carries none. An input that already is a complete turn passes through untouched;
 *  a non-coding agent's input is the provider's own contract and also passes through. A coding
 *  resolution with no usable instruction or no admitted turn state resolves to `undefined`, so
 *  the Connect handler denies fail-closed instead of starting a turn that cannot run. */
export function withWorkbenchTurnInput(inner: AssignmentAdmission, readers: CriterionBindingReaders): AssignmentAdmission {
  return {
    verify: (caller, ref) => inner.verify(caller, ref),
    async lookup(caller, ref) {
      const resolved = await inner.lookup(caller, ref);
      if (!resolved || resolved.agent !== AGENT_CODING) return resolved;
      const input = resolved.input as { readonly sessionId?: unknown; readonly workspaceId?: unknown; readonly message?: unknown } | null;
      const complete = typeof input?.sessionId === "string" && input.sessionId.length > 0
        && typeof input?.workspaceId === "string" && input.workspaceId.length > 0
        && typeof input?.message === "string" && input.message.trim().length > 0;
      const turn = await admittedCodingTurn(readers, caller, ref.assignmentId);
      // Never admitted here: a provider's own complete turn is all there is.
      if (complete && turn === undefined) return resolved;
      const message = complete ? input.message as string : resolved.assignment.brief.instruction;
      if (!message?.trim() || !turn) return undefined;
      if (turn === "unfrozen") throw new ServiceError("failed_precondition", "this step was admitted without a frozen workspace and model, so it cannot start. Configure a model and hand it off again.");
      // Only what was frozen at admission: never the session's task or the provider as they are now.
      return { ...resolved, input: { sessionId: turn.sessionId, workspaceId: turn.workspaceId, message, ...(turn.taskId ? { taskId: turn.taskId } : {}), assignmentId: ref.assignmentId, route: turn.route } as unknown as typeof resolved.input };
    },
  };
}

/** Scope externally authenticated agent principals to SEA assigned starts. Durable agent-kind
 *  sessions (identity.ts) exist so the agent-only SEA admission provider can authenticate a
 *  delegate; without this scope such a token could also open ordinary runs. An agent caller that
 *  is not an internal `wb-agent:*` principal may start a run only when the request is an assigned
 *  start (`assignmentLinkId`/`assignmentRef` present — the Connect handler sets the link id from
 *  its verified lookup). Internal `wb-agent:*` principals are constructed in-process (Experts,
 *  subagents) and cannot be provisioned as durable identities (actor ids forbid `:`), so the
 *  exemption is not reachable with a bearer token outside the explicit dev-auth posture. Operator
 *  (user) and system callers are untouched. */
export function withAssignedStartScope<T extends Pick<RuntimeService, "startRun">>(service: T): T {
  return {
    ...service,
    async startRun(caller: Parameters<T["startRun"]>[0], request: Parameters<T["startRun"]>[1]) {
      if (caller.actor.kind === "agent" && !caller.actor.id.startsWith("wb-agent:")
        && request.assignmentLinkId === undefined && request.assignmentRef === undefined) {
        throw new ServiceError("permission_denied", "agent principals may start only SEA-assigned runs");
      }
      return service.startRun(caller, request);
    },
  } as T;
}

/** WP-23 (#120): resolve the host's SEA assignment admission. An explicit instance is used as-is
 *  (wrapped for Workbench turn adaptation only when admitted-state readers are supplied); an
 *  explicit `null` disables admission even when the environment names a SEA socket (profile
 *  parity with `externalAuthority: null`); absent, admission is built from the environment and
 *  exists only when both the SEA socket and a semantic ref are set, so an unconfigured host
 *  behaves exactly as before — ordinary starts unchanged, assigned starts failing closed at the
 *  runtime. The provider is constructed directly (not via `seaAssignmentAdmissionFromEnv`, which
 *  cannot receive `agentOf`) so every admitted SEA delegate maps to the registered Workbench
 *  coding agent: the factory's default would dispatch the raw delegate principal id, which no
 *  registered agent names and the runtime refuses as `not_found`. The Workbench is
 *  single-tenant (`local`), so the provider's case-to-tenant mapping is that tenant; SEA
 *  entitlement and delegate checks still decide. Env parsing mirrors the Cognate env factory
 *  exactly (same names, same defaults, same fail-closed absence). */
export function resolveSeaAssignmentAdmission(
  options: { readonly seaAssignmentAdmission?: AssignmentAdmission | null; readonly seaAssignmentSend?: SeaAdmissionOptions["send"] },
  env: Readonly<Record<string, string | undefined>>,
  readers?: CriterionBindingReaders,
): AssignmentAdmission | undefined {
  if (options.seaAssignmentAdmission === null) return undefined;
  if (options.seaAssignmentAdmission) {
    return readers ? withWorkbenchTurnInput(options.seaAssignmentAdmission, readers) : options.seaAssignmentAdmission;
  }
  const endpoint = env[ENV_SEA_ASSIGNMENT_SOCKET]?.trim();
  if (!endpoint) return undefined;
  const semanticRef = env[ENV_SEA_ASSIGNMENT_SEMANTIC_REF]?.trim();
  if (!semanticRef) return undefined;
  const actorId = env[ENV_SEA_ASSIGNMENT_ACTOR]?.trim() || "cognate-service";
  const provider = seaAssignmentAdmission({
    endpoint,
    principal: { actorId, role: "service" },
    semanticRef,
    tenantOf: () => LOCAL_OPERATOR.tenant,
    agentOf: () => AGENT_CODING,
    ...(options.seaAssignmentSend ? { send: options.seaAssignmentSend } : {}),
  });
  return readers ? withWorkbenchTurnInput(provider, readers) : provider;
}

export interface ServerOptions {
  readonly port: number;
  readonly home: string;
  /** Host startup capacity; default four on a contained host, else one. Eligibility never widens captured Expert authority. */
  readonly runCapacity?: 1 | 2 | 4 | 8;
  /** T7: verified multi-process run-ownership configuration (defaults to COGNATE_RUN_OWNERSHIP,
   * then "single-process"). Multi-process semantics: fenced run writes + ambiguous-effect
   * reconciliation. Both modes wait for reconciliation of an interrupted effect (never a repeat). */
  readonly runOwnership?: "single-process" | "multi-process";
  /** Test hook: extra lower-trust mediators placed under Sentinel in `risk.assess`. */
  readonly extraMediators?: readonly MediatorSpec[];
  /** #229 fixture seam: contained-attempt executor for experiment rounds (fake-seam tests only;
   *  production uses the governed-run executor in cognitive.ts). */
  readonly experimentAttemptExecutor?: import("./cognitive/experiment.ts").ExperimentAttemptExecutor;
  /** #229 fixture seam: comparison-presentation authority (fake-seam tests only; production uses
   *  the external authority client). */
  readonly experimentSeaForge?: import("./cognitive/experiment.ts").ExperimentSeaForge;
  /** #229/PR74 fixture seam: governed-attempt deadline override (live timeout legs only). */
  readonly experimentAttemptTimeoutMs?: number;
  /** SEA-Forge#145 fixture seam: the gauntlet runner `case.escalate` spawns through (fake-seam
   * tests only; production uses the contained-port runner when `gauntletBinaryPath` is pinned in
   * the contained port config, else escalate refuses spawn-port-unavailable). Trusted host config. */
  readonly gauntletRunner?: GauntletRunner;
  /** SEA-Forge#145: host-pinned gauntlet binary for the contained-port runner. Never request-supplied. */
  readonly gauntletBinaryPath?: string;
  /** The checkers `assurance.*` runs. Tests put their own here. */
  readonly assuranceTools?: Toolbox;
  /** #145 fixture seam: checkpoint poll interval for gauntlet reconciliation tracking. */
  readonly gauntletPollMs?: number;
  /** #145 fixture seam: gauntlet tracking timeout before booking reconciled-unknown. */
  readonly gauntletTrackTimeoutMs?: number;
  /** #145: periodic gauntlet reconciliation sweep interval (thread 36; default 60s). */
  readonly gauntletSweepIntervalMs?: number;
  /** #222/#73 fixture seam: assert the converged replacement writer is active for cutover
   *  preflight in hosts that boot without a settlement orchestrator (fake-seam tests only;
   *  production leaves it unset and readiness follows orchestrator construction). */
  readonly writerActiveForTest?: boolean;
  /** Test seam (capability runtime T2): fault/observation points inside the dispatcher. Never set in production. */
  readonly capabilityRuntimeHooks?: CapabilityRuntimeHooks;
  /** Operator-authored execution-posture records (design 6.2): per world, the weaker enforcement
   *  levels the operator accepts for executable payloads. Absent = every unenforceable restriction refuses. */
  readonly executionPostureRecords?: readonly PostureRecord[];
  /** Supervisor timings for executable payloads (graceful drain, SIGTERM-to-SIGKILL). Defaults apply in production. */
  readonly mcpSupervisorTimings?: { readonly graceMs?: number; readonly killMs?: number };
  /** J-RLM-CHILD-RUN: the recursive child-run providers this host registers. Trusted host configuration,
   *  never a request; the default is empty, which leaves ordinary execution unchanged. Without
   *  `rlmContainedPort` no spawn port is registered, so a provider that needs one, containment or egress is refused. */
  readonly rlmProviders?: readonly WorkbenchRlmProviderRegistration[];
  /** SEA-Forge #114: trusted host configuration for the contained bubblewrap `StdioSpawnPort`. Absent
   *  (the default) keeps Cognate's `unavailableSpawnPort()`: providers that need a port stay refused. */
  readonly rlmContainedPort?: Omit<ContainedStdioPortConfig, "authorize" | "prepareEgress">;
  /** The authority a contained spawn asks (#116). Absent, the external SEA-Forge authority is used. A test double goes here,
   *  never around it: `profileAuthorize` composes the decision check either way, and there is no way to supply a bare hook. */
  readonly rlmProfileAuthority?: { readonly authority: ProfileAuthority; readonly worldRef: string };
  /** Deterministic provider seam; normal execution uses the published provider adapters. */
  readonly expertProviderFactory?: ExpertModelGenerateOptions["providerFactory"];
  /** Controlled fixture seam; normal application startup always evaluates durable schedules. */
  readonly enableScheduleEvaluation?: boolean;
  /** Optional schedule evaluator polling interval in milliseconds (defaults to ScheduleEvaluator's production interval). */
  readonly scheduleIntervalMs?: number;
  /** Loopback port on which other cells may ask this one for work. Not given: they cannot. */
  readonly cellPort?: number;
  /** Test seam: who decides about work between cells. Not given: SEA-Forge does when it is connected with RealityTrace, and otherwise there is no such work. */
  readonly workAuthority?: WorkAuthority;
  /** Trusted host configuration only; browser and agent inputs cannot supply binary provenance. */
  readonly containmentConfig?: ContainmentConfig;
  /** Test seam: where to look for the sandbox program and how to check it. Never request-supplied. */
  readonly containmentMeasure?: MeasureOptions;
  /** T8: the production posture authenticates durable server-issued sessions only. This explicit
   *  dev/test opt-in re-arms the legacy client-claimed `Bearer <tenant>:<actorId>` format for the
   *  test harness; a production deployment never sets it (default COGNATE_DEV_AUTH, unset). */
  readonly devAuth?: boolean;
  /** Trusted boot-time operator actor id (defaults to LOCAL_OPERATOR.actor.id); never request-supplied. */
  readonly operatorId?: string;
  /** #141 S6/R4: public base path this server is mounted under by Horizon's `/workbench`
   *  proxy (e.g. "/workbench"). Trusted host configuration only — never a request input. The
   *  server keeps serving root paths on loopback (the proxy strips the prefix); the value only
   *  prefixes the URLs the browser emits. `undefined` (the default) reads
   *  COGNATE_PUBLIC_BASE_PATH; `null` forces it off; ""/"/" mean no prefix. */
  readonly publicBasePath?: string | null;
  /** Where agent effects may run (default COGNATE_EXECUTION_POSTURE, unset = "contained"). Under
   *  "contained", commands and writes in uncontained `local` worlds are refused; "uncontained-local"
   *  is the operator's explicit opt-in to run them on this host as this user (src/executionPosture.ts). */
  readonly executionPosture?: ExecutionPosture;
  /** SEA-Forge as the external authority (P02). `undefined` reads COGNATE_GOVERNANCE and friends;
   *  `null` forces governance off. Requires the contained execution posture. */
  readonly externalAuthority?: ExternalAuthority | null;
  /** RealityTrace for governed settlement (readiness P03); default from COGNATE_REALITYTRACE_*.
   *  `null` forces it off. Requires SEA-Forge governance. */
  readonly realitytrace?: RealityTraceSettings | null;
  /** Readiness P05: the SWE_SEED binary and where declared proofs may come from (default
   *  COGNATE_SWE_SEED_BIN / COGNATE_PROOF_SOURCE; null = no SWE_SEED, any source). */
  readonly sweSeed?: SweSeedSettings | null;
  /** Host environment used to detect harness CLIs and to build their minimal child environment
   *  (default process.env / os.homedir()). Tests point it at fake binaries on a temp PATH. */
  readonly harnessHost?: HarnessHostEnv;
  /** Tighter limits for governed agent CLIs (tests). */
  readonly governedHarness?: GovernedHarnessLimits;
  /** WP-23: where the host offers approved case assignments for Hand off (Horizon's case keeper
   *  is the production source). `null` or absent means the host offers none: the Assignment
   *  control is unavailable and a hand-off is refused. Trusted host configuration only — a
   *  request can never supply the assignment.
   *
   *  Ruled deferral (#120): no production `HandoffSource` is wired. SEA serves point reads only
   *  (`assignment_binding_get` by case + assignment) and no candidate-listing verb, so there is
   *  no honest keeper-backed source to list from; inventing a list contract is refused. Until a
   *  keeper listing source exists, absent/`null` keeps the fail-closed unavailable behaviour. */
  readonly handoffSource?: HandoffSource | null;
  /** WP-23 (#120): trusted SEA assignment admission for assigned starts, wired into both the
   *  runtime (re-verification + `verified_assignment` synthesis) and the Connect handler
   *  (lookup + verify). `undefined` (the default) builds it from the environment only when
   *  COGNATE_SEA_FORGE_SOCKET and COGNATE_SEMANTIC_REF are both set; absent env ⇒ no admission,
   *  ordinary starts unchanged and assigned starts refused fail-closed. `null` forces it off
   *  even when the env is set. Trusted host configuration only. */
  readonly seaAssignmentAdmission?: AssignmentAdmission | null;
  /** Test seam for the env-built SEA provider's SFWP transport (fake `assignment_binding_get`
   *  answers). Trusted host configuration only, like `expertProviderFactory`; production startup
   *  leaves it unset and the provider speaks NDJSON over the configured unix socket. */
  readonly seaAssignmentSend?: SeaAdmissionOptions["send"];
}

export interface AppServer {
  /** Where other cells reach this one, when that is switched on. */
  readonly cellPort?: number;
  readonly url: string;
  readonly runtime: Runtime;
  readonly executionPosture: ExecutionPosture;
  /** T8: this boot's operator browser session token (the session-authenticated HTTP test seam). */
  readonly operatorSessionToken: string;
  /** #141 S6/R4: the configured public base path ("" when unset — direct loopback). */
  readonly publicBasePath: string;
  /** #116: each contained spawn SEA-Forge authorized (digests and decision id only, never raw packets). */
  readonly profileAuthorizations: () => readonly ProfileAuthorization[];
  /** P03: the settlement orchestrator, when SEA-Forge governance and RealityTrace are configured. */
  readonly settlement?: { settleRun(runId: string): Promise<void>; idle(): Promise<void>; sweepComplete: Promise<void> };
  /** T3: non-blocking notice emitted when legacy pg0 data is detected alongside SQLite default boot. */
  readonly legacyPg0Notice?: string;
  stop(): Promise<void>;
}

const GRANTED_CAPABILITIES = [
  RUNTIME_EXECUTION_INSPECT,
  ...Object.keys(SCHEDULE_CAPABILITY_ANCHORS),
  ...Object.keys(EXPERT_CAPABILITY_ANCHORS),
  ...Object.keys(INSTITUTION_CAPABILITY_ANCHORS),
  // J-RLM-CHILD-RUN: granted to the operator, system and agent principals. `rlm.providers` is operator-only
  // in the policy (it exposes the registry); invoke/inspect/cancel are not, because the governed handlers
  // enforce standing themselves and must refuse with a typed `rlm-*` code (a top-level or out-of-scope
  // caller), which a policy denial would hide.
  ...Object.keys(RLM_CAPABILITY_ANCHORS),
  ...Object.keys(AMBIGUOUS_CAPABILITY_ANCHORS),
  ...Object.keys(GOVERNANCE_CAPABILITY_ANCHORS),
  ...Object.keys(SETTLEMENT_CAPABILITY_ANCHORS),
  "model.generate",
  "model.configure",
  "secret.put",
  "workspace.select",
  "workspace.path",
  "workspace.rename",
  "workspace.delete",
  // #222 settlement-writer operator surface (handlers enforce the operator guard too).
  "workspace.settlement.current", "workspace.settlement.preflight", "workspace.settlement.cutover", "workspace.settlement.pause",
  "session.history",
  ...EXECUTION_CAPABILITY_IDS,
  "filesystem.createText",
  "filesystem.replaceText",
  "filesystem.readTextUpTo",
  "session.access.chosen",
  "execution.world.probe", "execution.wsl.list", "execution.world.connect", "execution.world.check", "execution.world.disconnect",
  "workspace.contained.select", "execution.containment.inspect", "containment.measure", "containment.attest",
  "case.open", "case.escalate", "criterion.freeze", "world.freeze", "world.fork", "world.attach", "world.discard", "verification.run", "case.derive", "affordance.field", "world.settle", "risk.assess", "case.observe", "ui.focus.publish", "ui.context", "ui.request", "ui.pending", "experiment.round", "experiment.status", "method.review", "method.accept", "method.active",
  "tool.read",
  "tool.edit",
  "tool.bash",
  "tool.run_code",
  "tool.grep",
  "tool.glob",
  "session.compact",
  "plan.state",
  "subagent.start",
  "onboarding.dismiss",
  "settings.changeWorkDetails",
  "settings.changePermission",
  "settings.changeLanguage",
  "settings.changeAppearance",
  "settings.changeFontSize",
  "settings.changePerformanceDetail",
  "settings.changeCodingTools",
  "settings.changeSendBehavior",
  "settings.changePreset",
  "settings.changePlugin",
  "settings.changeShortcuts",
  "settings.changeSpending",
  "settings.changeContainment",
  "settings.changeToolBudget",
  "identity.session.issue",
  "identity.session.revoke",
  "identity.inspect",
  "identity.connectHorizon",
  "session.setArchived",
  "session.rename",
  "session.setPinned",
  "session.create",
  ...STEER_RECORD_CAPABILITY_IDS,
  "session.task.bind",
  "session.caseAssignment.candidates",
  "session.caseAssignment.handoff",
  // #226 delegate-first admit: granted to agent principals as well as the operator (it is NOT in
  // OPERATOR_ONLY_POLICY_IDS) because the delegate itself admits its own assignment; the handler
  // is the fine-grained gate (direct client act only, delegate == caller provider-enforced, the
  // operator naming the delegate it admits for).
  "session.caseAssignment.admit",
  "assignment.view",
  "case.handoff.status",
  "assignment.interrupt",
  "assignment.resume",
  "assignment.spend",
  "agent.harness.list",
  "session.harness.bind",
  "session.harness.resolve",
  "session.turn.find",
  "harness.turn.advance",
  "harness.patch.apply",
  "harness.patch.show",
  "harness.recovery.list",
  "harness.recovery.remove",
  "harness.recovery.settle",
  // J-TERMINAL / J-BROWSER / J-PREVIEW: desktop collaboration surfaces. The mutating members
  // (terminal.open/close, browser.input, browser.close, preview.stop) are operator-only inside
  // the component; agent-invocable browser reads are added deliberately in the browser phase.
  ...Object.keys(SURFACES_CAPABILITY_ANCHORS),
  "workspace.directory.suggest",
  "workspace.files.list",
  "workspace.file.read",
  "workspace.files.search",
  ...FILE_EDIT_CAPABILITIES,
  ...WORKSPACE_GIT_CAPABILITY_IDS,
  // J-CHECKOUT (PandaCode worktree affordance): task-scoped Git checkouts. The mutating
  // capabilities are operator-only inside the component; `task.checkout.resolve` is the read the
  // agent loop needs as a recorded step, so it is granted to the system actor as well.
  "git.branch.list",
  "git.checkout.attach",
  "git.checkout.status",
  "git.checkout.merge",
  "git.checkout.remove",
  "git.checkout.recreate",
  "task.checkout.resolve",
  "provider.delete",
  "provider.list",
  "provider.activate",
  "provider.test",
  "model.catalog",
  "config.path",
  "config.file.read",
  "secrets.backend.describe",
  "config.file.apply",
  "plugin.catalog",
  "plugin.install",
  "plugin.uninstall",
  "observation.status",
  "observation.record",
  ...WORKBENCH_CAPABILITY_IDS,
  ...TRAJECTORY_CAPABILITY_IDS,
  ...ASSURANCE_CAPABILITY_IDS,
  // Capability-bundles tranche T1 (§1.2/§1.7): grant administration and the runtime enablement
  // gate. Operator-only surfaces — the policy agent branch excludes them, and each handler is
  // guarded by the shared operator check.
  "authority.grant.issue",
  "authority.grant.revoke",
  "authority.grant.list",
  "capability.runtime.enable",
  "capability.bundle.register",
  "capability.bundle.activate",
  "capability.bundle.deactivate",
  "capability.bundle.uninstall",
  "workbench.safemode.status",
  "workbench.safemode.clear",
  "tool.capability_invoke",
  "tool.skill_load",
  // T2: the run-start resolver's read-only faces (data and records, never authority).
  "capability.harness.resolve",
  "capability.harness.refresh",
  // T3: MCP server lifecycle and operator suspension. Operator-only (authorizeCapabilityOp).
  "capability.mcp.start",
  "capability.mcp.stop",
  "capability.bundle.suspend",
  "capability.bundle.resume",
];

export function buildPolicy(operator: typeof LOCAL_OPERATOR = LOCAL_OPERATOR): Policy {
  // Capability-bundles tranche P (§1.6.v): agent principals (kind "agent") are the responsible
  // actors for expert and subagent runs. The branch allows the granted set minus the surfaces
  // that are human decisions by construction — the fine-grained gate is the shared operator
  // guard inside each handler; this is the single policy point for agent-run access.
  // SLP (default 8): what a run is measured against. Changing either from inside a run would let the run widen its own
  // scope, so they are refused outright rather than merely withheld from the explicit grant.
  const GOVERNING_CONTEXT_CAPABILITIES: ReadonlySet<string> = new Set([
    "session.task.bind", "task.move", "session.harness.bind",
    // SLP row 8 audit: every other entry point that establishes governing context carries the same
    // refusal — Task creation (contract + session binding), contract rewrites (authority scopes),
    // settings writes (spending/containment/permission ceilings among them), workspace selection
    // (world choice) and world connect/disconnect. The handler guard records each refusal; this
    // policy refusal is the agent-kind backstop in front of it.
    "task.create", "task.contract.update", "workspace.select",
    // #222: the settlement-writer boundary is governing context for every later run.
    "workspace.settlement.cutover", "workspace.settlement.pause",
    "execution.world.connect", "execution.world.disconnect", "containment.attest",
    ...SETTING_FIELDS.map((f) => f.capability), "settings.changeShortcuts",
  ]);
  const OPERATOR_ONLY_POLICY_IDS: ReadonlySet<string> = new Set([
    // An agent neither shapes an institution nor decides for a person in it.
    // Looking at the organization and asking another team for help are allowed only for authorized Team Orchestrators; the handler enforces it.
    ...Object.keys(INSTITUTION_CAPABILITY_ANCHORS).filter((id) => id !== "organization.overview" && id !== "institution.open_case"),
    "harness.patch.show", "harness.recovery.list", "harness.recovery.remove", "harness.recovery.settle",
    "governance.approval.resolve", "governance.approvals.list",
    "session.compact",
    "identity.session.issue", "identity.session.revoke", "identity.inspect",
    "task.review.decide", "task.criterion.human-close", "authority.elevate",
    "workspace.proof.declare", "workspace.proof.declare_contract", "settlement.status", "evidence.why",
    "world.settle", "method.accept",
    // An agent may read the rules and suggest a change. Putting one in force, and accepting a suggestion, is for a person.
    ...ASSURANCE_OPERATOR_IDS,
    "execution.world.connect", "execution.world.disconnect", "containment.measure", "containment.attest",
    "onboarding.dismiss", "model.configure", "provider.delete", "secret.put",
    "session.setArchived", "session.rename", "session.setPinned", ...STEER_OPERATOR_IDS,
    // SLP (default 8): an agent run must not change the Task or the binding its own execution is evaluated against.
    // Binding is how a session's governing context is chosen, and a move rewrites which Task a run answers to, so a
    // run that could invoke either could widen its own scope. `session.harness.bind` is guarded for the same reason,
    // as are the other governing-context entry points in GOVERNING_CONTEXT_CAPABILITIES above (row 8 audit).
    "session.task.bind", "task.move", "task.create", "task.contract.update", "workspace.select",
    ...SETTING_FIELDS.map((f) => f.capability), "settings.changeShortcuts",
    "session.caseAssignment.candidates", "session.caseAssignment.handoff",
    "assignment.view", "assignment.interrupt", "assignment.resume", "assignment.spend",
    // The steps another product handed over, and the agent's words on them: for the person who sent them.
    "case.handoff.status",
    "plugin.install", "plugin.uninstall", "config.file.apply",
    "workspace.rename", "workspace.delete",
    "workspace.files.search", ...FILE_EDIT_CAPABILITIES,
    "workspace.settlement.current", "workspace.settlement.preflight", "workspace.settlement.cutover", "workspace.settlement.pause",
    "git.checkout.attach", "git.checkout.merge", "git.checkout.remove", "git.checkout.recreate",
    ...WORKSPACE_GIT_CAPABILITY_IDS,
    "session.harness.bind",
    "authority.grant.issue", "authority.grant.revoke", "authority.grant.list", "capability.runtime.enable",
    "workbench.safemode.clear",
    // The provider registry and its refusal reasons are operator-facing.
    "rlm.providers",
    // SEA-Forge#145 (R4): an agent must never escalate its own case into a fresh gauntlet budget.
    "case.escalate",
  ]);
  return rulePolicy(
    "deepseek-harness-app",
    [
      (request) => {
        // T8: kind "user" grants belong to exactly the one durable operator identity this
        // single-operator application boots with. A server-issued session for any other
        // provisioned identity authenticates (its own tenant partition) but holds no workbench
        // capability authority — cross-tenant capability escalation is refused here.
        if (request.actor.kind === "system" && GRANTED_CAPABILITIES.includes(request.capability.id)) {
          return { allow: true, policyId: "deepseek-harness-app", reason: `system may invoke ${request.capability.id}` };
        }
        if (request.actor.kind === "user"
          && request.tenant === operator.tenant
          && request.actor.id === operator.actor.id
          && GRANTED_CAPABILITIES.includes(request.capability.id)) {
          return { allow: true, policyId: "deepseek-harness-app", reason: `operator may invoke ${request.capability.id}` };
        }
        // §1.6.v: responsible-agent principals run the granted workbench surface minus human
        // decisions; per-principal grant intersection arrives with the authority index (T1).
        // SLP (default 8): the set above withholds the explicit grant, but the permissive default at the end of the chain
        // answered instead — so an agent run could still bind its own Task or move it, changing the governing context its
        // execution is evaluated against. The refusal is deliberately narrow: only the capabilities that change that
        // context. The rest of the operator-only set keeps its existing behaviour, where the shared operator guard inside
        // each handler is the fine-grained gate.
        if (request.actor.kind === "agent" && GOVERNING_CONTEXT_CAPABILITIES.has(request.capability.id)) {
          return { allow: false, policyId: "slp-governing-context", reason: `${request.capability.id} changes the governing context a run is evaluated against: only an operator may do this` };
        }
        if (request.actor.kind === "agent"
          && request.tenant === operator.tenant
          && GRANTED_CAPABILITIES.includes(request.capability.id)
          && !OPERATOR_ONLY_POLICY_IDS.has(request.capability.id)) {
          return { allow: true, policyId: "deepseek-harness-app", reason: `agent principal may invoke ${request.capability.id}` };
        }
        return undefined;
      },
    ],
  );
}

/**
 * SLP: which producer may *establish* each event type — the design's mapping table, transcribed. Emitting is broader
 * (the default), but establishing is granted per (event type, producer), so a new event type cannot become
 * authoritative by accident and a producer cannot establish a type that is not its business. Everything absent here is
 * recorded as a `claim`: evidence that something was asserted, not authority.
 *
 * The producers are the agent ids the runtime records for a run (`decideEmission` passes `agent` — the one fact a
 * caller cannot hold for itself), plus the agent that authored the event. Every row was verified against the emitter in
 * this tree; the table is not reasoned family by family:
 *
 *   agent.config   the recording agent, whose command list is closed (`src/agents/agentConfig.ts`)
 *   agent.coding   the coding agent's own planning events (`src/agents/agentCoding.ts`; journey J-E-plan)
 *   agent.harness  the harness agent's CLI session id (`src/agents/agentHarness.ts:98`)
 *
 * The owner's decision of 2026-12-08 permits `agent.coding` to establish the four plan event types directly rather
 * than routing them through the recording agent. They are enumerated one by one, never a `plan.*` wildcard, and each
 * is scoped to the session's planning context: the `plans` projection keys every one of them `${tenant}/${sessionId}`
 * and writes nothing else, so a plan-mode transition cannot alter a task contract, a to-do update cannot rewrite
 * governing state, and a review request cannot constitute an approval (see `test/slp-authority.test.ts`).
 */
export const ESTABLISHING_PRODUCERS: Readonly<Record<string, readonly string[]>> = {
  // Session bindings and governing context — recorded by validated capabilities through `agent.config`.
  "session.task.bound": ["agent.config"],
  // #226 delegate-first admission: recorded only by `session.caseAssignment.admit` after SEA
  // verification succeeds, through the same recording seam as the task binding above.
  "session.assignment.bound": ["agent.config"],
  // Session lifecycle progress — minted by the recording/turn agents themselves (draft creation,
  // turn start, message completion, operator archive/rename/pin through the recording run). Declared
  // establishing so their folds (the `sessions` projection) establish under enforcement; without a row
  // they stamp `claim` and the enforced runner routes them to `record` only, so no session row folds.
  "session.created": ["agent.config"],
  "session.archived": ["agent.config"],
  "session.renamed": ["agent.config"],
  "session.pinned": ["agent.config"],
  "session.turn.started": ["agent.coding", "agent.harness"],
  "message.completed": ["agent.coding", "agent.harness"],
  // Display-only progress families (0.17 fold admission): the runtime's enforced runners withhold
  // claim-standing events from EVERY projection's apply, including the non-authoritative display
  // projections (`session-trace`, `subagents`, `cognitive`, `onboarding`, `sessions`) that fold
  // these exact types. None of these types is declared authoritative by any wrapped projection
  // (the wrapper remains the authority gate; `test/slp-authority.test.ts` pins that subset), so
  // granting establishment here lets display rows fold without granting any authority. Emitters
  // verified in-tree: tool.call.* and subagent.spawned are agentCoding emits (the expert agent
  // wraps the coding program); tool.approval.requested is coding/harness; onboarding.dismissed is
  // on agentConfig's closed recording list; the cognitive family is agent.cognitive's closed set
  // (`src/agents/agentCognitive.ts`), plus sentinel.finding which agent.coding also emits.
  // run.invocation and run.waiting are recorded by the runtime executor for runs of ANY agent
  // (the run's agent is the recorded producer), so every boot agent is listed.
  "onboarding.dismissed": ["agent.config"],
  "tool.call.started": ["agent.coding", "agent.expert"],
  "tool.call.completed": ["agent.coding", "agent.expert"],
  // agent.harness emits tool.call.failed (agentHarness tool.failed); agent.expert runs the
  // coding engine under its own id, so approval events from an Expert gate carry that producer.
  "tool.call.failed": ["agent.coding", "agent.expert", "agent.harness"],
  "tool.approval.requested": ["agent.coding", "agent.harness", "agent.expert"],
  "tool.approval.decided": ["agent.coding", "agent.harness", "agent.expert"],
  "subagent.spawned": ["agent.coding", "agent.expert"],
  "run.invocation": ["agent.config", "agent.coding", "agent.harness", "agent.cognitive", "agent.expert", "agent.rlm"],
  "run.waiting": ["agent.config", "agent.coding", "agent.harness", "agent.cognitive", "agent.expert", "agent.rlm"],
  "run.resumed": ["agent.config", "agent.coding", "agent.harness", "agent.cognitive", "agent.expert", "agent.rlm"],
  "case.opened": ["agent.cognitive"],
  // SEA-Forge#145: gauntlet escalation accept/outcome facts (evidence only, never a verdict).
  "case.escalation.accepted": ["agent.cognitive"],
  "case.escalation.launched": ["agent.cognitive"],
  "case.escalation.recorded": ["agent.cognitive"],
  "criterion.frozen": ["agent.cognitive"],
  "world.baseline.frozen": ["agent.cognitive"],
  "world.candidate.frozen": ["agent.cognitive"],
  "world.candidate.rejected": ["agent.cognitive"],
  "world.settled": ["agent.cognitive"],
  "verification.observed": ["agent.cognitive"],
  "sentinel.finding": ["agent.cognitive", "agent.coding"],
  "experiment.round.completed": ["agent.cognitive"],
  "experiment.round.recorded": ["agent.cognitive"],
  "experiment.declared": ["agent.cognitive"],
  "experiment.comparison.recorded": ["agent.cognitive"],
  "method.recommended": ["agent.cognitive"],
  "method.accepted": ["agent.cognitive"],
  "ui.focus.proposed": ["agent.cognitive"],
  "session.harness.bound": ["agent.config"],
  "workbench.checkout.bound": ["agent.config"],
  "workbench.checkout.removed": ["agent.config"],
  // Execution worlds, the workspace and its shape.
  "execution.world.connected": ["agent.config"],
  "execution.world.disconnected": ["agent.config"],
  "workspace.added": ["agent.config"],
  "workspace.renamed": ["agent.config"],
  "workspace.deleted": ["agent.config"],
  "workspace.selected": ["agent.config"],
  // #222: the settlement-writer boundary events, recorded only by the operator-only
  // workspace.settlement.* capabilities through agent.config.
  "workspace.settlement.cutover": ["agent.config"],
  "workspace.settlement.paused": ["agent.config"],
  // Configuration and the plugin registry.
  "model.configured": ["agent.config"],
  "provider.deleted": ["agent.config"],
  "settings.changed": ["agent.config"],
  "plugin.installed": ["agent.config"],
  "plugin.uninstalled": ["agent.config"],
  // The harness agent's own CLI session id, which the next turn resumes from.
  "harness.session.recorded": ["agent.harness"],
  "harness.context.reported": ["agent.harness"],
  // Plan mode. Four explicit rows, never a wildcard: the coding agent may record its own planning state, and nothing
  // else in the Workbench may establish these.
  // What the coding agent's turn knows and how it ended.
  "agent.instructions.loaded": ["agent.coding"],
  "agent.context.measured": ["agent.coding"],
  "agent.steer.given": ["agent.coding"],
  "agent.context.compacted": ["agent.coding"],
  "agent.turn.paused": ["agent.coding"],
  "plan.mode.changed": ["agent.coding"],
  "plan.todos.updated": ["agent.coding"],
  "plan.review.requested": ["agent.coding"],
  "plan.review.decided": ["agent.coding"],
  // The recording agent records these on its closed command list (`src/agents/agentConfig.ts`).
  "capability.mcp.exited": ["agent.config"],
  "capability.mcp.spawn.intended": ["agent.config"],
  "capability.mcp.spawned": ["agent.config"],
  "workbench.authority.elevated": ["agent.config"],
  "workbench.automation.advanced": ["agent.config"],
  "workbench.automation.created": ["agent.config"],
  "workbench.browser.annotated": ["agent.config"],
  "workbench.browser.captured": ["agent.config"],
  [DISCLOSURE_EVENT]: ["agent.config"],
  "workbench.browser.closed": ["agent.config"],
  "workbench.browser.control.changed": ["agent.config"],
  "workbench.browser.navigated": ["agent.config"],
  "workbench.browser.opened": ["agent.config"],
  "workbench.browser.screenshot": ["agent.config"],
  "workbench.capability.bound": ["agent.config"],
  "workbench.capability.lifecycle.advanced": ["agent.config"],
  "workbench.capability.registered": ["agent.config"],
  "workbench.evidence.recorded": ["agent.config"],
  // #220: why-lookup results are recorded by the evidence.why handler through the recording run.
  "workbench.evidence.lookup.recorded": ["agent.config"],
  "workbench.feedback.recorded": ["agent.config"],
  "workbench.trajectory.corrected": ["agent.config"],
  "workbench.candidate.kept": ["agent.config"],
  "workbench.trajectory.exported": ["agent.config"],
  "workbench.assurance.kept": ["agent.config"],
  "workbench.assurance.recorded": ["agent.config"],
  "workbench.preview.registered": ["agent.config"],
  // #217: governed settlement records are written by the host orchestrator through the
  // recording run (`recordWorkbenchEvents` -> `agent.config`), and the declared proof by
  // the settlement capability through the same recording run. Without these rows they
  // stamped `claim` and no authoritative fold could consume them.
  "workbench.proof.declared": ["agent.config"],
  "workbench.review.decided": ["agent.config"],
  "workbench.settlement.evidence": ["agent.config"],
  "workbench.settlement.recorded": ["agent.config"],
  "workbench.review.requested": ["agent.config"],
  "workbench.steer.enqueued": ["agent.config"],
  "workbench.task.contract.updated": ["agent.config"],
  "workbench.task.created": ["agent.config"],
  "workbench.task.criterion.approved": ["agent.config"],
  "workbench.task.moved": ["agent.config"],
  "workbench.terminal.closed": ["agent.config"],
  "workbench.terminal.command": ["agent.config"],
  "workbench.terminal.recording": ["agent.config"],
  "workbench.terminal.opened": ["agent.config"],
  "workbench.worker.returned": ["agent.config"],
  "workbench.workflow.defined": ["agent.config"],
  "workbench.workflow.instantiated": ["agent.config"],
  "workbench.workflow.node.changed": ["agent.config"],
  // Agent runs record their own progress; the design notes that a status change from a run is limited to the
  // `finished` flag, which the fold enforces rather than this table.
  // An Expert runs the same loop as agent.coding, so its refusals are decisions of the same standing.
  "authority.decision.recorded": ["agent.coding", "agent.expert", "agent.harness", "agent.config"],
  "workbench.protection.blocked": ["agent.coding"],
  "workbench.steer.consumed": ["agent.coding"],
  "workbench.task.activity": ["agent.coding"],
  "workbench.task.status.changed": ["agent.config", "agent.coding"],
  "workbench.usage.recorded": ["agent.config", "agent.coding", "agent.harness"],
  // Written through the recording run as well as the lifecycle recorder: the capability-runtime and grant families
  "authority.grant.expired": ["agent.config"],
  "authority.grant.revoked": ["agent.config"],
  "capability.activation_failed": ["agent.config"],
  "capability.binding.retired": ["agent.config"],
  "capability.bundle.validated": ["agent.config"],
  "capability.repoint_failed": ["agent.config"],
  "session.activation": ["agent.config"],
  "workbench.capability_runtime.remediation_verified": ["agent.config"],
  // Capability lifecycle, the grant ledger and safe mode. Written through the recording run in this tree (and by the
  // lifecycle recorder, which stamps `enforcement` itself). The design gives these families to the system recorder;
  // the recording run is that recorder here, so it gets the row and an agent run still gets nothing.
  "authority.grant.issued": ["agent.config"],
  "capability.activated": ["agent.config"],
  "capability.bundle.registered": ["agent.config"],
  "capability.deactivated": ["agent.config"],
  "capability.integrity_failed": ["agent.config"],
  "capability.repointed": ["agent.config"],
  "capability.resumed": ["agent.config"],
  "capability.suspended": ["agent.config"],
  "capability.uninstalled": ["agent.config"],
  "capability.validation_failed": ["agent.config"],
  "workbench.bundles.pruned": ["agent.config"],
  "workbench.capability_runtime.enabled": ["agent.config"],
  "workbench.preview.stopped": ["agent.config"],
  "workbench.safemode.boot_attempted": ["agent.config"],
  "workbench.safemode.cleared": ["agent.config"],
  // Recorded by the lifecycle recorder, which stamps `enforcement` on its own writes; no producer row grants an
  // agent or a recording run these, so emitting one through the append seam is recorded as a claim.
  // "authority.grant.issued": none,
  // "capability.activated": none,
  // "capability.bundle.registered": none,
  // "capability.deactivated": none,
  // "capability.integrity_failed": none,
  // "capability.repointed": none,
  // "capability.resumed": none,
  // "capability.suspended": none,
  // "capability.uninstalled": none,
  // "capability.validation_failed": none,
  // "workbench.bundles.pruned": none,
  // "workbench.capability_runtime.enabled": none,
  // "workbench.preview.stopped": none,
  // "workbench.safemode.boot_attempted": none,
  // "workbench.safemode.cleared": none,
  // Folded but emitted nowhere in this tree: no row, so they can never establish. Declared in the projection so a
  // future emitter cannot make them authoritative without adding a row here.
};

/**
 * SLP: types the runtime writes itself, outside the append seam, stamping `standing: enforcement` — the lifecycle
 * recorder's own commit, and `run.started` composed inside `run.start`. They have no producer row on purpose: an agent
 * or a recording run emitting one of them through the seam is still recorded as a `claim`. Declared so the conformance
 * test can tell "no producer" apart from "the runtime wrote it".
 */
export const RUNTIME_STAMPED_EVENT_TYPES: ReadonlySet<string> = new Set([
  "authority.grant.issued", "capability.activated", "capability.bundle.registered", "capability.deactivated",
  "capability.integrity_failed", "capability.repointed", "capability.resumed", "capability.suspended",
  "capability.uninstalled", "capability.validation_failed", "workbench.bundles.pruned",
  "workbench.capability_runtime.enabled", "workbench.preview.stopped", "workbench.safemode.boot_attempted",
  "workbench.safemode.cleared",
  // Composed inside `run.start` from the authenticated caller and stamped the same way (Cognate #113);
  // `run.started` itself carries `standing: enforcement` in its metadata (runtime-bun service).
  "run.started",
  // #217 verified under Cognate 0.19: `run.completed`/`run.failed` are appended by the executor
  // with origin "runtime" (standing enforcement), and `run.cancelled` is composed by the service
  // with `standing: enforcement`. No producer row: an agent emitting one through the seam is a claim.
  "run.completed",
  "run.failed",
  "run.cancelled",
]);

/** Folded, but emitted nowhere in this tree. No producer row and no recorder write, so they can never establish. */
export const UNPRODUCED_EVENT_TYPES: ReadonlySet<string> = new Set([
  "workbench.kernel.observed.fiber_state", "workbench.kernel.observed.provided",
  "workbench.kernel.observed.withdrawn",
]);

/** The event types that any producer may establish, derived so the two cannot drift. */
export const ESTABLISHING_EVENT_TYPES: ReadonlySet<string> = new Set(Object.keys(ESTABLISHING_PRODUCERS));

/**
 * SLP: digest of the establishing-producer table, composed into the `session-task-bindings` projection version
 * so a change to who may establish rebuilds that projection instead of letting old rows stand under new rules
 * (design constraint 4: a projection's version includes the policy digest). Canonical: types and producers
 * sorted, so table ordering in source cannot churn the digest.
 */
export function establishingPolicyDigest(table: Readonly<Record<string, readonly string[]>> = ESTABLISHING_PRODUCERS): string {
  const canonical = Object.keys(table).sort().map((type) => `${type}=${[...table[type]!].sort().join(",")}`).join("\n");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * SLP admission: refuse to start unless the runtime reports `eventAuthority === "enforce"`. Exported so the
 * refusal is proven directly, not only inferred from a successful boot elsewhere.
 */
export function assertEventAuthorityEnforced(runtime: { readonly eventAuthority: string }): void {
  if (runtime.eventAuthority !== "enforce") {
    throw new Error(`producer authority over events is required: runtime reports eventAuthority=${runtime.eventAuthority}`);
  }
}

/**
 * SLP: the projections whose state is authority-critical, declared beside their registration. `withEstablishmentAuthority`
 * applies the standing rule once per projection, so the check is not copied into each `apply`. A projection added to
 * `PROJECTION_REGISTRY` without being wrapped (or without an entry in `NON_AUTHORITATIVE_PROJECTIONS`) fails the
 * conformance test in `test/slp-authority.test.ts` — that is what stops a new projection from silently escaping.
 */
export const PROJECTION_REGISTRY: readonly { readonly projection: Projection; readonly public: true }[] = [
  { projection: expertsProjection, public: true },
  { projection: expertsBillingProjection, public: true },
  // Establishment is declared per projection, beside its registration: these are the event types each one derives
  // authority-critical state from. Everything else it folds passes through untouched.
  { projection: withEstablishmentAuthority(providerRoutesProjection, ["model.configured", "provider.deleted"]), public: true },
  { projection: withEstablishmentAuthority(modelConfigProjection, ["model.configured", "provider.deleted"]), public: true },
  { projection: withEstablishmentAuthority(workspacesProjection, ["workspace.added", "workspace.renamed", "workspace.deleted", "workspace.selected", "workspace.settlement.cutover", "workspace.settlement.paused"]), public: true },
  { projection: cognitiveProjection, public: true },
  { projection: withEstablishmentAuthority(executionWorldsProjection, ["execution.world.connected", "execution.world.disconnected"]), public: true },
  { projection: withEstablishmentAuthority(sandboxedRootsProjection, ["execution.world.connected"]), public: true },
  { projection: sessionsProjection, public: true },
  // SLP vertical: strict both-checks (standing + recorded establishment decision; legacy refused) and the
  // policy digest in the version, so a producer-table change rebuilds this projection.
  { projection: withEstablishmentAuthority(sessionTaskBindingsProjection, ["session.task.bound"], { strictAuthority: true, policyDigest: establishingPolicyDigest() }), public: true },
  // #217 outcome ladder: registered NON-strict (fold-and-mark) with the policy digest, mirroring
  // the session-task-bindings registration. Legacy rows fold as historical labelled rows only
  // (the fold demotes them; the wrapper bumps the legacy provenance counter), claim/undefined
  // are refused by the wrapper in `apply`, and claim assertions surface through `record()`.
  { projection: withEstablishmentAuthority(outcomeProjection, [
    "authority.decision.recorded",
    "run.cancelled",
    "run.completed",
    "run.failed",
    "run.invocation",
    "run.started",
    "session.task.bound",
    "tool.approval.decided",
    "tool.approval.requested",
    "tool.call.failed",
    "workbench.evidence.recorded",
    "workbench.proof.declared",
    "workbench.review.decided",
    "workbench.review.requested",
    "workbench.settlement.evidence",
    "workbench.settlement.recorded",
    "workbench.task.contract.updated",
    "workbench.task.created",
    "workbench.task.criterion.approved",
    "world.settled",
  ], { policyDigest: establishingPolicyDigest() }), public: true },
  // #219 conversation chronology: wrapped like task-outcomes (verdict-bearing types establish
  // only at decision/enforcement standing; display types pass through; claim arrives via
  // record() as assertion rows). The establishing types are the outcome fold's set plus, from
  // #220, why-lookup results (conversation-only; deliberately not in the outcome fold).
  { projection: withEstablishmentAuthority(conversationProjection, [
    "authority.decision.recorded",
    "run.cancelled",
    "run.completed",
    "run.failed",
    "run.invocation",
    "run.started",
    "session.task.bound",
    "tool.approval.decided",
    "tool.approval.requested",
    "tool.call.failed",
    "workbench.evidence.recorded",
    // #220: lookup results establish in conversation only (deliberately NOT the outcome fold).
    "workbench.evidence.lookup.recorded",
    "workbench.proof.declared",
    "workbench.review.decided",
    "workbench.review.requested",
    "workbench.settlement.evidence",
    "workbench.settlement.recorded",
    "workbench.task.contract.updated",
    "workbench.task.created",
    "workbench.task.criterion.approved",
    "world.settled",
  ], { policyDigest: establishingPolicyDigest() }), public: true },
  // #226: the handed-off run's `run.started` plus the delegate-first admission event establish this fold.
  { projection: withEstablishmentAuthority(sessionAssignmentBindingsProjection, ["run.started", "session.assignment.bound"], { policyDigest: establishingPolicyDigest() }), public: true },
  { projection: withEstablishmentAuthority(sessionHarnessBindingsProjection, ["session.harness.bound", "harness.session.recorded", "harness.context.reported"]), public: true },
  { projection: withEstablishmentAuthority(sessionContextProjection, ["agent.instructions.loaded", "agent.context.measured", "agent.context.compacted", "agent.turn.paused", "session.turn.started"]), public: true },
  { projection: withEstablishmentAuthority(taskCheckoutBindingsProjection, ["workbench.checkout.bound", "workbench.checkout.removed"]), public: true },
  { projection: withEstablishmentAuthority(plansProjection, ["plan.mode.changed", "plan.review.requested", "plan.review.decided", "plan.todos.updated"]), public: true },
  { projection: subagentsProjection, public: true },
  { projection: onboardingProjection, public: true },
  { projection: withEstablishmentAuthority(settingsProjection, ["settings.changed"]), public: true },
  { projection: sessionTraceProjection, public: true },
  { projection: withEstablishmentAuthority(workbenchProjection, [
    "authority.decision.recorded",
    "authority.grant.expired",
    "authority.grant.issued",
    "authority.grant.revoked",
    "capability.activated",
    "capability.activation_failed",
    "capability.binding.retired",
    "capability.bundle.registered",
    "capability.bundle.validated",
    "capability.deactivated",
    "capability.integrity_failed",
    "capability.mcp.exited",
    "capability.mcp.spawn.intended",
    "capability.mcp.spawned",
    "capability.repoint_failed",
    "capability.repointed",
    "capability.resumed",
    "capability.suspended",
    "capability.uninstalled",
    "capability.validation_failed",
    "session.activation",
    "workbench.authority.elevated",
    "workbench.automation.advanced",
    "workbench.automation.created",
    "workbench.browser.annotated",
    "workbench.browser.captured",
    "workbench.browser.closed",
    "workbench.browser.control.changed",
    "workbench.browser.navigated",
    "workbench.browser.opened",
    "workbench.browser.screenshot",
    "workbench.bundles.pruned",
    "workbench.capability.bound",
    "workbench.capability.lifecycle.advanced",
    "workbench.capability.registered",
    "workbench.capability_runtime.enabled",
    "workbench.capability_runtime.remediation_verified",
    "workbench.evidence.recorded",
    "workbench.feedback.recorded",
    "workbench.trajectory.corrected",
    "workbench.candidate.kept",
    "workbench.trajectory.exported",
    "workbench.assurance.kept",
    "workbench.assurance.recorded",
    "workbench.kernel.observed.fiber_state",
    "workbench.kernel.observed.provided",
    "workbench.kernel.observed.withdrawn",
    "workbench.preview.registered",
    "workbench.preview.stopped",
    "workbench.protection.blocked",
    "workbench.review.decided",
    "workbench.review.requested",
    "workbench.safemode.boot_attempted",
    "workbench.safemode.cleared",
    "workbench.steer.consumed",
    "workbench.steer.enqueued",
    "workbench.task.activity",
    "workbench.task.contract.updated",
    "workbench.task.created",
    "workbench.task.criterion.approved",
    "workbench.task.moved",
    "workbench.task.status.changed",
    "workbench.terminal.closed",
    "workbench.terminal.command",
    "workbench.terminal.recording",
    "workbench.terminal.opened",
    "workbench.usage.recorded",
    "workbench.worker.returned",
    "workbench.workflow.defined",
    "workbench.workflow.instantiated",
    "workbench.workflow.node.changed",
  ]), public: true },
  { projection: withEstablishmentAuthority(pluginsProjection, ["plugin.installed", "plugin.uninstalled"]), public: true },
];

/**
 * Projections that fold incidental state and establish no authority: run traces, onboarding progress, session
 * presence, capability bundles. Listed rather than inferred so the conformance test names every projection that is
 * deliberately outside the invariant instead of letting one drift out of it.
 */
export const NON_AUTHORITATIVE_PROJECTIONS: ReadonlySet<string> = new Set([
  "cognitive", "experts", "experts-billing", "sessions", "session-trace", "subagents", "onboarding",
]);

/**
 * Two authority-critical projections are not yet wrapped, each for a stated reason. This is the remaining work, written
 * where the conformance test will see it: a projection can be in neither set and no test passes by omission.
 */
/** Empty: every authority-critical projection is wrapped. An entry here would be a projection that establishes
 *  state without the authority check, and the conformance test would name it. */
export const PENDING_AUTHORITY: Readonly<Record<string, string>> = {};


export function buildActionPolicy(): ActionPolicy {
  return {
    authorize: (request) => {
      // Capability-bundles tranche P (§1.1): expert runs start from the completion bridge — the
      // system lineage (pre-P runs) or the responsible agent principal `wb-agent:<expertId>`.
      // The assignment-authority check itself lives in the invocation binding (ExpertsService.
      // invocation re-validates the assignment, attempt and principal per call); this rule pins
      // WHO may start the run at all.
      const expertBridgeCaller = (request.caller.actor.kind === "system" && request.caller.actor.id === SYSTEM_CALLER.actor.id)
        || (request.caller.actor.kind === "agent" && request.caller.actor.id.startsWith("wb-agent:") && request.caller.tenant === LOCAL_OPERATOR.tenant);
      const assignmentRule = authorizeAssignmentAction(request);
      if (assignmentRule) return assignmentRule;
      // SLP: emitting records that something was asserted; establishing lets a projection derive authoritative state
      // from it. The two are decided separately, and only the narrow set above may establish.
      if (request.action === "event.establish") {
        // The mapping table is per (event type, producer): a type that some producer may establish is not a type that
        // every producer may establish. `agent` is the run's agent, which the runtime recorded — not a caller claim.
        const producers = ESTABLISHING_PRODUCERS[request.resource];
        if (producers && request.agent && producers.includes(request.agent)) {
          return { allow: true, reason: `${request.agent} may establish ${request.resource}` };
        }
        return {
          allow: false,
          reason: producers
            ? `recorded as a claim: ${request.agent ?? "an unidentified producer"} may not establish ${request.resource}`
            : "recorded as a claim: this event type may not establish authoritative state",
        };
      }
      if (request.action === "run.start" && request.resource === EXPERT_AGENT && !expertBridgeCaller) return {allow:false,reason:"Expert runs start only from authorized durable Assignments"};
      if (request.action === "thread.state.update" && (request.resource === EXPERTS_THREAD || request.resource.startsWith("experts:partition:") || request.resource === SCHEDULES_THREAD || request.resource.startsWith(INSTITUTIONS_THREAD_PREFIX)) && (request.caller.actor.kind !== "system" || request.caller.actor.id !== SYSTEM_CALLER.actor.id)) return {allow:false,reason:"Experts and schedule state mutations require validated capabilities"};
      // T8: the identity/session ledger and the aggregate containment ledger are system-owned
      // truth. A session (or any non-system caller) writing them directly could forge an operator
      // session, revive a revoked one, or free containment slots by hand — refused here; the
      // identity-admin and settings capabilities are the only validated writers.
      if (request.action === "thread.state.update" && (request.resource === IDENTITY_THREAD || request.resource === CONTAINMENT_THREAD) && (request.caller.actor.kind !== "system" || request.caller.actor.id !== SYSTEM_CALLER.actor.id)) return {allow:false,reason:"Identity and containment ledgers are system-owned; use the validated capabilities"};
      // The identity ledger also carries session token hashes: reads go through the sanitized
      // identity.inspect capability, never a raw thread read.
      if (request.action === "thread.state.read" && request.resource === IDENTITY_THREAD && (request.caller.actor.kind !== "system" || request.caller.actor.id !== SYSTEM_CALLER.actor.id)) return {allow:false,reason:"The identity ledger is system-owned; use identity.inspect"};
      return { allow: true, reason: "local single-operator app: default deny is enforced at the capability layer" };
    },
  };
}

// T8 hardening note: the optional Google Fonts stylesheet must never block the local app's
// bootstrap (a held font response cannot delay DOMContentLoaded — the browser journeys prove
// this), and the CSP forbids inline event handlers — so the document only preconnects, and the
// entry module below appends the stylesheet link dynamically (parser-async by construction).
// A packaged build ships its desktop bundle prebuilt with this placeholder where the boot token goes,
// so no release artifact contains a per-boot secret. The server substitutes the live token at boot.
export const BOOT_TOKEN_PLACEHOLDER = "__COGNATE_BOOT_TOKEN__";
/** Staged where the boot token goes; substituted at boot from `COGNATE_SHELL`. The desktop
 *  close contracts read it: "chromium-app" installs the beforeunload guard, the Tauri shell
 *  runs its own fail-closed close guard instead. */
export const SHELL_KIND_PLACEHOLDER = "__COGNATE_SHELL_KIND__";
/** #141 S6/R4: where this boot's public base path goes in a packaged bundle. The packaged
 *  build bakes this placeholder (never a per-deployment value); the server substitutes the
 *  configured COGNATE_PUBLIC_BASE_PATH at boot, exactly like the boot token. */
export const PUBLIC_BASE_PATH_PLACEHOLDER = "__COGNATE_PUBLIC_BASE_PATH__";
/** The desktop surface this boot serves: "chromium-app" for the `--app` fallback, "" for a
 *  plain browser/CLI boot, "tauri@<version>" inside the Tauri shell (B5 reports it in /health). */
export function shellKindForEnv(env: NodeJS.ProcessEnv = process.env): string {
  const shell = env.COGNATE_SHELL ?? "";
  return shell.startsWith("chromium-app") ? "chromium-app" : shell.startsWith("tauri") ? shell : "";
}
export const BROWSER_ENTRY_TEMPLATE = (caller: { readonly tenant: string; readonly actorId: string }, authToken: string, shellKind: string = "", basePath: string = "") => `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { createClient } from "@godspeedai/cognate-client";
import { CognateProvider } from "@godspeedai/cognate-react";
import { connectTransport } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { App } from "../src/ui/App.tsx";
import { setBootToken } from "../src/ui/bootToken.ts";
import { setPublicBasePath } from "../src/ui/publicBasePath.ts";
import { coalesceProjectionReads } from "../src/ui/coalesceReads.ts";

const caller = { tenant: ${JSON.stringify(caller.tenant)}, actor: { id: ${JSON.stringify(caller.actorId)}, kind: "user" } };
// T8: the browser presents the server-issued session token for this boot; the server resolves it
// against the durable session ledger on every request and never trusts this string as an identity.
const authToken = ${JSON.stringify(authToken)};
const transport = connectTransport(window.location.origin + ${JSON.stringify(basePath)});
const service = coalesceProjectionReads(createRemoteRuntimeService(transport, () => authToken));
const client = createClient({ service, caller });
// #153: consume the Engine's terminal stream error (a named invalid_cursor ends the loop in
// 0.24 instead of reconnecting forever). Surface it; never recreate the client to retry a
// cursor the server has terminally rejected.
client.terminalError.subscribe((error) => {
  if (error) console.error("[cognate-workbench] event stream ended terminally:", error.code, error.message);
});
// Surfaces that cannot set headers on their transport (websockets) present the same bearer as
// their first message; the server resolves it against the durable session ledger like any request.
setBootToken(authToken);
// #141 S6/R4: when WB sits behind Horizon's /workbench proxy the browser's own URLs carry the
// prefix (panel websockets read it from here); unset it is "" and every emitted URL is the
// historical root shape.
setPublicBasePath(${JSON.stringify(basePath)});

// Desktop close contract (desktop-native-completion B4): in the Chromium --app fallback the
// browser owns the close chrome, so the page asks before leaving while work is in flight
// (window.__wbInFlight, maintained by App.tsx next to the title cue). The Tauri shell runs
// its own fail-closed close guard server-side and never consults this handler.
const shellKind = ${JSON.stringify(shellKind)};
if (shellKind === "chromium-app") {
  const wbWindow = window as unknown as { __wbInFlight?: boolean };
  // Standing work runs in the server behind this window and no session shows it, so the server is asked.
  // As the desktop shell does, what cannot be told is asked about. Where the server outlives the window, nothing stops.
  let standingAtWork = true;
  const look = () => fetch(${JSON.stringify(basePath)} + "/health").then((r) => r.json()).then((h) => { standingAtWork = h.closingStops !== false && h.standingAtWork !== 0; }).catch(() => { standingAtWork = true; });
  void look(); setInterval(look, 3000);
  window.addEventListener("beforeunload", (event) => {
    if (wbWindow.__wbInFlight || standingAtWork) {
      event.preventDefault();
      event.returnValue = " ";
    }
  });
}

const root = document.getElementById("root");

if (root) {
  createRoot(root).render(createElement(CognateProvider, { client }, createElement(App)));
}
`;

/** The entry document. #141 S6/R4: asset refs carry the configured public base path when WB
 *  is mounted behind Horizon's proxy; unset they are the historical root refs byte-identically. */
export function indexHtml(publicBasePath: string = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Cognate Workbench</title>
<link rel="stylesheet" href="${publicBasePath}/astryx.css" />
<link rel="stylesheet" href="${publicBasePath}/theme.css" />
<link rel="stylesheet" href="${publicBasePath}/app.css" />
</head>
<body>
<div id="root"></div>
<script type="module" src="${publicBasePath}/app.js"></script>
</body>
</html>
`;
}

export async function startServer(options: ServerOptions): Promise<AppServer> {
  const operatorCaller = options.operatorId ? { tenant: LOCAL_OPERATOR.tenant, actor: { id: options.operatorId, kind: "user" as const } } : LOCAL_OPERATOR;
  const home = options.home;
  // The mode is still parsed (invalid COGNATE_RUN_OWNERSHIP fails boot); every mode now waits for
  // operator reconciliation of an interrupted effect, so the value no longer changes runtime options.
  void (options.runOwnership ?? parseRunOwnershipMode(process.env.COGNATE_RUN_OWNERSHIP));
  const executionPosture = options.executionPosture ?? parseExecutionPosture(process.env[EXECUTION_POSTURE_ENV]);
  const runCapacity = parseExpertAdmissionCapacity(options.runCapacity === undefined ? process.env.COGNATE_RUN_CAPACITY : String(options.runCapacity), executionPosture === "contained");
  // #141 S6/R4: resolved once at boot (trusted host configuration only). Invalid values
  // refuse boot via parsePublicBasePath; unset keeps every emitted URL at its root shape.
  const publicBasePath = options.publicBasePath === null ? "" : parsePublicBasePath(options.publicBasePath ?? process.env[PUBLIC_BASE_PATH_ENV]);
  const externalAuthority = options.externalAuthority === null ? undefined : options.externalAuthority ?? externalAuthorityFromEnv(process.env);
  // Any process of this OS user can speak on_behalf_of the operator to SEA-Forge. Only the contained
  // posture keeps agent processes away from the SEA-Forge socket (readiness S02), so governance
  // without it would let an agent approve its own escalation.
  if (externalAuthority && executionPosture !== "contained") {
    throw new Error("SEA-Forge governance requires COGNATE_EXECUTION_POSTURE=contained: under uncontained-local an agent could reach the SEA-Forge socket and approve its own escalation");
  }
  // One authority decides both the parent's admission and the contained launch: an injected profile authority beside configured SEA-Forge
  // governance would let a launch be decided by a different client or world than the admission it follows (review finding 6).
  if (externalAuthority && options.rlmProfileAuthority) {
    throw new Error("rlmProfileAuthority is refused while SEA-Forge governance is configured: one authority must decide both the admission and the launch");
  }
  // ONE canonical authority client decides both the parent's admission (`governance.authority`) and the contained launch. An
  // ExternalAuthority that names a different client for the two is refused (delta-3 #6); with none named the runtime is handed the
  // very client the launch uses, never a second one it would build on its own.
  if (externalAuthority?.governance.authority && externalAuthority.governance.authority !== externalAuthority.client) {
    throw new Error("the SEA-Forge governance.authority differs from the authority client used for contained launches: one client must decide both the admission and the launch");
  }
  // P03: settlement needs SEA-Forge to settle and host containment to run the proof; no partial setup.
  const realitytrace = options.realitytrace === null ? undefined : options.realitytrace ?? realityTraceFromEnv(process.env);
  const receiptRelay = receiptRelayFromEnv(process.env, join(home, "sea-receipt-ledger-trust.pin.json"));
  if (receiptRelay && (!externalAuthority || !realitytrace)) throw new Error("dedicated receipt mode requires governed settlement");
  if (receiptRelay && receiptRelay.socket !== externalAuthority?.socketPath) throw new Error("dedicated receipt socket must match the configured SEA authority socket");
  if (realitytrace && !externalAuthority) throw new Error("governed settlement (COGNATE_REALITYTRACE_*) requires COGNATE_GOVERNANCE=sea-forge");
  const sweSeed: SweSeedSettings = options.sweSeed === null ? { mode: "any" } : options.sweSeed ?? sweSeedFromEnv(process.env);
  if (sweSeed.mode === "swe_seed" && !realitytrace) throw new Error("COGNATE_PROOF_SOURCE=swe_seed requires governed settlement (COGNATE_REALITYTRACE_*)");
  const environmentPath = options.containmentConfig ? undefined : process.env[CONTAINMENT_ENV];
  // Frozen by value: absent may become present once, when the operator attests; a present policy never changes.
  const containment = await loadContainmentHost({ home, ...(environmentPath ? { environmentPath } : {}), ...(options.containmentConfig ? { injected: options.containmentConfig } : {}) });
  const containmentProblem = await containment.problem();
  const assuranceTools = options.assuranceTools ?? toolbox({ dir: process.env.COGNATE_ASSURANCE_TOOLS ?? join(home, "assurance", "tools") });
  if (containmentProblem) console.warn(`[cognate-workbench] containment: ${containmentProblem}`);
  await mkdir(home, { recursive: true });
  const store = await storeConfigForHome(home, "harness");
  let legacyPg0Notice: string | undefined;
  if (typeof store === "object" && "sqlite" in store) {
    const legacyPg0 = detectLegacyPg0(home);
    if (legacyPg0.detected && legacyPg0.notice) {
      legacyPg0Notice = legacyPg0.notice;
      console.warn(legacyPg0.notice);
    }
  }
  const opened = await openSecretStore(home);
  const secrets = opened.store;
  const secretsBackend = {
    backend: opened.backend,
    label: secretBackendLabel(opened.backend),
    ...(opened.reason ? { reason: opened.reason } : {}),
    location: opened.backend === "file" ? join(home, "secrets.json") : `${SECRET_SERVICE} (scope ${secretScope(home)})`,
  };

  const domain = await loadDomain();
  const cognitiveRefs = bindCognitiveCapabilities(domain);
  const bindings = bindTranche5(domain);
  const toolBindings = bindTranche7(domain);
  const planBindings = bindTranche9(domain);
  const subagentBindings = bindTranche10(domain);
  const usage2 = bindUsage2(domain);
  const usage3 = bindUsage3(domain);
  const worldBindings = bindExecutionWorlds(domain);
  const workbenchRefs = bindWorkbench(domain);
  const t11 = bindTranche11(domain);
  const pinRefs = bindSessionPin(domain);
  const caseAssignmentRefs = bindCaseAssignment(domain);
  // Capability-bundles tranche T1 (§2.1): the commit-synchronous authority index, the
  // lifecycleRecorder, and the grant-administration component. The index rebuilds from the
  // workbench fold after boot and then tracks commits synchronously; the enablement predicate
  // reads the remediation marker fold (§1.7) and the store kind (§1.5 invariant).
  const capabilityRuntimeRefs = bindCapabilityRuntime(domain);
  const gapRefs = bindConformanceGaps(domain);
  const providerRefs = bindProviderCapabilities(domain);
  const expertRefs = bindExpertCapabilities(domain);
  const rlmRefs = bindRlmCapabilities(domain);
  // J-RLM-CHILD-RUN: empty unless the host explicitly registers providers (ServerOptions only).
  const rlmRegistry = createRlmRegistry();
  for (const registration of options.rlmProviders ?? []) rlmRegistry.register(registration);
  // #116: a contained spawn is authorized by SEA-Forge for exactly its execution profile before any sandbox starts. The route is
  // the existing external authority client, or an injected `ProfileAuthority` (tests); either way `profileAuthorize` applies the
  // same decision check. A caller-supplied bare hook is not accepted (it could skip SEA-Forge), and with no authority at all the
  // port is refused at startup rather than spawning without a decision.
  const profileAuthorizations: ProfileAuthorization[] = [];
  // #111: with SEA-Forge governance configured the affordance field asks it for a read-only preview (advisory; invocation
  // still goes through `decide`). An unreachable or old server answers indeterminate, so governed moves stay blocked (fail
  // closed). With no SEA-Forge configured there is no authority to ask and the local-label field is unchanged.
  // One answer to "may this go to that provider", asked at every door a model request leaves by.
  const release = contextRelease(externalAuthority ? { authority: externalAuthority.client, worldRef: externalAuthority.governance.worldRef } : undefined);
  const casePreviewOptions = externalAuthority?.governance.worldRef
    ? { port: externalAuthority.client, worldRef: externalAuthority.governance.worldRef, actor: SYSTEM_CALLER.actor, tenant: SYSTEM_CALLER.tenant }
    : undefined;
  const profileAuthority = options.rlmProfileAuthority ?? (externalAuthority ? { authority: externalAuthority.client, worldRef: externalAuthority.governance.worldRef } : undefined);
  const rlmContainedConfig: ContainedStdioPortConfig | undefined = options.rlmContainedPort
    ? profileAuthority
      ? { ...(({ authorize: _ignored, prepareEgress: _ignoredEgress, ...rest }) => rest)(options.rlmContainedPort as ContainedStdioPortConfig),
          authorize: profileAuthorize({ authority: profileAuthority.authority, worldRef: profileAuthority.worldRef, actor: SYSTEM_CALLER.actor, tenant: SYSTEM_CALLER.tenant, record: (a) => { profileAuthorizations.push(a); if (profileAuthorizations.length > 256) profileAuthorizations.shift(); } }),
          prepareEgress: (policy, admission, run) => prepareHostEgress({ policy, admission, runId: run.runId, active: () => run.active, signal: run.signal, service: getService(), caller: SYSTEM_CALLER, release: contextRelease(profileAuthority), credential: route => readProviderKey(secrets, route) }),
        }
      : (() => { throw new Error("rlmContainedPort needs SEA-Forge governance (COGNATE_GOVERNANCE=sea-forge) or an rlmProfileAuthority: a contained spawn is never launched without an authority decision"); })()
    : undefined;
  const rlmSpawnPort = rlmContainedConfig ? containedStdioSpawnPort(rlmContainedConfig) : undefined;
  // SEA-Forge#145: the gauntlet runner for `case.escalate`. An injected runner (fixture seam) wins;
  // otherwise the contained port backs it only when the host pinned a gauntlet binary; with neither,
  // escalate refuses spawn-port-unavailable before reserving (never a bare exec).
  const gauntletRunner: GauntletRunner | undefined = options.gauntletRunner
    ?? (rlmSpawnPort && options.gauntletBinaryPath ? containedGauntletRunner({ port: rlmSpawnPort, binaryPath: options.gauntletBinaryPath }) : undefined);
  // With a spawn port registered, only children admitted by the governed rlm.invoke may reach it (see rlmAdmissionGuard).
  const rlmGuard = rlmSpawnPort ? rlmAdmissionGuard() : undefined;
  const ambiguousRefs = bindAmbiguousCapabilities(domain);
  const governanceRefs = bindGovernanceCapabilities(domain);
  const settlementRefs = bindSettlementCapabilities(domain);
  const scheduleRefs = bindScheduleCapabilities(domain);
  const institutionRefs = bindInstitutionCapabilities(domain);
  const runtimeExecutionRef = bindRuntimeExecution(domain);
  // T8: identity-administration capabilities (session issue/revoke/inspect) and the aggregate
  // containment quota setting. The containment semanticRef sits at SETTING_FIELDS index 11
  // (`settings.changeContainment`), appended to the usage-2 refs in that component's order.
  const t8 = bindT8Identity(domain);
  // RED journeys (J-SESSION-draft / J-WS-directory-discovery / J-TASK-scope / J-TASK-move):
  // explicit bindings for the new capabilities; see RED_JOURNEY_ANCHORS in domain/index.ts.
  const redRefs = bindRedJourneys(domain);
  // J-CHECKOUT (PandaCode worktree affordance): task-scoped Git checkouts (J-CHECKOUT-BIND /
  // J-CHECKOUT-EXECUTION / J-CHECKOUT-LIFECYCLE); see CHECKOUT_CAPABILITY_ANCHORS in domain/index.ts.
  const checkoutRefs = bindCheckoutCapabilities(domain);
  const harnessRefs = bindHarnessCapabilities(domain);
  // J-TERMINAL / J-BROWSER / J-PREVIEW: the desktop collaboration surfaces (terminal PTYs,
  // the shared browser, dev-server previews); see SURFACES_CAPABILITY_ANCHORS in domain/index.ts.
  const surfaceRefs = bindSurfaceCapabilities(domain);
  // Shared by the agents, the outside agents and the terminal: one set of rules, asked in one place.
  const assurance = assuranceComponent({
    getService: () => getService(), systemCaller: SYSTEM_CALLER, tools: assuranceTools, scratch: assuranceScratch(home), semanticRefs: bindAssuranceCapabilities(domain),
    // Only a boundary known to be in force counts. Another computer's is not known here, and is not guessed.
    sandboxed: async (sessionId) => !!governedHarness && (await getService().readProjection(SYSTEM_CALLER, { name: "session-harness-bindings" })).rows.some((r) => (r.key === sessionId || r.key.endsWith(`/${sessionId}`)) && (r.value as { readonly posture?: string } | null)?.posture === GOVERNED_POSTURE),
    contained: async (worldId) => { const kind = executionWorlds.get(worldId)?.kind; return kind === "local" ? false : kind === "linux-bubblewrap" ? await containment.ready() : undefined; },
  });
  const harnessDetector = new HarnessDetector({ modelLists: join(home, "cli-models.json"), ...options.harnessHost, execute: !externalAuthority });
  // Governed agent CLIs: sandboxed, on a private copy. Needs the operator's bubblewrap pin, as it was when the server started.
  const governedPin = externalAuthority ? containment.current() : undefined;
  const governedHarness = externalAuthority && governedPin
    ? governedHarnessFor({ authority: externalAuthority, containment: governedPin, home, protected: [home, join(dirname(home), "secrets"), ...containment.configPaths], getService: () => getService(), systemCaller: SYSTEM_CALLER, secrets, release, ...(options.governedHarness ? { limits: options.governedHarness } : {}) })
    : undefined;
  const harnessHost = new HarnessSessionHost(harnessDetector, governedHarness);

  const serviceRef: { current: RuntimeService | undefined } = { current: undefined };
  const getService = () => {
    if (!serviceRef.current) throw new Error("runtime not ready");
    return serviceRef.current;
  };
  let runtimeRef: Runtime | undefined;
  const getRuntime = () => {
    if (!runtimeRef) throw new Error("runtime not ready");
    return runtimeRef;
  };
  let experts: ExpertsService;
  let finishExpertsBoot!: (value: ExpertsService) => void;
  const caseStepMutex = createRuntimeMutex();
  const caseStepGate = <T>(work: () => Promise<T>): Promise<T> => caseStepMutex.run(work);
  const expertsBoot = new Promise<ExpertsService>(resolve => { finishExpertsBoot = resolve; });
  // Runtime-service readiness is independent of Expert boot: configuration and coding runs derive
  // their resource keys from projections and must never wait on the Experts registry seed.
  let finishServiceBoot!: (value: RuntimeService) => void;
  const serviceBoot = new Promise<RuntimeService>(resolve => { finishServiceBoot = resolve; });
  const awaitService = (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (serviceRef.current) return Promise.resolve(serviceRef.current);
    return new Promise<RuntimeService>((resolve, reject) => {
      const aborted = () => {
        signal?.removeEventListener("abort", aborted);
        reject(signal?.reason ?? new Error("Admission cancelled during runtime boot"));
      };
      signal?.addEventListener("abort", aborted, { once: true });
      void serviceBoot.then(value => {
        signal?.removeEventListener("abort", aborted);
        resolve(value);
      });
    });
  };
  const admissionKeys = createExpertAdmissionResourceKeys({
    getService: awaitService,
    ready: signal => {
      signal?.throwIfAborted();
      if (experts) return Promise.resolve(experts);
      return new Promise<ExpertsService>((resolve, reject) => {
        const aborted = () => {
          signal?.removeEventListener("abort", aborted);
          reject(signal?.reason ?? new Error("Expert admission cancelled during boot"));
        };
        signal?.addEventListener("abort", aborted, { once: true });
        void expertsBoot.then(value => {
          signal?.removeEventListener("abort", aborted);
          resolve(value);
        });
      });
    },
  });
  let schedules: SchedulesService;
  let institutions: InstitutionsService | undefined;
  // Work between machines needs both: SEA-Forge to allow it, and RealityTrace to check how it ended. Without them there is none.
  if (options.workAuthority) {
    const govEnv = process.env.COGNATE_GOVERNANCE?.trim().toLowerCase();
    const isTestRunner = !packaged && process.env.NODE_ENV !== "production" && (process.env.NODE_ENV === "test" || process.argv.some((a) => /(?:^|[\\/])test[\\/].*\.test\.[tj]sx?$/.test(a)));
    if (govEnv === "off" || govEnv === "sea-forge" || !isTestRunner) {
      throw new Error("workAuthority override is test-only and cannot bypass configured SEA-Forge governance");
    }
  }
  const workAuthority = options.workAuthority ?? (externalAuthority?.governance.worldRef && realitytrace ? seaForgeWork({ authority: externalAuthority, realitytrace, containment: () => containment.current(), world: containedLocalWorld(), home }) : undefined);
  const theInstitutions = (): InstitutionsService => { if (!institutions) { institutions = new InstitutionsService(experts); institutions.standing = new StandingWork(institutions, Date.now, headIn(containedLocalWorld())); institutions.cells = new Cells(institutions, secrets, operatorCaller.tenant, workAuthority); } return institutions; };
  let scheduleEvaluator: ScheduleEvaluator;
  // #222: current settlement-writer mode/epoch per workspace, seeded from the workspaces
  // projection at boot and tracked on every committed boundary event (plus the cutover
  // capability's synchronous callback), so the admission bridge's epoch/mode sources answer
  // from memory instead of scanning the log per decision.
  const workspaceWriterEpochs = new Map<string, number>();
  const workspaceFence = createWorkspaceFence();
  const workspaceWriterModes = new Map<string, string>();
  let settlementOrchestrator: ReturnType<typeof createSettlementOrchestrator> | undefined;
  // Execution worlds: where a workspace's files live and its commands run. Local today; other
  // providers (ssh, wsl, sandbox forks) register here without touching the tools or the agent.
  // T8: the registry is wrapped so every CONTAINED provider's executions pass the aggregate
  // containment ledger first — one operator-configured ceiling across processes, fail closed.
  // The execution posture wraps the registry first, so every `local`-kind provider — the base
  // world and any directory-copy fork registered later — is effect-refused under "contained".
  // The person's own git acts (workspace.git.*) take the registry before the posture, as the
  // operator terminal runs outside it; everything an agent reaches goes through `executionWorlds`.
  const operatorWorlds = createExecutionWorldRegistry([containedLocalWorld()]);
  const executionWorlds = gatedRegistry(aggregateContainedRegistry(postureRegistry(operatorWorlds, executionPosture), { getService, systemCaller: SYSTEM_CALLER }));
  const workspaceSearch = workspaceSearchComponent({ registry: executionWorlds, getService, systemCaller: SYSTEM_CALLER, protectedHome: home, semanticRef: redRefs["workspace.files.search"] });
  // #215: host capture for contained providers' showings, threaded into both bubblewrap
  // provider constructions below as a host option (never config JSON).
  const showingSink = createShowingSink();
  // T11: the plugin catalog registry. Constructed here (not inside the component) so the same
  // instance can be handed to any future surface that needs to resolve a catalog entry, and so an
  // additional `PluginSource` can be registered at boot without touching the capability.
  const pluginRegistry = new PluginRegistry();
  // J-TERMINAL-session: live PTY sessions are ephemeral, in-memory state. The durable truth is
  // the workbench.terminal.* events the terminal capabilities record; this registry dies with
  // the process and stale projection rows render as what they are (sessions of an earlier run).
  const terminalService = new TerminalService({
    ports: { local: localTerminalPort(), wsl: wslTerminalPort(), ssh: sshTerminalPort() },
  });
  // J-BROWSER-session: managed shared browser sessions behind the agent-browser provider.
  const live = new LiveConnections();
  /** Access was taken back. What it had opened ends. When nobody is left behind it, so does the work it had started. */
  const withdrawn = async (_session: unknown, nobody: Caller | undefined) => {
    const connections = await live.recheck();
    if (!nobody) return { connections, runs: 0, work: 0, schedules: 0, terminals: 0 };
    const service = getService(), open = (await service.listRuns({ actor: SYSTEM_CALLER.actor, tenant: nobody.tenant }, {})).filter((r) => r.startedBy === nobody.actor.id && !["completed", "failed", "cancelled"].includes(r.status));
    const stopped = await Promise.allSettled(open.map((r) => service.cancelRun({ actor: SYSTEM_CALLER.actor, tenant: nobody.tenant }, { runId: r.runId, reason: WITHDRAWN, idempotencyKey: `withdrawn:${r.runId}` })));
    // Only the operator gives work to experts and sets schedules, so only their going ends it. Schedules first: a pass that is
    // under way then finishes, and what it still started is stopped with the rest.
    const theirs = nobody.tenant === operatorCaller.tenant && nobody.actor.id === operatorCaller.actor.id;
    const paused = theirs ? await schedules.pauseAll(nobody) : 0, given = theirs ? await experts.stopAll(nobody) : 0;
    const terminals = await terminalService.endAll({ tenant: nobody.tenant, actorId: nobody.actor.id });
    // Looked at again, and not taken from the answers above. As long as something is left, nothing new starts, and it is tried again
    // before access is given and at the next start.
    const left = (await service.listRuns({ actor: SYSTEM_CALLER.actor, tenant: nobody.tenant }, {})).some((r) => r.startedBy === nobody.actor.id && !["completed", "failed", "cancelled"].includes(r.status)) || (theirs && await experts.unfinished(nobody.tenant));
    if (!left) await withdrawalDone(service, SYSTEM_CALLER, nobody);
    return { connections, runs: stopped.filter((x) => x.status === "fulfilled").length, work: given, schedules: paused, terminals };
  };
  const browserService = new BrowserService({ provider: agentBrowserProvider() });
  // J-PREVIEW-register: governed dev-server previews, reachable across worlds (SSH by forward).
  const previewService = new PreviewService({
    // Every stop path folds the same durable event (owner-ended cleanup included).
    recordStopped: async (view, reason) => {
      await recordFact(getService(), SYSTEM_CALLER, { kind: "workbench.recorded", events: [{ type: "workbench.preview.stopped", payload: { previewId: view.previewId, reason } }] }, { correlationId: `preview/${view.previewId}` })
        // Previews are listed from here, not from a view.
        .catch(shownLater);
    },
  });
  const previewWorldKindFor = (worldId: string): "local" | "ssh" | "wsl" | undefined => {
    if (worldId === "local") return "local";
    return executionWorlds.get(worldId)?.kind as "local" | "ssh" | "wsl" | undefined;
  };
  const terminalConnectionFor = async (worldId: string): Promise<{ readonly connection: Json } | undefined> => {
    // The world record folds asynchronously after connect; a capability-time read right behind a
    // fresh connect races the fold. Bound the wait instead of failing the first caller.
    const deadline = Date.now() + 5_000;
    for (;;) {
      const rows = (await getService().readProjection(SYSTEM_CALLER, { name: "execution-worlds" })).rows;
      const row = rows.find(entry => entry.key === `record/${worldId}`)?.value as { readonly connection: Json } | undefined;
      if (row) return { connection: row.connection };
      if (Date.now() > deadline) return undefined;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };

  let pollApprovals: (() => Promise<number>) | undefined;
  let capabilityRuntimeIndex!: AuthorityIndex;
  let capabilityRuntimeRecorder!: LifecycleRecorder;
  let safeModeController: SafeModeController | undefined;
  const capabilityStoreKind = classifyCapabilityStore(process.env);
  // R4: ONE mutex for activation, deactivation, uninstall and grant issue/revoke (valid under §1.5).
  const capabilityMutex = createRuntimeMutex();
  // CR-4: versions with a live handler entry (mounted or draining) are never pruned; the runtime fills it.
  const capabilityVersionRegistry: { liveVersions: (capabilityId: string) => ReadonlySet<string> } = { liveVersions: () => new Set() };
  // R3-3: the §1.5 deployment invariant is re-evaluated at EVERY enablement check, not only when
  // the marker was written: an external PostgreSQL without the operator's single-writer
  // declaration disables the runtime now, whatever the marker says.
  const capabilityDeploymentOk = (): boolean => classifyCapabilityStore(process.env) !== "external-postgres";
  let deploymentRefusalRecorded = false;
  const isRemediationVerified = async (): Promise<boolean> => {
    const rows = (await governedService.readProjection(SYSTEM_CALLER, { name: "workbench" })).rows;
    return rows.some((r) => r.key === "runtime/remediation");
  };
  // §1.7: the durable enablement marker, read fold-first. Absent or unreadable = disabled.
  const isCapabilityRuntimeEnabled = async (): Promise<boolean> => {
    try {
      const rows = (await governedService.readProjection(SYSTEM_CALLER, { name: "workbench" })).rows;
      return rows.some((r) => r.key === "runtime/enablement");
    } catch {
      return false;
    }
  };
  let providers: ProviderRegistry | undefined;
  const defaultAccess = async () => {
    const rows = (await governedService.readProjection(SYSTEM_CALLER, { name: "settings" })).rows;
    return resolveGeneralSettings(rows.find((r) => r.key === "current")?.value).permission;
  };
  // The Git component is built after the runtime; it is only asked when a turn runs.
  let gitActs: ReturnType<typeof workspaceGitComponent> | undefined;
  const keepFiles: KeepFiles = async (input, runId) => { await gitActs?.keepFiles(input, runId); };
  const capabilityAwareCoding = createAgentCodingAgent({
    keepFiles,
    accessChoices: (tenant, sessionId) => readAccessChoices(getService(), SYSTEM_CALLER, tenant, sessionId),
    host: createCodingHost({
      registry: executionWorlds,
      home,
      // The provider registry is built after the runtime; it is only read when a turn runs.
      model: modelInfo({ current: () => providers?.current, apiKey: (route) => readProviderKey(secrets, route) }),
      maxToolSteps: async () => {
        const rows = (await governedService.readProjection(SYSTEM_CALLER, { name: "settings" })).rows;
        return resolveGeneralSettings(rows.find((r) => r.key === "current")?.value).maxToolSteps;
      },
      defaultAccess,
    }),
    isCapabilityRuntimeEnabled: async () => {
      if (!(await isCapabilityRuntimeEnabled())) return false;
      if (capabilityDeploymentOk()) return true;
      if (!deploymentRefusalRecorded) {
        deploymentRefusalRecorded = true;
        await capabilityRuntimeRecorder?.commitBatch("decisions:runtime", [{ type: "authority.decision.recorded", payload: { decisionId: `deployment-invariant:${Date.now()}`, point: "enablement", actorId: "system", actorKind: "system", capability: "runtime", outcome: "refused", reasonCode: "deployment-invariant", reason: "capability runtime disabled: external PostgreSQL without an operator-declared single-writer deployment (§1.5)" } }]).catch(() => {});
      }
      return false;
    },
  });
  // T3: the MCP supervisor (spawn boundary, server lifecycle, the dispatcher's MCP host). All of its
  // dependencies are lazy: it is constructed before the runtime exists.
  const postureRecords = new Map((options.executionPostureRecords ?? []).map((r) => [r.worldId, r] as const));
  const mcpSupervisor: McpSupervisor = createMcpSupervisor({
    tenant: operatorCaller.tenant,
    getRecorder: () => capabilityRuntimeRecorder,
    getIndex: () => capabilityRuntimeIndex,
    isEnabled: async () => isCapabilityRuntimeEnabled(),
    deploymentOk: () => capabilityDeploymentOk(),
    mutex: capabilityMutex,
    readRows: async () => (await governedService.readProjection(SYSTEM_CALLER, { name: "workbench" })).rows.map((r) => ({ key: r.key, value: r.value })),
    recordDecision: async (event) => {
      await capabilityRuntimeRecorder.commitBatch(`decisions:${String(event.payload.capability ?? "runtime")}`, [event]);
    },
    registry: () => executionWorlds,
    resolveSecret: async (key) => isProviderKeyName(key) ? undefined : secrets.get(key),
    slots: {
      acquire: (worldId) => acquireLongLeaseSlot(governedService, SYSTEM_CALLER, { worldId }),
      release: (slotId, wallMs) => releaseLongLeaseSlot(governedService, SYSTEM_CALLER, slotId, "completed", wallMs),
      releaseAll: (keep) => releaseAllLongLeaseSlots(governedService, SYSTEM_CALLER, keep),
    },
    bootGate: true,
    getPosture: (worldId) => postureRecords.get(worldId),
    localHostSpawnAllowed: () => executionPosture === "uncontained-local",
    probes: async (provider) => ({ prlimitVerified: await provider.process.exec({ argv: ["sh", "-c", "command -v prlimit >/dev/null 2>&1"], cwd: "/", timeoutMs: 10_000 }).then((r) => r.exitCode === 0).catch(() => false) }),
    ...(options.mcpSupervisorTimings ?? {}),
    semanticRefs: capabilityRuntimeRefs,
  });
  // WP-23 (#120): SEA assignment admission, env-opt-in (see resolveSeaAssignmentAdmission). One
  // provider instance serves both the runtime port below and the Connect handler at registration.
  // The projection readers ride the lazy service accessor so the turn adaptation and the
  // criterion resolver read the same admitted state under the start's authenticated caller.
  const projectionReaders: CriterionBindingReaders = {
    readProjection: async (caller, name) => {
      const service = runtimeRef?.service ?? serviceRef.current;
      if (!service) throw new Error("runtime not ready");
      return (await service.readProjection(caller, { name })).rows;
    },
  };
  const seaAssignmentAdmission = resolveSeaAssignmentAdmission(options, process.env, projectionReaders);
  // #226 delegate-first admission needs the RAW provider: verification precedes any admitted
  // state, so the turn-adapted wrapper above (whose lookup requires that state) would refuse
  // its own genesis. Stateless per read, so resolving it separately is safe; an explicit
  // instance resolves to itself here and to its wrapped form above.
  const seaAssignmentAdmissionRaw = resolveSeaAssignmentAdmission(options, process.env);
  // SEA-Forge#145 thread 20: held by reference so the boot sweep can run after the service is
  // published (component activation happens before `serviceRef.current` exists).
  const caseEscalateComponentRef = caseEscalateComponent({ getService, systemCaller: SYSTEM_CALLER, operatorCaller: operatorCaller, getAssignments: () => getRuntime().assignments, getExperts: () => experts, runner: gauntletRunner, ...(options.gauntletPollMs !== undefined ? { pollMs: options.gauntletPollMs } : {}), ...(options.gauntletTrackTimeoutMs !== undefined ? { trackTimeoutMs: options.gauntletTrackTimeoutMs } : {}) });
  // Runs of an earlier process resume while this one is still booting. Their steps read through the service, so they
  // wait for it: a step refused because Workbench was not up yet would fail the run for good.
  const onceServing = <A extends { run(input: never, ctx: never): Promise<unknown> }>(agent: A): A => ({
    ...agent,
    async run(input: never, ctx: never) {
      await awaitService((ctx as { signal?: AbortSignal }).signal);
      return agent.run(input, ctx);
    },
  });
  const runtime: Runtime = await createRuntime({
    store,
    // SLP: producer authority over events. Every agent-origin append is decided by the policy above before it is
    // committed, and the runtime records each event's standing from that decision. A governed host must not run
    // unenforced — the admission check below refuses if the runtime did not take the option.
    eventAuthority: "enforce",
    // #214: at run start the runtime asks this resolver for the approved criterion binding, from
    // established projection rows only (session-task binding + the task's approved criterion) —
    // never from the request. The read rides the runtime's own service under the start's
    // authenticated caller; it starts nothing, so it cannot deadlock the start it serves. The
    // lazy accessor covers the boot window before `serviceRef` is published.
    criterionBindingResolver: createCriterionBindingResolver(projectionReaders),
    // WP-23 (#120): assigned starts (`assignmentLinkId`) are re-verified against SEA through this
    // port before any binding freezes, and the runtime synthesizes `verified_assignment` from
    // that read. Absent (unconfigured host): assigned starts are refused fail-closed; ordinary
    // starts never consult it.
    ...(seaAssignmentAdmission ? { seaAssignmentAdmission } : {}),
    // P02: with an external authority, every capability invoke and consequential action is decided by
    // SEA-Forge; escalations wait for the operator's resolution there.
    ...(externalAuthority ? { governance: { ...externalAuthority.governance, authority: oneQuestionPerEffect(externalAuthority.client) } } : {}),
    // Preserve the serial compatibility path. Opt-in capacity uses only native SDK admission;
    // frozen intrinsic-return work may overlap, while every workspace-capable run shares a key.
    // An interrupted external effect is never silently repeated: a recovering owner records
    // `run.invocation.ambiguous` and waits for operator reconciliation (`run.invocation.reconcile`).
    // This holds in every run-ownership mode and capacity (ambiguousSteps: "wait").
    execution: {
      // Only these two write things down outside the limit on runs. The runtime lets them do nothing else there.
      recorders: [AGENT_CONFIG, AGENT_COGNITIVE],
      maxConcurrentRuns: runCapacity, resourceKeys: admissionKeys,
      runOwnership: { ambiguousSteps: "wait" as const },
    },
    // Usage pass U6 (RealityTrace, Option A): trace-worthy events get an observation intent
    // committed atomically with the event (the runtime's generic hook — no runtime dependency on
    // RealityTrace; the adapter only drains the outbox).
    outboxFor: observationOutboxFor,
    policy: buildPolicy(operatorCaller),
    actions: buildActionPolicy(),
    agents: [agentConfigAgent, onceServing(capabilityAwareCoding), onceServing(createAgentHarness({
      accessChoices: (tenant, sessionId) => readAccessChoices(getService(), SYSTEM_CALLER, tenant, sessionId),
      defaultAccess,
      keepFiles,
    })), onceServing(agentCognitiveAgent), onceServing(createAgentExpert(capabilityAwareCoding)), (() => {
      const agent = createRlmAgent({ registry: rlmRegistry, getService, getStore: () => getRuntime().store, ...(rlmSpawnPort ? { spawnPort: rlmSpawnPort } : {}) });
      if (!rlmSpawnPort || !rlmGuard) return agent;
      // M9: the admitted child runs inside a context that carries ITS run id and the reach the OPERATOR declared for its provider
      // (never the provider's own facts). The port reads both from here, not from the arguments a provider passes to spawn.
      const bound = { ...agent, async run(input: Parameters<typeof agent.run>[0], context: Parameters<typeof agent.run>[1]) {
        const providerId = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>).providerId : undefined;
        const reach = typeof providerId === "string" ? rlmRegistry.get(providerId)?.portGovernance?.reach.network : undefined;
        const egress = currentEgressAdmission();
        return runInContainedLease({ runId: context.runId, reach: reach === "host-mediated" ? "host-socket" : "none", ...(egress ? { egress } : {}) }, () => agent.run(input, context));
      } };
      return rlmGuard.wrap(bound);
    })()],
    components: [
      terminalComponent({
        getService,
        systemCaller: SYSTEM_CALLER,
        registry: executionWorlds,
        service: terminalService,
        home,
        connectionFor: terminalConnectionFor,
        judge: (step, caller) => assurance.judge(step, caller),
        semanticRefs: surfaceRefs,
      }),
      browserComponent({
        getService,
        systemCaller: SYSTEM_CALLER,
        service: browserService,
        evidenceDir: join(home, "browser-evidence"),
        semanticRefs: surfaceRefs,
      }),
      previewComponent({
        getService,
        systemCaller: SYSTEM_CALLER,
        service: previewService,
        connectionFor: terminalConnectionFor,
        worldKindFor: previewWorldKindFor,
        home,
        semanticRefs: surfaceRefs,
      }),
      runtimeExecutionComponent({ configuredCapacity: runCapacity, semanticRef: runtimeExecutionRef }),
      schedulesComponent({getSchedules:()=>schedules,getEvaluator:()=>scheduleEvaluator,semanticRefs:scheduleRefs}),
      expertsComponent({getExperts:()=>experts,semanticRefs:expertRefs}),
      institutionsComponent({getInstitutions:()=>theInstitutions(),semanticRefs:institutionRefs}),
      governedRlmComponent({
        // Governance off and posture uncontained-local (Cognate defaults). The spawn port exists only when the host sets
        // ServerOptions.rlmContainedPort; the child run that uses it sits behind rlmGuard, which this component feeds.
        base: createRlmComponent({ registry: rlmRegistry, getService, getStore: () => getRuntime().store, getStartChild: () => getRuntime().startRlmChild, getAdmitAndStart: () => getRuntime().admitAndStartRlmChild, semanticRef: rlmRefs["rlm.invoke"] }),
        registry: rlmRegistry, containedPort: rlmSpawnPort !== undefined, ...(rlmGuard ? { onAdmit: rlmGuard.admit } : {}), getExperts: () => experts, operator: operatorCaller.actor, operatorTenant: operatorCaller.tenant, system: SYSTEM_CALLER.actor,
      }),
      expertModelGenerateComponent({secrets,getService,authorize:async(ctx,route)=>{
        const run=await getService().getRun({actor:ctx.actor!,tenant:ctx.tenant ?? "local"},{runId:ctx.runId!});
        if(run.agent!==AGENT_CODING)return experts.authorizeModel(ctx,route);
        // A delegate's run names only the route frozen on its own admitted assignment.
        const input=run.input as {readonly assignmentId?:string};
        const admitted=(await getService().readProjection(SYSTEM_CALLER,{name:"session-assignment-bindings"})).rows.map(row=>row.value as unknown as SessionAssignmentBindingRow)
          .find(row=>row.assignmentId===input.assignmentId);
        if(!admitted?.route || fingerprint(admitted.route)!==fingerprint(route))throw new Error("The model route is not the one frozen when this step was admitted");
        return undefined;
      },mandateAllowance:async(ctx,assignmentId)=>theInstitutions().standing.tokenAllowance(ctx.tenant ?? "local",assignmentId),semanticRef:expertRefs["expert.model.generate"],providerFactory:options.expertProviderFactory,release}),
      expertEffectComponent({getRuntime:()=>runtime,getExperts:()=>experts,semanticRef:expertRefs["expert.tool.invoke"],resolveSemanticRef:expertRefs["expert.effect.resolve"]}),
      ambiguousStepComponent({ getService, semanticRef: ambiguousRefs["run.invocation.reconcile"] }),
      governanceComponent({ authority: externalAuthority, pollApprovals: () => pollApprovals?.() ?? Promise.resolve(0), semanticRefs: governanceRefs }),
      settlementComponent({ getService, systemCaller: SYSTEM_CALLER, active: Boolean(externalAuthority && realitytrace), semanticRefs: settlementRefs, sweSeed }),
      executionWorldsComponent(executionWorlds, { semanticRef: worldBindings.family }),
      executionWorldsManageComponent({ getService, systemCaller: SYSTEM_CALLER, registry: executionWorlds, secrets, semanticRefs: { ...worldBindings, wslList: gapRefs["execution.wsl.list"] }, get containmentConfig() { return containment.current(); }, onShowing: showingSink.onShowing }),
      containedWorkspaceComponent({ executionPosture, getService, systemCaller: SYSTEM_CALLER, registry: executionWorlds, get config() { return containment.current(); }, problem: () => containment.problem(), protectedFiles: containment.configPaths, onShowing: showingSink.onShowing, protectedHome: home, protectedSecrets: [join(dirname(home), "secrets")], semanticRefs: worldBindings }),
      containmentAdminComponent({ host: containment, home, getService, systemCaller: SYSTEM_CALLER, operator: { tenant: operatorCaller.tenant, actorId: operatorCaller.actor.id }, ...(options.containmentMeasure ? { measureOptions: options.containmentMeasure } : {}), onActivated: () => restoreWorlds(), semanticRefs: { measure: worldBindings.containmentMeasure, attest: worldBindings.containmentAttest } }),
      cognitiveComponent({ getService, systemCaller: SYSTEM_CALLER, registry: executionWorlds, extraMediators: options.extraMediators ?? [], semanticRefs: cognitiveRefs, ...(options.experimentAttemptExecutor ? { experimentAttempt: options.experimentAttemptExecutor } : {}), experimentSeaForge: options.experimentSeaForge ?? externalAuthority?.client, ...(casePreviewOptions ? { authorityPreview: casePreviewOptions } : {}), ...(options.experimentAttemptTimeoutMs !== undefined ? { experimentAttemptTimeoutMs: options.experimentAttemptTimeoutMs } : {}) }),
      caseEscalateComponentRef,
      secretPutComponent(secrets, bindings.secretPut.semanticRef),
      identityAdminComponent({ withdrawn, getService, systemCaller: SYSTEM_CALLER, operatorTenant: operatorCaller.tenant, operatorActorId: operatorCaller.actor.id, semanticRefs: t8.identity }),
      connectHorizonComponent({ getService, systemCaller: SYSTEM_CALLER, operatorTenant: operatorCaller.tenant, operatorActorId: operatorCaller.actor.id, secretsDir: join(dirname(home), "secrets"), semanticRef: t8.identity.connectHorizon }),
      sessionHistoryComponent(getService, bindings.sessionHistory.semanticRef),
      sessionCreateComponent({ getService, systemCaller: SYSTEM_CALLER, semanticRef: redRefs["session.create"] }),
      steerRecordsComponent({
        getStore: () => runtime.store,
        tenant: operatorCaller.tenant,
        runStatus: (runId) => getService().getRun(operatorCaller, { runId }).then((run) => run.status, () => undefined),
        refs: redRefs,
      }),
      sessionTaskBindComponent({ getService, systemCaller: SYSTEM_CALLER, semanticRef: redRefs["session.task.bind"] }),
      harnessComponent({ getService, systemCaller: SYSTEM_CALLER, registry: executionWorlds, detector: harnessDetector, host: harnessHost, governanceActive: Boolean(externalAuthority), governed: governedHarness, semanticRefs: harnessRefs }),
      harnessPatchComponent({ getService, systemCaller: SYSTEM_CALLER, governed: governedHarness, semanticRefs: harnessRefs }),
      harnessRecoveryComponent({ directory: sandboxDirectory(home), semanticRefs: harnessRefs }),
      taskCheckoutComponent({ getService, systemCaller: SYSTEM_CALLER, registry: executionWorlds, semanticRefs: checkoutRefs }),
      (gitActs = workspaceGitComponent({ registry: operatorWorlds, getService, systemCaller: SYSTEM_CALLER, protectedHome: home, semanticRefs: bindWorkspaceGitCapabilities(domain, WORKSPACE_GIT_CAPABILITY_IDS) })),
      workspaceFilesComponent({ registry: executionWorlds, getService, systemCaller: SYSTEM_CALLER, protectedHome: home, listSemanticRef: redRefs["workspace.files.list"], readSemanticRef: redRefs["workspace.file.read"] }),
      workspaceSearch,
      workspaceFileEditsComponent({ registry: executionWorlds, getService, systemCaller: SYSTEM_CALLER, protectedHome: home, trashDir: join(home, "trash"), semanticRefs: redRefs, onChange: workspaceSearch.invalidate }),
      workspaceDirectorySuggestComponent({ registry: executionWorlds, protectedHome: home, semanticRef: redRefs["workspace.directory.suggest"] }),
      workspacePathComponent(getService, toolBindings.workspacePath.semanticRef),
      toolCapabilitiesComponent(toolBindings.toolRead.semanticRef),
      agentPortsComponent({ getService, registry: executionWorlds, systemCaller: SYSTEM_CALLER, createRef: worldBindings.family, accessRef: bindings.sessionHistory.semanticRef }),
      planStateComponent(getService, planBindings.planState.semanticRef),
      sessionCompactComponent({ getService, systemCaller: SYSTEM_CALLER, semanticRef: redRefs["session.compact"] }),
      subagentStartComponent({ getService, systemActor: SYSTEM_CALLER.actor, semanticRef: subagentBindings.subagentStart.semanticRef }),
      onboardingDismissComponent({ getService, systemCaller: SYSTEM_CALLER, semanticRef: gapRefs["onboarding.dismiss"] }),
      settingsChangeComponent({ getService, systemCaller: SYSTEM_CALLER, semanticRefs: [...usage2.settingsChange, t8.containment, redRefs["settings.changeToolBudget"]], shortcutsSemanticRef: t11["settings.changeShortcuts"] }),
      workspaceManageComponent({ getService, systemCaller: SYSTEM_CALLER, semanticRefs: usage3 }),
      workspaceSettlementComponent({
        getService, systemCaller: SYSTEM_CALLER,
        dedicatedReceiptMode: Boolean(receiptRelay),
        getBridgeSnapshot: () => externalAuthority?.client instanceof CriterionAdmissionAuthority ? externalAuthority.client.cutoverSnapshot() : { cachedBindings: [], minted: [] },
        getSettlementSnapshot: () => settlementOrchestrator?.snapshot() ?? { busy: false },
        getSchedules: () => schedules,
        fence: workspaceFence,
        getWriterActive: () => settlementOrchestrator !== undefined || options.writerActiveForTest === true,
        onEpochRecorded: (workspaceId, epoch, mode) => {
          // #73 T11: never let a delayed callback overwrite a newer committed boundary.
          // Strictly-older callbacks skip entirely (the newer boundary's invalidation already
          // evicted everything below it); an equal-epoch callback (commit listener already
          // applied this boundary) still invalidates below-epoch bridge entries.
          if (epoch < (workspaceWriterEpochs.get(workspaceId) ?? 0)) return;
          workspaceWriterEpochs.set(workspaceId, epoch);
          workspaceWriterModes.set(workspaceId, mode);
          if (externalAuthority?.client instanceof CriterionAdmissionAuthority) externalAuthority.client.invalidateWorkspace(workspaceId, epoch);
        },
      }),
      workbenchComponent({ getService, systemCaller: SYSTEM_CALLER, semanticRefs: workbenchRefs }),
      sessionArchiveComponent({ getService, systemCaller: SYSTEM_CALLER, semanticRef: t11["session.setArchived"], onArchived: (sessionId, archived) => (archived ? previewService.stopForOwner({ sessionId }) : Promise.resolve([])) }),
      trajectoryComponent({ gauntlet: gauntletSource(options.gauntletBinaryPath ? { binary: options.gauntletBinaryPath } : {}), getService, systemCaller: SYSTEM_CALLER, semanticRefs: bindTrajectoryCapabilities(domain) }),
      assurance,
      sessionRenameComponent({ getService, systemCaller: SYSTEM_CALLER, semanticRef: t11["session.rename"] }),
      sessionPinComponent({ getService, systemCaller: SYSTEM_CALLER, semanticRef: pinRefs["session.setPinned"] }),
      sessionCaseAssignmentComponent({ caseStepGate, expertAssignmentIds: async (tenant: string) => Object.keys((await (await expertsBoot).state(tenant)).assignments), getService, systemCaller: SYSTEM_CALLER, handoffSource: options.handoffSource, seaAssignmentAdmission: seaAssignmentAdmissionRaw, candidatesRef: caseAssignmentRefs["session.caseAssignment.candidates"], handoffRef: caseAssignmentRefs["session.caseAssignment.handoff"], admitRef: caseAssignmentRefs["session.caseAssignment.admit"] }),
      assignmentControlsComponent({ getAssignments: () => runtime.assignments, refs: caseAssignmentRefs }),
      caseHandoffStatusComponent({ getService, systemCaller: SYSTEM_CALLER, operator: { tenant: operatorCaller.tenant, actorId: operatorCaller.actor.id }, getExperts: async (tenant) => (await expertsBoot).handoffScope(tenant), arriving: (step) => experts?.isArriving(step) === true, semanticRef: caseAssignmentRefs["case.handoff.status"] }),
      configPathComponent({ home, getService, systemCaller: SYSTEM_CALLER, semanticRef: t11["config.path"] }),
      secretsBackendDescribeComponent({ describe: () => secretsBackend, semanticRef: t11["secrets.backend.describe"] }),
      configFileComponent({ home, getService, systemCaller: SYSTEM_CALLER, readSemanticRef: t11["config.file.read"], applySemanticRef: t11["config.file.apply"] }),
      pluginInstallComponent({
        getService,
        systemCaller: SYSTEM_CALLER,
        plugins: pluginRegistry,
        installSemanticRef: t11["plugin.install"],
        uninstallSemanticRef: t11["plugin.uninstall"],
        catalogSemanticRef: t11["plugin.install"],
      }),
      authorityGrantsComponent({
        mutex: capabilityMutex,
        getStore: () => runtime.store,
        getIndex: () => capabilityRuntimeIndex,
        tenant: operatorCaller.tenant,
        isRemediationVerified,
        storeKind: capabilityStoreKind,
        semanticRefs: capabilityRuntimeRefs,
      }),
      capabilityBundlesComponent({
        safeMode: () => { if (!safeModeController) throw new Error("safe mode is not initialized"); return safeModeController; },
        // #147 slice 3: the inspectable offline-governance surface on workbench.safemode.status.
        // Reads the outer journal/counter files only (summaries, never payloads); the online
        // server is never the outer shell, so outerShell is "inactive" here.
        outerSafeModeStatus: () => readOuterSafeModeStatus(home, { governanceMode: externalAuthority ? "sea-forge" : "off", outerShell: "inactive" }),
        mutex: capabilityMutex,
        getService,
        lifecycleRecorder: () => capabilityRuntimeRecorder,
        authorityIndex: () => capabilityRuntimeIndex,
        home,
        tenant: operatorCaller.tenant,
        getRegistry: () => executionWorlds,
        // §4.2.3 GC reference rule: any version an activation row names is never pruned.
        referencedVersions: (capabilityId) => new Set([...capabilityRuntimeIndex.activations.values()].filter((row) => row.capabilityId === capabilityId && row.state !== "retired").map((row) => row.version).concat([...capabilityVersionRegistry.liveVersions(capabilityId)])),
        semanticRefs: capabilityRuntimeRefs,
      }),
      capabilityRuntimeComponent({
        mutex: capabilityMutex,
        versionRegistry: capabilityVersionRegistry,
        getKernel: () => runtime.kernel,
        getService,
        getRootScope: () => (runtime.kernel as unknown as { root: import("@godspeedai/cognate-kernel-api").Scope }).root,
        tenant: operatorCaller.tenant,
        getRecorder: () => capabilityRuntimeRecorder,
        getIndex: () => capabilityRuntimeIndex,
        isEnabled: isCapabilityRuntimeEnabled,
        deploymentOk: capabilityDeploymentOk,
        // Decision records ride their own stream per capability so an audit append never races
        // the capability's lifecycle CAS (activate/repoint) on the same stream.
        recordDecision: async (event) => {
          await capabilityRuntimeRecorder.commitBatch(`decisions:${String((event.payload as Record<string, unknown>).capability ?? "runtime")}`, [event as { type: string; payload: Record<string, unknown> }]);
        },
        activeSet: [],
        getBootExclusion: () => safeModeController?.read(),
        getMcpHost: () => mcpSupervisor.host,
        ...(options.capabilityRuntimeHooks ? { hooks: options.capabilityRuntimeHooks } : {}),
        semanticRefs: capabilityRuntimeRefs,
      }),
      mcpSupervisor.component(),
      runStartResolverComponent({
        isEnabled: isCapabilityRuntimeEnabled,
        deploymentOk: capabilityDeploymentOk,
        getService: () => governedService,
        tenant: operatorCaller.tenant,
        getIndex: () => capabilityRuntimeIndex,
        readRows: async () => (await governedService.readProjection(SYSTEM_CALLER, { name: "workbench" })).rows,
        semanticRefs: capabilityRuntimeRefs,
      }),
    ],
    // Registration is the single source of truth: an entry added here without going through
    // `withEstablishmentAuthority` (or `NON_AUTHORITATIVE_PROJECTIONS`) fails the conformance test.
    projections: [...PROJECTION_REGISTRY],
    system: SYSTEM_CALLER.actor,
  });
  // SLP admission: a governed host must not run unenforced, because every event it records would then be a `legacy`
  // record with no authority context and the projections that depend on establishment would refuse everything while
  // the app still looked healthy. Refuse to start instead, naming what is wrong.
  assertEventAuthorityEnforced(runtime);
  runtimeRef = runtime;
  // T4a (#147): boot the safe-mode controller on the production path — the exclusion read happens
  // FIRST, then the attempt is recorded (SafeModeController.boot); boot_ready follows after listen
  // below. The extension set is the actually-registered bundles: the workbench projection's
  // `bundle/` rows (the registration registry the reducer folds), minus uninstalled bundles
  // (the same rule capabilityRuntime's bundleFor applies). A boot that dies between here and
  // boot_ready leaves only its attempt, which is what the two-failed-boots quarantine folds.
  const bootExtensionIds = ((await runtime.service.readProjection(SYSTEM_CALLER, { name: "workbench" })).rows)
    .filter((row) => row.key.startsWith("bundle/") && !(row.value as { uninstalled?: boolean } | undefined)?.uninstalled)
    .map((row) => row.key.slice("bundle/".length));
  const safeMode = await SafeModeController.boot(runtime.store, operatorCaller.tenant, bootExtensionIds);
  safeModeController = safeMode;
  const expertService = expertGovernedService(runtime.service, SYSTEM_CALLER);
  // WP-23 (#120, PR #70): externally authenticated agent principals (durable agent-kind delegate
  // sessions) may start only SEA-assigned runs; see withAssignedStartScope.
  const governedService: RuntimeService = withAssignedStartScope(withSessionAgent({
    ...expertService,
    async invoke(caller, request) {
      try {
        return await expertService.invoke(caller, request);
      } catch (error) {
        if (request.capability === "workbench.safemode.clear" && error instanceof ServiceError && error.code === "permission_denied") {
          await safeMode.recordUnauthorizedClear(caller.actor.id, `actor kind ${caller.actor.kind}`);
        }
        throw error;
      }
    },
  }, SYSTEM_CALLER));
  serviceRef.current = governedService;
  pollApprovals = () => runtime.pollApprovals();
  experts = new ExpertsService(governedService, SYSTEM_CALLER);
  experts.caseStepGate = caseStepGate;
  const prebootStaffPolicy = async (tenant: string, teamId: string): Promise<boolean> => {
    const instSvc = theInstitutions();
    // InstitutionsService's constructor replaces `experts.mayStaffTeam` with the live policy check.
    if (instSvc.experts.mayStaffTeam === prebootStaffPolicy || !instSvc.experts.mayStaffTeam) return false;
    return instSvc.experts.mayStaffTeam(tenant, teamId);
  };
  experts.mayStaffTeam = prebootStaffPolicy;
  const prebootDispatch: NonNullable<ExpertsService["mayDispatch"]> = async (tenant, mandate) => {
    // The constructor replaces it, as above.
    const instSvc = theInstitutions();
    if (instSvc.experts.mayDispatch === prebootDispatch) return { refused: "The terms of this standing duty cannot be read yet. Nothing was given out" };
    return instSvc.experts.mayDispatch!(tenant, mandate);
  };
  experts.mayDispatch = prebootDispatch;
  finishServiceBoot(governedService);
  harnessHost.startReaper(async (runId) => (await governedService.getRun(SYSTEM_CALLER, { runId }).catch(() => undefined))?.status);
  // Capability-bundles tranche T1: the runtime exists — build the index over the store and the
  // recorder over the same store, then rebuild the index from the workbench fold (boot-time read)
  // and seed the operator root grant (idempotent).
  capabilityRuntimeIndex = new AuthorityIndex(runtime.store, operatorCaller.tenant, { awaitInitialRebuild: true });
  capabilityRuntimeRecorder = new LifecycleRecorder(runtime.store, operatorCaller.tenant);
  // Fire-and-forget: boot must not carry the extra awaited reads (full-suite parallelism tips
  // per-test timeouts); handlers await `index.ready`, so readiness is deterministic, and the
  // fail-closed contract covers the pre-ready window. The rebuild/seed retries the transient
  // pg0 start-race signature (same discipline as the test-harness boot retry).
  void (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        const rows = (await governedService.readProjection(SYSTEM_CALLER, { name: "workbench" })).rows;
        await capabilityRuntimeIndex.rebuild(rows.map((r) => ({ key: r.key, value: r.value })));
        await seedOperatorRootGrant(capabilityRuntimeRecorder);
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt >= 5 || !/pg0 could not start|Instance already running/.test(message)) {
          console.error("[cap-runtime boot] index rebuild/seed failed:", message);
          capabilityRuntimeIndex.fail(error);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 750 * (attempt + 1)));
      }
    }
  })();
  // T3: suspension/deactivation/uninstall/repoint/session expiry stop servers in the commit's own turn;
  // the boot sweep then reconciles every spawn the ledger left non-terminal (before any new spawn).
  const unwatchMcp = mcpSupervisor.watch(runtime.store);
  void reconcileAfterIndex(capabilityRuntimeIndex, mcpSupervisor);
  const grantExpirySweep = setInterval(() => { void sweepExpiredGrants(capabilityRuntimeRecorder, capabilityRuntimeIndex, new Date(), capabilityMutex).catch(() => {}); }, 60_000);
  grantExpirySweep.unref?.();

  finishExpertsBoot(experts);

  // Capability-bundles tranche T1: index rebuild (boot-time fold read — not latency-bound), the
  // operator root-grant seed (§1.3, idempotent), the grant-administration component wiring, and
  // the grant-expiry sweep interval (§1.5's durable scheduler, 60 s cadence, unref'd so it never
  // holds the process open).

  // T8 (J-AUTH-SESSION): the durable identity ledger is the authentication truth. Boot seeds the
  // operator identity idempotently, ages expired sessions (they were already refused; the ledger's
  // own status becomes truthful), and issues exactly one fresh session for THIS boot's browser
  // entry — a restart therefore invalidates the previous browser token, and the operator can
  // revoke it live. The cleartext token exists in memory and the generated entry only.
  const operatorIdentity = await ensureIdentity(governedService, SYSTEM_CALLER, { tenant: operatorCaller.tenant, actorId: operatorCaller.actor.id, label: "operator browser session" });
  // The process may have ended between taking access back and stopping what depended on it. That is made good below, before
  // anything goes on: the access this start gives is new, and does not bring back what the old one had begun. It is looked at
  // before old sessions leave the ledger, because after a long stop the one that was taken back is among them.
  const unfinishedWithdrawal = await accessWithdrawn(governedService, SYSTEM_CALLER, operatorCaller);
  await ageExpiredSessions(governedService, SYSTEM_CALLER);
  await supersedeBootSessions(governedService, SYSTEM_CALLER, operatorIdentity.id);
  const operatorSession = await issueSession(governedService, SYSTEM_CALLER, { identityId: operatorIdentity.id, ttlMs: OPERATOR_SESSION_TTL_MS, cause: BOOT_SESSION_CAUSE });
  // T8 (J-RW-AGGREGATE-CONTAINMENT): reap any aggregate slots whose holder died mid-execution so
  // a crashed process cannot hold the configured ceiling shut.
  try {
    await reconcileContainmentAtBoot(governedService, SYSTEM_CALLER);
  } catch (error) {
    console.warn(`[cognate-workbench] containment: boot reconciliation failed (${error instanceof Error ? error.message : String(error)}); lapsed slots stay booked until a later admission reaps them`);
  }

  // #221 bridge detach guard: the criterion-admission authority re-checks the currently admitted
  // binding before presenting a cached one for a consequential invocation (a detached session
  // must never receive an operator-resolved approval minted from an earlier start's cache).
  if (externalAuthority?.client instanceof CriterionAdmissionAuthority) {
    const currentBindingResolver = createCriterionBindingResolver(projectionReaders);
    externalAuthority.client.setBindingSource(async (correlationId) => {
      const assignmentId = correlationId.startsWith("expert:") ? correlationId.slice("expert:".length).replace(/:\d+$/, "") : undefined;
      return (await currentBindingResolver({
        caller: SYSTEM_CALLER,
        agent: "agent.coding",
        runId: "criterion-admission-current",
        correlationId,
        ...(assignmentId ? { assignmentId } : {}),
      })) ?? undefined;
    });
    // #222 R7/R10: epoch-tag the bridge cache. Sources answer from the boot-seeded /
    // commit-tracked writer maps, falling back to the projected row (absent = legacy epoch 0).
    externalAuthority.client.setEpochSource(async (workspaceId) => {
      const tracked = workspaceWriterEpochs.get(workspaceId);
      if (tracked !== undefined) return tracked;
      const rows = (await runtime.service.readProjection(SYSTEM_CALLER, { name: "workspaces" })).rows;
      const row = rows.find((r) => r.key === `record/${workspaceId}` || r.key.endsWith(`/record/${workspaceId}`))?.value;
      return writerStateFromRow(row).epoch;
    });
    externalAuthority.client.setWriterModeSource(async (workspaceId) => {
      const tracked = workspaceWriterModes.get(workspaceId);
      if (tracked !== undefined) return tracked;
      const rows = (await runtime.service.readProjection(SYSTEM_CALLER, { name: "workspaces" })).rows;
      const row = rows.find((r) => r.key === `record/${workspaceId}` || r.key.endsWith(`/record/${workspaceId}`))?.value;
      return writerStateFromRow(row).mode;
    });
    // #73 T9: fence source for the admission bridge (bound starts by workspace, plain coding
    // starts while any fence is held).
    externalAuthority.client.setFenceSource((workspaceId) => workspaceId ? workspaceFence.isHeld(workspaceId) : workspaceFence.anyHeld());
  }

  for (const row of ((await runtime.service.readProjection(operatorCaller, { name: "workspaces" }))).rows) {
    // #222: seed the writer mode/epoch maps from the same rows (absent fields = legacy/0).
    const recordId = row.key.startsWith("record/") ? row.key.slice("record/".length) : undefined;
    if (recordId) {
      const writer = writerStateFromRow(row.value);
      workspaceWriterEpochs.set(recordId, writer.epoch);
      workspaceWriterModes.set(recordId, writer.mode);
    }
  }

  // Re-register durable SSH/WSL worlds (lazy: nothing connects until a workspace uses one).
  const restoreWorlds = () => restoreExecutionWorlds({ getService, systemCaller: SYSTEM_CALLER, registry: executionWorlds, secrets, containmentConfig: containment.current(), onShowing: showingSink.onShowing });
  await restoreWorlds();

  // P03: settle each governed agent run when it ends, and at boot any that ended while Workbench was down.
  let settlement: ReturnType<typeof createSettlementOrchestrator> | undefined;
  if (externalAuthority && realitytrace) {
    const containmentConfig = containment.current();
    if (!containmentConfig) throw new Error(`governed settlement requires host containment (COGNATE_LINUX_CONTAINMENT_CONFIG): the proof runs contained${containmentProblem ? `. ${containmentProblem}` : ""}`);
    // #215: the approved-criterion path launches through the same contained registry and
    // records measurements to SXR; the host signer key (0600 file by env) is loaded once
    // here — unconfigured means unsigned ingest, never a fabricated qualification.
    const hostSigner = await hostSignerFromEnv(process.env);
    const orchestrator = createSettlementOrchestrator({
      authority: externalAuthority, realitytrace, containment: containmentConfig,
      getService: () => runtime.service, systemCaller: SYSTEM_CALLER,
      record: (events, correlationId) => recordWorkbenchEvents(runtime.service, SYSTEM_CALLER, events, correlationId),
      proofSource: sweSeed.mode,
      registry: executionWorlds,
      sxr: sxrIngestFromEnv(process.env, realitytrace),
      showingSink,
      ...(hostSigner.signer ? { signer: hostSigner.signer } : {}),
      ...(hostSigner.error ? { signingError: hostSigner.error } : {}),
      ...(receiptRelay ? { receiptRelay } : {}),
    });
    settlement = orchestrator;
    settlementOrchestrator = orchestrator;
    runtime.store.onCommitted((events) => orchestrator.onCommitted(events));
    // #222: track writer mode/epoch on every committed boundary event so bridge epoch/mode
    // sources stay current without a log scan (the cutover capability also updates directly).
    runtime.store.onCommitted((events) => {
      for (const e of events) {
        if (e.eventType !== CUTOVER_EVENT && e.eventType !== PAUSED_EVENT) continue;
        // #73 T12: only establishing boundary events move the live maps — the same standing
        // decision the workspaces projection applies (claim never establishes).
        if (!writerEventEstablishes(e)) continue;
        const p = e.payload as { workspaceId?: unknown; epoch?: unknown };
        if (typeof p.workspaceId !== "string" || typeof p.epoch !== "number") continue;
        const current = workspaceWriterEpochs.get(p.workspaceId) ?? 0;
        if (p.epoch > current) {
          workspaceWriterEpochs.set(p.workspaceId, p.epoch);
          workspaceWriterModes.set(p.workspaceId, e.eventType === CUTOVER_EVENT ? "converged" : "paused");
        }
      }
    });
    // Boot sweep retained (not fire-and-forget): hosts/tests await settlement.sweepComplete to
    // know the boot pass has listed and settled every ended run.
    void orchestrator.sweep();
  }

  // J-CONTEXT-BUDGET: the billing ledger backs every ordinary-session dispatch with a durable
  // reservation and enforces the operator's spending ceilings. Prices and protocol resolve from
  // the registry's current configuration at dispatch time, never from run input.
  const registry: ProviderRegistry = new ProviderRegistry(runtime.kernel, bindings.modelGenerate.semanticRef, {
    getService: () => runtime.service,
    systemCaller: operatorCaller,
    prices: () => registry.current?.prices ?? null,
    protocol: () => registry.current?.protocol,
  }, release);
  providers = registry;
  await runtime.kernel.mount(
    workspaceSelectComponent({
      getService,
      systemCaller: SYSTEM_CALLER,
      registry: executionWorlds,
      // SLP default 22: the guard needs the path the store actually lives under, which is derived at boot.
      dataHome: home,
      localIsReadOnly: executionPosture === "contained",
      semanticRef: bindings.workspaceSelect.semanticRef,
    }),
  );
  await runtime.kernel.mount(
    modelConfigureComponent({ registry, secrets, getService, systemCaller: SYSTEM_CALLER, semanticRef: bindings.modelConfigure.semanticRef }),
  );
  // T11: `provider.delete` / `model.catalog` need the same live `ProviderRegistry` the configure
  // component uses, so they mount here rather than in the `createRuntime` component list.
  await runtime.kernel.mount(
    providerManageComponent({
      registry,
      secrets,
      getService,
      systemCaller: SYSTEM_CALLER,
      deleteSemanticRef: t11["provider.delete"],
      catalogSemanticRef: t11["model.catalog"],
    }),
  );
  await runtime.kernel.mount(
    providerSwitchComponent({
      registry,
      secrets,
      getService,
      systemCaller: SYSTEM_CALLER,
      listSemanticRef: providerRefs["provider.list"],
      activateSemanticRef: providerRefs["provider.activate"],
      testSemanticRef: providerRefs["provider.test"],
    }),
  );

  // Re-mount the last-configured provider on boot (survives restart): `model.generate` is not
  // itself durable state, only the fact `model.configured` is (via `model-config`) — a run resumed
  // after a restart (e.g. one paused on an open approval continuation) needs a live provider before
  // it can call `model.generate` again.
  const modelConfigRows = ((await runtime.service.readProjection(operatorCaller, { name: "model-config" }))).rows;
  const currentModelConfig = modelConfigRows.find((r) => r.key === "current")?.value as
    | { readonly providerId: string; readonly baseURL: string; readonly protocol: "openai-compatible"; readonly model: string; readonly prices?: { inputUsdPerMillion: number; outputUsdPerMillion: number }; readonly auth?: "bearer" | "none" | "api-key"; readonly apiVersion?: string; readonly displayName?: string }
    | undefined;
  if (currentModelConfig) {
    await registry.swap(
      { providerId: currentModelConfig.providerId, baseURL: currentModelConfig.baseURL, protocol: currentModelConfig.protocol, model: currentModelConfig.model, ...(currentModelConfig.prices ? { prices: currentModelConfig.prices } : {}), ...(currentModelConfig.auth ? { auth: currentModelConfig.auth } : {}), ...(currentModelConfig.apiVersion ? { apiVersion: currentModelConfig.apiVersion } : {}), ...(currentModelConfig.displayName ? { displayName: currentModelConfig.displayName } : {}) },
      secrets,
    );
  }

  // Restore the legacy model route before feature initialization: recovered ordinary coding
  // runs must not spend their provider-retry budget waiting for unrelated seed work.
  await experts.seed(operatorCaller.tenant);
  experts.standing = async (tenant) => !(await accessWithdrawn(getService(), SYSTEM_CALLER, { ...operatorCaller, tenant }));
  schedules=new SchedulesService(experts);
  if (unfinishedWithdrawal) await withdrawn(undefined, operatorCaller);
  scheduleEvaluator=new ScheduleEvaluator(schedules,experts,options.scheduleIntervalMs!==undefined?{intervalMs:options.scheduleIntervalMs}:undefined);
  scheduleEvaluator.also=async(tenant)=>{await theInstitutions().standing.evaluate(tenant);await theInstitutions().cells!.turn();};
  await scheduleEvaluator.reconcile(operatorCaller.tenant);
  const expertBridge = new ExpertCompletionBridge(experts,operatorCaller.tenant);
  await expertBridge.start();

  // J-CONTEXT-BUDGET: reconcile reservations whose owner died between reservation and outcome.
  // Committed invocation evidence settles them; anything unresolvable books conservatively as
  // unknown — never zero, never blindly repeated. Reconciliation failure never blocks boot: the
  // reserved entries themselves fail closed until a later reconciliation resolves them.
  try {
    const reconciled = await reconcileBilling(runtime.service, operatorCaller, runInvocationInspector(runtime.service, operatorCaller));
    if (reconciled.settled + reconciled.released + reconciled.unknown > 0) {
      console.warn(`[cognate-workbench] billing: reconciled ${reconciled.settled} settled, ${reconciled.released} released, ${reconciled.unknown} unknown reservation(s)`);
    }
  } catch (error) {
    console.warn(`[cognate-workbench] billing: boot reconciliation failed (${error instanceof Error ? error.message : String(error)}); interrupted reservations stay fail-closed`);
  }
  // SEA-Forge#145 thread 20: the gauntlet sweep runs only now — after the service is published
  // and Experts seeded — because component activation precedes both. Interrupted gauntlet
  // reservations (and terminal rows missing outcome/spend writeback) reconcile from here.
  void caseEscalateComponentRef.sweep().catch((error: unknown) => {
    console.warn(`[cognate-workbench] case.escalate: boot sweep failed (${error instanceof Error ? error.message : String(error)}); interrupted gauntlet reservations stay fail-closed`);
  });
  // Thread 36: reconciliation retries without a restart — a bounded, single-flight periodic
  // sweep (the component coalesces overlaps) cleared and drained in stop() below.
  const gauntletSweepTimer = setInterval(() => {
    void caseEscalateComponentRef.sweep().catch((error: unknown) => {
      console.warn(`[cognate-workbench] case.escalate: periodic sweep failed (${error instanceof Error ? error.message : String(error)}); gauntlet reservations stay fail-closed until the next sweep`);
    });
  }, options.gauntletSweepIntervalMs ?? 60_000);
  gauntletSweepTimer.unref?.();

  // Usage pass U6: the RealityTrace observation adapter — an at-least-once background drain from
  // the committed outbox to the pinned SXR CLI. SXR-down never blocks or breaks the app (the
  // adapter retries, then poisons for reconciliation); without the binary the app boots with
  // observations queued and the dev tools fully working (traces come from the event log, not SXR).
  let observations: ObservationWiring | undefined;
  const sxrBin = defaultSxrBin();
  if (sxrBin) {
    try {
      observations = await wireObservations({
        store: runtime.store,
        bin: sxrBin,
        repoDir: join(home, "sxr-repo"),
        env: { XDG_DATA_HOME: join(home, "sxr-data"), XDG_STATE_HOME: join(home, "sxr-state") },
        // Usage pass U7: the drain respects the durable RealityTrace plugin state
        // (`settings.changePlugin` → `settings.changed` → `settings` projection). The read is
        // per drain cycle, so a toggle takes effect without a restart, and a failed read is
        // fail-closed: observations queue (at-least-once) and deliver once the plugin enables.
        enabled: async () => {
          try {
            const rows = (await getService().readProjection(operatorCaller, { name: "settings" })).rows;
            const current = rows.find((row) => row.key === "current")?.value as { plugins?: Record<string, boolean> } | undefined;
            return current?.plugins?.realitytrace === true;
          } catch {
            return false;
          }
        },
      });
    } catch (error) {
      console.warn(`[cognate-workbench] realitytrace: wiring failed (${error instanceof Error ? error.message : String(error)}); observations stay queued`);
      observations = undefined;
    }
  } else {
    console.warn("[cognate-workbench] realitytrace: SXR binary not found; observations stay queued (dev tools unaffected)");
  }
  // The read side is mounted unconditionally: the inspector shows honest queued states when no SXR
  // target is configured, instead of erroring.
  await runtime.kernel.mount(
    observationCapabilityComponent({ getService, semanticRefs: { status: gapRefs["observation.status"], record: gapRefs["observation.record"] }, delivery: observations?.delivery, port: observations?.port, operatorCaller: operatorCaller }),
  );

  // Connect RuntimeService handled in-process (same Bun.serve as the UI), not via a second
  // `serveRuntime` server proxied by `fetch()` (the pattern in packages/cli/src/index.ts `dev()`) —
  // that double Bun.serve hop was observed to leave `internal.stop()` hanging after an error
  // response reached the outer proxy in this app's tests. Building the fetch handler directly with
  // the same public `@connectrpc/connect` + `registerRuntimeService` calls `serveRuntime` uses
  // internally keeps this a genuinely single Bun process with no proxy layer to hang.
  const connectRouter = createConnectRouter({});
  // T8 (J-AUTH-SESSION): the production posture resolves every request against the durable session
  // ledger — a server-issued, revocable credential bound to one identity and tenant. The legacy
  // client-claimed dev format is armed only behind the explicit devAuth opt-in (tests); an armed
  // dev posture ALSO accepts sessions so the browser entry (always session-tokened) keeps working.
  const devAuthArmed = options.devAuth ?? parseDevAuth(process.env.COGNATE_DEV_AUTH);
  const sessionAuth = createSessionAuthenticator(governedService, SYSTEM_CALLER);
  const authenticate: (headers: Headers) => Promise<Caller | undefined> | Caller | undefined = devAuthArmed
    ? (headers) => {
        const dev = devTokenAuthenticator(headers);
        return dev !== undefined ? dev : sessionAuth(/^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1]?.trim() ?? "");
      }
    : (headers) => sessionAuth(/^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1]?.trim() ?? "");
  if (devAuthArmed) {
    console.warn("[cognate-workbench] dev auth ARMED: client-claimed bearer identities are trusted; never use this posture in production");
  }
  // WP-23 (#120): the Connect assigned-start handler resolves + verifies through the same SEA
  // admission provider the runtime re-verifies with; absent, remote assigned starts are denied.
  /** Whether whoever sent these headers is let in, at this moment. */
  const stillIn = (headers: Headers) => async () => (await authenticate(headers)) !== undefined;
  registerRuntimeService(connectRouter, governedService, { authenticate, maxJsonDepth: 32, ...(seaAssignmentAdmission ? { assignmentAdmission: seaAssignmentAdmission } : {}) });
  // J-TERMINAL-session: the terminal stream endpoint. First-message auth (the browser cannot set
  // headers on a websocket and the token never travels in a URL), then the service binds the
  // socket to one session whose owner must match the token's identity.
  const terminalWs = terminalWsController({
    service: terminalService, live,
    authenticate: async (token) => await authenticate(new Headers({ authorization: `Bearer ${token}` })),
  });
  const browserWs = browserWsController({
    service: browserService, live,
    authenticate: async (token) => await authenticate(new Headers({ authorization: `Bearer ${token}` })),
  });
  const connectHandlersByPath = new Map<string, (req: Request) => Promise<Response>>();
  for (const uHandler of connectRouter.handlers) {
    connectHandlersByPath.set(uHandler.requestPath, (request) => withRequestTraceparent(request.headers.get("traceparent"), () => createFetchHandler(uHandler, { httpVersion: "1.1" })(request)).then(answer => {
      const response = live.guard(answer, stillIn(request.headers));
      // T8: the Connect API's own responses carry the hardening headers too — the review found
      // they were only on the hand-served routes. The body (including server streams) passes
      // through untouched; only headers are added.
      const headers = new Headers(response.headers);
      for (const [name, value] of Object.entries({
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-resource-policy": "same-origin",
      })) headers.set(name, value);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }));
  }

  let bundleJs: string;
  if (packaged) {
    bundleJs = (await Bun.file(resourcePath("dist", "web", "app.js")).text())
      .replaceAll(JSON.stringify(BOOT_TOKEN_PLACEHOLDER), JSON.stringify(operatorSession.token))
      .replaceAll(JSON.stringify(SHELL_KIND_PLACEHOLDER), JSON.stringify(shellKindForEnv()))
      .replaceAll(JSON.stringify(PUBLIC_BASE_PATH_PLACEHOLDER), JSON.stringify(publicBasePath));
  } else {
    const generatedDir = resourcePath(".generated");
    await mkdir(generatedDir, { recursive: true });
    // It carries this server's own session: a name of its own, so that two servers started from one checkout never
    // build each other's page, and gone once the page is built.
    const entryPath = join(generatedDir, `entry-${randomUUID()}.tsx`);
    await writeFile(entryPath, BROWSER_ENTRY_TEMPLATE({ tenant: operatorCaller.tenant, actorId: operatorCaller.actor.id }, operatorSession.token, shellKindForEnv(), publicBasePath));
    try { bundleJs = await bundleBrowser(entryPath); }
    finally { await rm(entryPath, { force: true }); }
  }
  // A packaged build serves the Astryx stylesheets from its share directory, copied there at build time.
  const cssPaths = packaged ? [resourcePath("dist", "web", "astryx.css"), resourcePath("dist", "web", "theme.css")] : stylesheetPaths();
  const appCssPath = resourcePath("src", "ui", "app.css");
  // xterm.js's stylesheet ships with the package; dev reads it from node_modules, packaged builds
  // get it copied to dist/web (scripts/package.ts). Without it the terminal renders unstyled.
  const xtermCssPath = packaged ? resourcePath("dist", "web", "xterm.css") : resourcePath("node_modules", "@xterm", "xterm", "css", "xterm.css");
  // The workbench cockpit's styles are layered after app.css: shared primitives first, then each
  // component's layout-only sheet (the server concatenates; components never import CSS).
  const WORKBENCH_CSS = ["base", "contract", "tasks", "review", "skills", "workflow", "automation", "cockpit", "sessionContext"];
  const cssParts: string[] = [];
  for (const file of [appCssPath, xtermCssPath, ...WORKBENCH_CSS.map((n) => resourcePath("src", "ui", "workbench", `${n}.css`)), resourcePath("src", "ui", "experts", "experts.css"), resourcePath("src", "ui", "experts", "arrangement.css"), resourcePath("src", "ui", "observatory", "observatory.css"), resourcePath("src", "ui", "assurance", "assurance.css"), resourcePath("src", "ui", "inspector", "inspector.css"), resourcePath("src", "ui", "composer", "composer.css"), resourcePath("src", "ui", "changes", "changes.css")]) {
    if (existsSync(file)) cssParts.push(await Bun.file(file).text());
  }
  const appCss = FONT_CSS + cobaltCss + compositionCss + explorerCss + trajectoryCss + cssParts.join("\n");
  // #141 S6: the MobileRemote phone listener and its `/remote/*` desktop control routes are
  // retired. Phone access arrives only as ordinary Workbench browser sessions through
  // Horizon's authenticated `/workbench` proxy (operator-role); there is no WB-side phone
  // endpoint, pairing surface, or second listener on any port.

  if(options.enableScheduleEvaluation!==false)await scheduleEvaluator.start(operatorCaller.tenant);
  // T8 deployment hardening: every response carries the browser hardening headers (the Connect
  // API replies with application/json content-type, which is not CORS-safelisted, so a hostile page
  // cannot make the browser send a credentialed preflightable request that would execute; no CORS
  // headers are ever emitted). The body ceiling bounds request sizes at the socket layer; the
  // Connect protocol's own 32-level JSON depth limit bounds structure.
  const hardened = (headers: Record<string, string> = {}): Record<string, string> => ({
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    ...headers,
  });
  const server = Bun.serve<TerminalSocketData>({
    port: options.port,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    maxRequestBodySize: 64 * 1024 * 1024,
    async fetch(request) {
      const refusal = loopbackRefusal(request.headers);
      if (refusal) return new Response(refusal.reason, { status: refusal.status, headers: hardened() });
      const url = new URL(request.url);
      // Terminal stream upgrade: same-origin only (loopbackRefusal above already refused
      // non-loopback Origins), then the controller demands first-message authentication.
      if (url.pathname === "/terminal/stream") {
        const session = url.searchParams.get("session");
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket" || !session) {
          return new Response("websocket upgrade required", { status: 426, headers: hardened() });
        }
        const upgraded = server.upgrade(request, { data: { authed: false, sessionId: session, surface: "terminal" } });
        if (upgraded) return undefined;
        return new Response("upgrade failed", { status: 500, headers: hardened() });
      }
      if (url.pathname === "/browser/stream") {
        const session = url.searchParams.get("session");
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket" || !session) {
          return new Response("websocket upgrade required", { status: 426, headers: hardened() });
        }
        const upgraded = server.upgrade(request, { data: { authed: false, sessionId: session, surface: "browser" } });
        if (upgraded) return undefined;
        return new Response("upgrade failed", { status: 500, headers: hardened() });
      }
      if (url.pathname === "/health") {
        // The desktop shell's machine inputs (desktop-native-completion B5): which surface
        // spawned this boot, and the server-side state the fail-closed close guard reads.
        // Counts fold from the sessions projection; a failed read leaves them undefined and
        // the shell's guard treats absent counts as unknown — fail-closed. The watchdog's
        // liveness check only reads `ok`, so a projection hiccup never flaps the menus.
        const shell = shellKindForEnv();
        let runsInFlight: number | undefined;
        let pendingApprovals: number | undefined;
        try {
          const rows = (await runtime.service.readProjection(SYSTEM_CALLER, { name: "sessions" })).rows;
          const states = rows
            .map((row) => (typeof row.value === "object" && row.value !== null ? (row.value as { lastStatus?: unknown; waitingType?: unknown }) : undefined))
            .filter((value): value is { lastStatus?: unknown; waitingType?: unknown } => value !== undefined);
          runsInFlight = states.filter((state) => state.lastStatus === "running").length;
          pendingApprovals = states.filter((state) => state.lastStatus === "waiting" && (state.waitingType === "tool-approval" || state.waitingType === "governance-approval")).length;
        } catch {
          // unknown counts; the close guard decides fail-closed
        }
        // Standing work runs in this process too, and no session shows it. Closing stops it until the next start.
        let standingAtWork: number | undefined;
        try {
          standingAtWork = await theInstitutions().standing.atWork(operatorCaller.tenant);
        } catch {
          // unknown, as above
        }
        return Response.json(
          {
            ok: true,
            semantic: { objects: domain.projection.objects.length, digest: domain.projection.source.digest },
            execution: { posture: executionPosture, linuxContainmentConfigured: await containment.ready() },
            ...(shell ? { shell, closingStops: process.env.COGNATE_CLOSE_STOPS !== "0" } : {}),
            ...(runsInFlight !== undefined ? { runsInFlight } : {}),
            ...(pendingApprovals !== undefined ? { pendingApprovals } : {}),
            ...(standingAtWork !== undefined ? { standingAtWork } : {}),
          },
          { headers: hardened() },
        );
      }
      if (url.pathname === "/notebooks") {
        const user = await authenticate(request.headers);
        const id = url.searchParams.get("workspace");
        if (!user || user.actor.kind !== "user" || !id) return new Response(null,{status:403,headers:hardened()});
        const visible = await governedService.readProjection(user,{name:"workspaces"});
        if (!visible.rows.some(row => row.key === "record/"+id)) return new Response(null,{status:403,headers:hardened()});
        const reply = await serveNotebooks(request,runtime.store,{ tenant:user.tenant,operator:user.actor.id,scope:"workbench:"+id });
        for (const [k,v] of Object.entries(hardened())) reply.headers.set(k,v);
        return reply;
      }
      if (url.pathname === "/surfaces") {
        const user = await authenticate(request.headers);
        const reply = !user || user.actor.kind !== "user" ? new Response(null, { status: 403 }) : await serveWorkbenchSurfaces(request, runtime.store, { tenant: user.tenant, operator: user.actor.id },
          // Safe mode leaves out everything an extension brings, its look included.
          new Map((await governedService.readProjection(user, { name: "workbench" })).rows.map((r) => [r.key, r.value])), safeMode.read().safe);
        for (const [k, v] of Object.entries(hardened())) reply.headers.set(k, v);
        return reply;
      }
      if (url.pathname === "/model") {
        // DomainForge reads or projects the text it is sent. Nothing is stored and no file is opened.
        const user = await authenticate(request.headers);
        const reply = !user || user.actor.kind !== "user" ? new Response(null, { status: 403 }) : await serveModel(request);
        for (const [k, v] of Object.entries(hardened())) reply.headers.set(k, v);
        return reply;
      }
      if (url.pathname === "/artifacts") {
        const user = await authenticate(request.headers);
        // Only the operator SEA-Forge knows may ask for a change; its policy then decides. An agent has no route here.
        const reply = !user || user.actor.kind !== "user" || user.actor.id !== operatorCaller.actor.id || user.tenant !== operatorCaller.tenant ? new Response(null, { status: 403 })
          : !externalAuthority ? Response.json({ ok: false, code: "not_connected", message: "This workspace runs without SEA-Forge, so work cannot be registered here." }, { status: 409 })
          : await serveArtifacts(request, { ask: artifactCell(externalAuthority) });
        for (const [k, v] of Object.entries(hardened({ "cache-control": "no-store" }))) reply.headers.set(k, v);
        return reply;
      }
      if (url.pathname === "/claims") {
        // RealityTrace looks where the person points. The file is read as that person, through the same door as the Files tab.
        const user = await authenticate(request.headers);
        const reply = !user || user.actor.kind !== "user" ? new Response(null, { status: 403 }) : await serveClaims(request, {
          ...claimTools(), home: join(home, "claims", createHash("sha256").update(JSON.stringify([user.tenant, user.actor.id])).digest("hex").slice(0, 32)),
          read: async ({ path, rootId }) => {
            const file = (await governedService.invoke(user, { capability: "workspace.file.read", input: { workspaceId: rootId ?? "", path } }).catch((error: unknown) => { if (/not.?found|ENOENT|no such/i.test(String((error as Error)?.message))) return null; throw error; })) as { text?: string; truncated?: boolean } | null;
            if (file === null) return null;
            // Half a file cannot show that words are missing from it, and it is not a missing file either.
            if (typeof file.text !== "string" || file.truncated !== false) throw new Error("this file cannot be read whole");
            return file.text;
          },
        });
        for (const [k, v] of Object.entries(hardened({ "cache-control": "no-store" }))) reply.headers.set(k, v);
        return reply;
      }
      if (url.pathname === "/capture/read") {
        const answer = await captureRead(request, {
          authenticate: (token) => authenticateCaptureToken(governedService, SYSTEM_CALLER, token),
          read: (owner, key) => readCapture(governedService, SYSTEM_CALLER, owner, key),
        });
        return Response.json(answer.body, { status: answer.status, headers: hardened({ "cache-control": "no-store" }) });
      }
      if (url.pathname === "/disclosure/recipients" || url.pathname === "/disclosure/ask") {
        const ports = {
          authenticateUser: async (headers: Headers) => {
            const caller = await authenticate(headers);
            if (
              !caller ||
              caller.actor.kind !== "user" ||
              caller.tenant !== operatorCaller.tenant ||
              caller.actor.id !== operatorCaller.actor.id
            ) {
              return undefined;
            }
            return caller;
          },
          readRoutes: () => readStoredRoutes(governedService, SYSTEM_CALLER),
          currentProviderId: () => registry.current?.providerId,
          secrets,
          readCapture: (owner: { readonly tenant: string; readonly actorId: string }, key: Parameters<typeof readCapture>[3]) =>
            readCapture(governedService, SYSTEM_CALLER, owner, key),
          reserveRequestId: async (requestId: string): Promise<boolean> => {
            try {
              await runtime.store.commit({
                appends: [],
                records: [
                  {
                    collection: "workbench-disclosure-requests",
                    id: requestId,
                    expectedVersion: 0,
                    value: { reserved: true },
                  },
                ],
              });
              return true;
            } catch {
              return false;
            }
          },
          buildProvider,
          release,
          recordActivity: (record: Parameters<typeof recordDisclosureActivity>[2]) =>
            recordDisclosureActivity(governedService, SYSTEM_CALLER, record),
        };
        const answer = url.pathname === "/disclosure/recipients"
          ? await disclosureRecipients(request, ports)
          : await disclosureAsk(request, ports);
        return Response.json(answer.body, { status: answer.status, headers: hardened({ "cache-control": "no-store" }) });
      }
      if (url.pathname.startsWith("/cognate.v1.RuntimeService/")) {
        const handler = connectHandlersByPath.get(url.pathname);
        return handler ? handler(request) : new Response("not found", { status: 404, headers: hardened() });
      }
      // The bundle is rebuilt at every boot, so the browser must never hold one across restarts —
      // no-store keeps a stale UI (with stale handlers) from surviving a harness restart.
      if (url.pathname === "/app.js") return new Response(bundleJs, { headers: hardened({ "content-type": "text/javascript", "cache-control": "no-store" }) });
      if (url.pathname === "/astryx.css" && cssPaths[0]) return new Response(Bun.file(cssPaths[0]), { headers: hardened() });
      if (url.pathname === "/theme.css" && cssPaths[1]) return new Response(Bun.file(cssPaths[1]), { headers: hardened() });
      if (url.pathname === "/app.css") return new Response(appCss, { headers: hardened({ "content-type": "text/css", "cache-control": "no-store" }) });
      const font = url.pathname.startsWith("/fonts/") ? FONT_FILES.get(url.pathname.slice(7)) : undefined;
      if (font) return new Response(Bun.file(packaged ? resourcePath("dist", "web", "fonts", url.pathname.slice(7)) : resourcePath("node_modules", font)), { headers: hardened({ "content-type": "font/woff2", "cache-control": "public, max-age=86400" }) });
      if (url.pathname === "/") return new Response(indexHtml(publicBasePath), { headers: hardened({
        "content-type": "text/html",
        "cache-control": "no-store",
        // The document never needs anything beyond its own origin and
        // inline styles (theme + component CSS-in-JS conventions); the boot-token-bearing bundle is
        // same-origin script and nothing else may execute.
        "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      }) });
      return new Response("not found", { status: 404, headers: hardened() });
    },
    websocket: {
      open: (ws) => {
        void terminalWs.open(ws as never);
        void browserWs.open(ws as never);
      },
      message: (ws, message) => {
        const surface = (ws.data as TerminalSocketData & BrowserSocketData).surface;
        void (surface === "browser"
          ? browserWs.message(ws as never, message)
          : terminalWs.message(ws as never, message));
      },
      close: (ws) => {
        terminalWs.close(ws as never);
        browserWs.close(ws as never);
      },
    },
  });

  // #147: listening = readiness. Record boot_ready (a no-op write while quarantined) so a
  // completed boot clears the failed-boot run; a crash before this point leaves only the
  // attempt SafeModeController.boot recorded. A failed evidence write must not un-listen the
  // server: the attempt stays folded, so the failure direction is an earlier quarantine the
  // operator can clear, never a silently-ready boot.
  try {
    await safeMode.bootReady();
  } catch (error) {
    console.warn(`[cognate-workbench] safemode: boot_ready write failed (${error instanceof Error ? error.message : String(error)}); this boot stays counted as not-ready`);
  }

  // #147 slice 2 (R4): drain repair intents queued by the outer safe-mode shell while this home
  // last failed to boot. The service published long before listen (`serviceRef.current` above) and
  // Experts are seeded, so intents replay through the NORMAL governed invoke path as the operator,
  // idempotencyKey = journal entry id; secret declarations surface as needs-operator without
  // executing. Outcomes append as separate journal lines (intents immutable). A replay failure
  // never blocks boot: the outcome line records it and the next boot retries with the same key.
  try {
    // #147 slice 3: the boot-replay drain is an offline context, so its invoke is wrapped in the
    // admission gate — a non-allowlisted kind (hand-edited journal) is refused typed before any
    // capability is reached, regardless of governance mode. This wrapper exists ONLY here: the
    // normal online invoke path (`governedService.invoke` via clients/Connect) is never wrapped,
    // so online behaviour is byte-identical, governance off included (R3/R7).
    const replayInvoke = withOuterSafeModeAdmissionGate(async (kind, payload, idempotencyKey) =>
      governedService.invoke(operatorCaller, { capability: kind, input: payload as unknown as Json, idempotencyKey }));
    const replay = await replaySafeModeIntents(home, replayInvoke);
    if (replay.replayed > 0 || replay.refused > 0 || replay.needsOperator > 0 || replay.malformed > 0) {
      console.warn(`[cognate-workbench] outer safe mode: replayed ${replay.replayed} queued intent(s), refused ${replay.refused}, ${replay.needsOperator} need operator completion online, ${replay.malformed} malformed journal line(s) skipped (see ${SAFE_MODE_AUDIT_FILE} in the data home)`);
    }
  } catch (error) {
    console.warn(`[cognate-workbench] outer safe mode: journal replay failed (${error instanceof Error ? error.message : String(error)}); boot continues, queued intents retry on the next boot`);
  }

  // Last, so that a port that is taken leaves nothing of it behind.
  let cellDoor: ReturnType<typeof serveCells> | undefined;
  try { if (options.cellPort !== undefined) cellDoor = serveCells(theInstitutions().cells!, options.cellPort); } catch (error) { await server.stop(true); throw error; }
  return {
    ...(cellDoor ? { cellPort: cellDoor.port } : {}),
    url: `http://127.0.0.1:${server.port}`,
    runtime: {...runtime,service:governedService},
    executionPosture,
    /** T8: this boot's browser session token — the test seam for session-authenticated HTTP.
     *  In the real browser it never leaves the generated entry; production never logs it. */
    operatorSessionToken: operatorSession.token,
    publicBasePath,
    profileAuthorizations: () => [...profileAuthorizations],
    ...(legacyPg0Notice ? { legacyPg0Notice } : {}),
    ...(settlement ? { settlement: { settleRun: settlement.settleRun, idle: settlement.idle, sweepComplete: settlement.sweepComplete } } : {}),
    async stop() {
      clearInterval(gauntletSweepTimer);
      await caseEscalateComponentRef.whenIdle();
      unwatchMcp();
      await mcpSupervisor.shutdown();
      await terminalService.dispose();
      await browserService.dispose();
      await harnessHost.shutdown();
      await rlmSpawnPort?.dispose();
      await cellDoor?.stop();
      await scheduleEvaluator.stop();
      await institutions?.cells?.stop();
      await expertBridge.stop();
      live.stop();
      observations?.stop();
      server.stop(true);
      await runtime.close();
      // Close every SSH/SFTP connection and WSL session this process opened.
      await executionWorlds.dispose();
    },
  };
}
