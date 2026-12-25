import { recordedChoices } from "../accessRecords.ts";
import {CliModelPicker} from "./agents/CliModels.tsx";
import { useSteers, type SteerView } from "./steers.ts";
import { AccessProvider, AccessSlot, folderState, readOnlyState, useContainmentInspection, type ContainmentInspection } from "./containment/access.tsx";
import { ExecutionChoice, useExecutionChoice } from "./containment/ExecutionChoice.tsx";
import { bootToken } from "./bootToken.ts";
import { prefixedPath } from "./publicBasePath.ts";
import { CompositionWorkspace } from "@godspeedai/cognate-ui-astryx";
import { saveUnderFreeName, semanticsAt } from "@godspeedai/cognate-ui-astryx/composition";
import { Fragment, lazy, Suspense, useSyncExternalStore, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, ReactNode } from "react";
import type { Json } from "@godspeedai/cognate-events";
import { useCognate, useContinuations, useProjection } from "@godspeedai/cognate-react";
import { ComposerBar } from "./workbench/ComposerBar.tsx";
import { AssignmentChip } from "./workbench/AssignmentChip.tsx";
import { WorkbenchView, useBindableTasks } from "./workbench/Workbench.tsx";
import { ExpertsTeamsPanel } from "./experts/ExpertsTeamsPanel.tsx";
import { captureSnapshot, resolveAttention, withReferent, type FocusRef } from "../workbench/focus.ts";
import { renderMarkdown } from "./markdown.ts";
import { AmbiguousStepCard } from "./AmbiguousStepCard.tsx";
import { GovernanceApprovalCard, governanceApprovalOf, heldCalls } from "./GovernanceApprovalCard.tsx";
import { GovernancePane } from "./GovernancePane.tsx";
import { interruptedCapability, isModelGeneration } from "../capabilities/ambiguousStep.ts";
import { CognitiveFrame } from "./CognitiveFrame.tsx";
import type { TurnRecord } from "../capabilities/sessionHistory.ts";
import { ApprovalBar } from "./ApprovalBar.tsx";
import { useAnswer, type SendAnswer } from "./useAnswer.ts";
import { MessagesPane } from "./MessagesPane.tsx";
import { desktopNotices, NOTICE_NOTES, setDesktopNotices, useNotices } from "./notices.ts";
import { applyToolEvent, editsOf, runFailureMessage, settledSteps, type ToolEntry } from "../toolTimeline.ts";
import { SharedSurface } from "./SharedSurface.tsx";
import { ConversationTimeline, conversationGovernedItems, conversationHighlights, messageAnchorPosition, resolvedApprovalKeys, segmentConversationItems } from "./ConversationTimeline.tsx";
import { useOutcomeRow } from "./workbench/data.ts";
import { mergeConversationRecords, pickBasisDetail, type ConversationItem, type ConversationRecord, type ConversationRow } from "../workbench/conversationProjection.ts";
import type { SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { OutcomeFact, TaskOutcomeRow } from "../workbench/outcomeProjection.ts";
import { chooseWorkspace, useChosenWorkspace } from "./workspaceChoice.ts";
import { SshWorkspaceForm, WorldBanner, WslWorkspaceForm, useExecutionWorlds } from "./RemoteWorkspaceForm.tsx";
import { DirectoryField } from "./DirectoryField.tsx";
import { capabilityErrorMessage } from "./models/providerCatalog.ts";
import { ProvidersPane } from "./models/ProvidersPane.tsx";
import { AgentsPane } from "./agents/AgentsPane.tsx";
import { AgentChip, AgentNotice, agentLabel } from "./agents/AgentChip.tsx";
import { type UsedAgent, defaultModeFor, lastAgentChoice, useHarnessBindings, useHarnessList, type HarnessChoice, type HarnessInfo } from "./agents/useHarness.ts";
import { ModelPicker } from "./models/ModelPicker.tsx";
import { errorText } from "./workbench/data.ts";
import type { TraceRow, TraceRequest, TraceTool, TraceTurn } from "../projections/sessionTrace.ts";
import { TOOL_DEFS } from "../agents/agentCoding.ts";
import {
  DEFAULT_TOOL_RUN_CAP,
  groupToolRuns,
  summarizeToolRuns,
  toolActionLabelFor,
  toolStepKey,
  toolStepLabelFor,
  type ToolStepLike,
} from "../toolGroups.ts";
import {
  attachmentLimitNotice,
  attachmentsBlockSend,
  reducePaste,
  removeAttachment,
  revokeAll,
  type PastedImage,
} from "../attachments.ts";
import {
  enqueue,
  queueNotice,
  remove,
  shift,
  steerStatusLine,
  STEER_SENDING,
  type QueuedMessage,
} from "../steerQueue.ts";
import { isRefusal, NATIVE, returnedMessages, runOfMessage, type Outgoing } from "./outgoing.ts";
import {
  DEFAULT_WORK_DETAILS_MODE,
  WORK_DETAILS_LABELS,
  WORK_DETAILS_MODES,
  showsLiveProcessDetail,
  type WorkDetailsMode,
} from "../workDetails.ts";
import {
  AGENT_PRESETS,
  AGENT_PRESET_LABELS,
  APPEARANCE_MODES,
  LANGUAGE_CODES,
  LANGUAGE_LABELS,
  MAX_FONT_SIZE_PX,
  MIN_FONT_SIZE_PX,
  PERFORMANCE_DETAIL_LABELS,
  PERMISSION_LABELS,
  PERMISSION_MODES,
  SEND_BEHAVIOR_LABELS,
  SEND_BEHAVIORS,
  isPermissionMode,
  pluginEnabled,
  resolveGeneralSettings,
  type AgentPreset,
  type AppearanceMode,
  type GeneralSettings,
  type PermissionMode,
  type SendBehavior,
} from "../settings.ts";
import {
  ArchiveIcon,
  BotIcon,
  BranchIcon,
  ChipIcon,
  CommandIcon,
  InfoIcon,
  KeyboardIcon,
  MoonIcon,
  PaletteIcon,
  SessionIcon,
  ShieldIcon,
  SunIcon,
  UndoIcon,
  CheckIcon,
  ChevronDownIcon,
  PluginIcon,
  ChevronRightIcon,
  CodeViewIcon,
  MoreIcon,
  SearchIcon,
  SlidersIcon,
  CollapseIcon,
  CopyIcon,
  EditIcon,
  FileIcon,
  FolderIcon,
  GearIcon,
  ListViewIcon,
  LogoIcon,
  PanelRightIcon,
  PlusIcon,
  SendIcon,
  SplitViewIcon,
  StopIcon,
  TerminalIcon,
  GlobeIcon,
  TrashIcon,
  PinIcon, } from "./icons.tsx";
import {
  ARCHIVE_FILTER_LABELS,
  GROUP_BY_LABELS,
  groupSessions,
  hiddenArchiveCount,
  type ArchiveFilter,
  type GroupBy,
  type OrderBy,
  type SessionRow,
} from "../sidebarView.ts";
import {
  SHORTCUT_ACTIONS,
  chordFromKeyboardEvent,
  resolveKeypress,
  describeChord,
  effectiveChord,
  isChord,
  isDefault,
  restoreDefaults,
  validateAssignment,
} from "../shortcuts.ts";
import { copyToClipboard, downloadTextFile } from "./download.ts";
import type { PluginCatalogResult } from "../capabilities/pluginInstall.ts";
import { catalogEntry, optionalPluginEnabled, type PluginStatus, type PluginView } from "../plugins.ts";
import { diffHunk, renderFileAfterChange, renderUnifiedPatch, reviewTabKey, type EditSummary, type ReviewTab } from "../reviewPatch.ts";
import type { ShortcutOverrides } from "../shortcuts.ts";
import { resolveSessionLink } from "./sessionLink.ts";
import { HandoffList, SessionHandoffOrigin, useHandoffLink } from "./handoffs/Handoffs.tsx";
import { registerShellBridge } from "./shell/desktopBridge.ts";
import { composeTitle, highestTitleState, type TitleState } from "./titleStatus.ts";
import { CloseButton, DialogHeader } from "./shell/DialogHeader.tsx";
import { OPEN_MODAL_STACK, useModalFocus } from "./shell/useModalFocus.ts";
import { ToastProvider, useToast } from "./shell/Toast.tsx";
import { Inspector, InspectorEmpty, InspectorProvider, InspectorTab, useInspector } from "./shell/Inspector.tsx";
import { InspectorExtraTabs } from "./inspector/InspectorExtraTabs.tsx";
import { showConfigFile } from "./inspector/ConfigTab.tsx";
import { CompactNow, ContextSummaryLine, ContinueTurn, InstructionsInUse, ToolBudgetInput, useSessionContext } from "./workbench/SessionContext.tsx";
import { ChangesTab } from "./changes/ChangesTab.tsx";
// J-TERMINAL/J-BROWSER: the dock surfaces load on first open (React.lazy). Their module graph
// includes the xterm renderer and the browser panel; keeping them out of the initial chunk keeps
// every non-dock page load light — measurable in the UI E2Es under parallel load.
const TerminalPanel = lazy(() => import("./terminal/TerminalPanel.tsx").then((m) => ({ default: m.TerminalPanel })));
const BrowserPanel = lazy(() => import("./browser/BrowserPanel.tsx").then((m) => ({ default: m.BrowserPanel })));
import { ResizeHandle, clampWidth } from "./shell/ResizeHandle.tsx";
import { MenuSelect } from "./shell/MenuSelect.tsx";
import { MainHeader, type CenterView } from "./shell/MainHeader.tsx";
import { usePersonalSurfaces } from "@godspeedai/cognate-ui-astryx/personal-surfaces";
import { surfaceActions, surfaceLists, surfaceParts } from "../surfaceCatalog.ts";
import { surfaceStarters } from "./surfaceStarters.ts";
import { ComposerAssistContext, useComposerAssist, type ComposerAssistValue, type Prepared } from "./composer/ComposerAssist.tsx";
import { usePages, type Draft, type Page } from "./composer/drafts.ts";
import { unsent } from "./composer/unsent.ts";
import { FileSearch } from "./composer/FileSearch.tsx";
import { CommandPalette, type PaletteItem } from "./shell/CommandPalette.tsx";
import { Kbd, chordLabel, isApplePlatform } from "./shell/Kbd.tsx";
import { version as APP_VERSION } from "../../package.json";

interface WorkspaceRow {
  readonly id: string;
  readonly root: string;
  readonly title: string;
  /** Where the root lives (`local`, or a connected SSH/WSL world). Absent on pre-remote records. */
  readonly executionWorldId?: string;
}

// `SessionRow` now comes from `src/sidebarView.ts` (T11): the same shape plus the durable
// `archived` flag, so the sidebar's grouping/filter/order logic is shared with its unit tests.


/** A person's row carries the conversation it was written in: a retry sends there, whatever is on screen by then. */
type ChatMessage = ChatRow & ({ readonly role: "user"; readonly sessionId: string } | { readonly role: "assistant" | "system" });

interface ChatRow {
  readonly content: string;
  readonly at?: string;
  /** Durable event ids of the run this message belongs to (from history), so a `#sessions/<id>/<eventId>` link can find it. */
  readonly eventIds?: readonly string[];
  /** The run a live answer came from; history gives its event ids instead. */
  readonly runId?: string;
  /** This message's own durable position (from `session.history`'s per-message anchor): the
   *  chronology anchor for governed interleaving, independent of retained conversation records. */
  readonly position?: number;
  readonly tookMs?: number;
  readonly failed?: boolean;
  readonly cancelled?: boolean;
  /** T11 (J-H-provider-error): the terminal `turn.failed` payload — renders "This turn failed" /
   *  message / CODE (reference-behavior-matrix.md §8). */
  readonly failureCode?: string;
  readonly failureMessage?: string;
  /** Final retry count out of `MAX_MODEL_RETRIES` (5) once the turn failed — "Retried model request
   *  (k/5) · Ns" settles at this value (reference-behavior-matrix.md §8). */
  readonly retryCount?: number;
  /** The last successful `edit` tool call this turn made, if any (`10-file-change-*`). */
  readonly editSummary?: EditSummary;
  /** Every file this turn changed (last successful edit per path): feeds the "Files changed" card. */
  readonly editSummaries?: readonly EditSummary[];
  /** Step count for this turn — `useToolTimeline(activeRunId).length + 1` at finalize time (the
   *  `+1` is the model's own generation step, present even with zero tool calls or on a cancelled
   *  turn) — feeds the composer footer's "N turns M steps" counter. Critic round-2 batch A P1:
   *  counters must reflect a cancelled turn too, not stay pinned at 0. Critic round-3 P2-2: the
   *  round-2 fix used the raw tool-call count with no `+1`, so a cancelled turn with no completed
   *  tool calls still showed "0 steps" against reference's "1 steps" — reference/observations/aria/
   *  {15-completed-session,19-cancelled,09-tool-complete,12-approval-resolved-allow,
   *  13c-plan-completed}.desktop.txt confirm steps = tool-call count + 1 in every observed case
   *  (0→1, 1→2, 2→3, 3→4). */
  readonly stepCount?: number;
  /** True for the live in-progress preview bubble — suppresses the "Worked"/"Took Ns" status row,
   *  which only makes sense once the turn has actually finished (also what `CognateDriver.waitForIdle`
   *  in the parity-capture suite keys off of — a status row on a still-streaming bubble made it
   *  detect "idle" far too early for a multi-step tool turn; see `tests/drivers/cognate.ts`). */
  readonly streaming?: boolean;
  /** Snapshot of this turn's `useToolTimeline(activeRunId)` entries at finalize time — only used by
   *  the "Verbose" Work details mode (reference-behavior-matrix.md §10a: `foldCompletedTurns: false`
   *  — every step stays visible individually instead of folding behind the "Took Ns" disclosure).
   *  A reopened session gets the same steps from `session.history`. */
  readonly steps?: readonly ToolEntry[];
  /** T04: for a steering status row, the `/steer` id it describes. Promotion to "applied" matches
   *  this id against `workbench.steer.consumed`'s `ids` — the row is never located by its text,
   *  which two identical pending steers would collide on. */
  readonly steerId?: string;
}

interface PlanTodo {
  readonly content: string;
  readonly status: string;
}

interface PlanStateRow {
  readonly sessionId: string;
  readonly on: boolean;
  readonly todos: readonly PlanTodo[];
  readonly review?: { readonly status: "pending" | "approved" | "changes_requested"; readonly toolCallId: string; readonly heading: string; readonly markdown: string };
}

interface ModelConfigRow {
  readonly providerId: string;
  readonly baseURL: string;
  readonly protocol: string;
  readonly model: string;
  readonly configuredAt: string;
}

// T11 removed the `NOT_IMPLEMENTED` "disabled control" marker: every control it guarded is now
// wired to a real capability, so no surface ships a button that explains itself only via tooltip.

function useCurrentWorkspaceId(): string | undefined {
  const rows = useProjection("workspaces");
  const current = rows?.find((r) => r.key === "current");
  return typeof current?.value === "string" ? current.value : undefined;
}

function useWorkspaces(): readonly WorkspaceRow[] {
  const rows = useProjection("workspaces");
  return useMemo(
    () => (rows ?? []).filter((r) => r.key.startsWith("record/")).map((r) => r.value as unknown as WorkspaceRow),
    [rows],
  );
}

function useSessions(): readonly SessionRow[] {
  const rows = useProjection("sessions");
  return useMemo(
    () =>
      (rows ?? [])
        .filter((r) => !r.key.includes("/"))
        .map((r) => r.value as unknown as SessionRow),
    [rows],
  );
}

/** J-TASK-scope/link: the durable Task↔Session binding row for one session (`session-task-bindings`
 *  projection, written by the validated `session.task.bind` capability). Absent row = never bound
 *  (an equally valid "no task"); `taskId: null` = an explicit detach. */
export interface SessionTaskBindingRow {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly taskId: string | null;
}

function useSessionTaskBinding(sessionId: string | undefined): SessionTaskBindingRow | undefined {
  // J-TASK-scope/link: subscribe only when a session is actually open. With no session there is no
  // binding to show, and mounting the store anyway would make the client keep one more projection
  // in sync for the whole app lifetime (the already-mounted "sessions" store is reused instead —
  // the client memoizes projection stores by name, so this costs nothing extra).
  const rows = useProjection(sessionId === undefined ? "sessions" : "session-task-bindings");
  return useMemo(
    () => (sessionId ? ((rows ?? []).find((r) => r.key === sessionId)?.value as unknown as SessionTaskBindingRow | undefined) : undefined),
    [rows, sessionId],
  );
}

/** Reads the `plans` projection (`src/projections/plans.ts`) for one session — the To-dos widget,
 *  the plan review card, and the sidebar's "Plan awaiting review <title>" prefix all key off this. */
function usePlanState(sessionId: string | undefined): PlanStateRow | undefined {
  const rows = useProjection("plans");
  return useMemo(() => {
    if (!sessionId) return undefined;
    const row = rows?.find((r) => r.key === sessionId);
    return row ? (row.value as unknown as PlanStateRow) : undefined;
  }, [rows, sessionId]);
}

export interface SubagentRowView {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly title: string;
  readonly desc: string;
  readonly prompt: string;
  readonly status: "running" | "completed" | "failed";
  readonly output?: string;
}

/** The access choices recorded for a session, as this client has seen them. */
const accessState = (client: ReturnType<typeof useCognate>, sessionId: string) => client.threadSharedState(`session:${sessionId}`).get().state;

/** One write at a time, so that the second of two first choices adds to the list rather than replacing it. */
let recording: Promise<unknown> = Promise.resolve();

/** Records a choice for the session and answers its id. */
function recordAccess(client: ReturnType<typeof useCognate>, sessionId: string, mode: PermissionMode): Promise<string> {
  const id = crypto.randomUUID();
  const written = recording.catch(() => undefined).then(async () => {
    const patch = (accessState(client, sessionId) as { readonly accessChoices?: unknown } | null)?.accessChoices ? { op: "add", path: "/accessChoices/-", value: { mode, id } } : { op: "add", path: "/accessChoices", value: [{ mode, id }] };
    await client.updateThreadSharedState(`session:${sessionId}`, { patch: [patch] } as never);
    return id;
  });
  recording = written;
  return written;
}

/** J-F-delegation: this session's subagent rows (keyed `${parentRunId}/${toolCallId}` in
 *  `src/projections/subagents.ts` — fire-and-forget delegation has no single parent run to key off
 *  of, so rows are matched by their own `sessionId` field instead) — the banner's "N subagent(s)"
 *  disclosure and the "Subagent sessions" tree (reference-behavior-matrix.md §6.4,
 *  `14b-subagent-completed-panel`). */
function useSubagents(sessionId: string | undefined): readonly SubagentRowView[] {
  const rows = useProjection("subagents");
  return useMemo(() => {
    if (!sessionId) return [];
    return (rows ?? [])
      .map((r) => r.value as unknown as SubagentRowView)
      .filter((r) => r.sessionId === sessionId);
  }, [rows, sessionId]);
}

/** Session ids with a currently-pending plan review — for the sidebar's "Plan awaiting review
 *  <title>" prefix (reference-behavior-matrix.md §6.3, `13b-plan-review-prompt`'s treeitem). */
function usePlanReviewPendingSessions(): ReadonlySet<string> {
  const rows = useProjection("plans");
  return useMemo(() => {
    const set = new Set<string>();
    for (const row of rows ?? []) {
      const value = row.value as unknown as PlanStateRow;
      if (value?.review?.status === "pending") set.add(row.key);
    }
    return set;
  }, [rows]);
}

function useModelConfig(): ModelConfigRow | undefined {
  const rows = useProjection("model-config");
  const current = rows?.find((r) => r.key === "current");
  return current ? (current.value as unknown as ModelConfigRow) : undefined;
}

/** Settings -> General inventory (usage pass U2, reference-behavior-matrix.md §11): the current
 *  values of every General setting, folded from durable `settings.changed` events (the `settings`
 *  projection's single "current" row) with per-field defaults for a fresh home — same durability
 *  as every other setting in this app (model-config, onboarding), so each survives both a reload
 *  and a full runtime restart. The legacy `localStorage["cognate.theme"]` value seeds `appearance`
 *  only until the first explicit choice (theme persistence moved into this durable row this
 *  tranche, matching the reference's persisted Appearance). */
function useGeneralSettings(): GeneralSettings {
  const rows = useProjection("settings");
  const current = rows?.find((r) => r.key === "current");
  return useMemo(() => {
    let legacyAppearance: string | undefined;
    try {
      legacyAppearance = localStorage.getItem("cognate.theme") ?? undefined;
    } catch {
      legacyAppearance = undefined;
    }
    return resolveGeneralSettings(current?.value, legacyAppearance);
  }, [current]);
}

/** Usage pass U7: the durable RealityTrace plugin state and its toggle. The state folds from
 *  `settings.changed` events (`plugins` map, per-key merge) so it survives a reload AND a full
 *  runtime restart; the toggle invokes `settings.changePlugin`, whose only side effect is the
 *  durable event — the observation drain gate reads the same fold per cycle (server.ts). */
function useRealityTracePlugin(): { readonly enabled: boolean; readonly toggle: (enabled: boolean) => Promise<void> } {
  const client = useCognate();
  const rows = useProjection("settings");
  const current = rows?.find((r) => r.key === "current");
  // The row value is the WHOLE settings record — the plugin map lives in its `plugins` field.
  const plugins = (current?.value as { plugins?: Record<string, boolean> } | undefined)?.plugins;
  const enabled = pluginEnabled(plugins, "realitytrace");
  const toggle = useCallback(
    async (next: boolean) => {
      try {
        await client.invoke("settings.changePlugin", { plugins: { realitytrace: next } } as never);
      } catch (error) {
        console.error("settings: settings.changePlugin failed", error);
      }
    },
    [client],
  );
  return { enabled, toggle };
}

/** Resolves the durable `appearance` setting ("light"/"dark"/"system") to the concrete theme the
 *  shell renders with, following the OS color scheme live while "system" is selected (usage pass
 *  U2 — "System" is the new third Appearance option; default per reference §11). */
function useTheme(appearance: AppearanceMode): string {
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)").matches : false,
  );
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const theme = appearance === "system" ? (systemDark ? "dark" : "light") : appearance;
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);
  return theme;
}

/** "just now" / "2m" / "3h" / "5d" — same rough granularity as the reference's session-tree
 * relative-time suffix (see reference/observations/aria/15-completed-session.desktop.txt: a
 * session row name ends in a relative-time word like "now"). */
function relativeTime(iso: string, nowMs: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const diffSec = Math.max(0, Math.round((nowMs - then) / 1000));
  if (diffSec < 45) return "now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHour = Math.round(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h`;
  const diffDay = Math.round(diffHour / 24);
  return `${diffDay}d`;
}

// The sidebar's search/order/group/archive logic now lives in `src/sidebarView.ts` (T11), imported
// above and unit-tested in test/workbench-sidebar-view.test.ts.

/** One sidebar session row (usage pass U3 refactor of the former inline map — shared by the
 *  workspace-tree grouping and the "In one list" grouping).
 *
 *  T11 (J-SESSION-archive): the row gained an archive/restore toggle. It is a sibling of the
 *  row's own open button rather than nested inside it (a button may not contain a button), with
 *  `role="treeitem"` lifted onto the wrapper — the same shape the workspace rows already use. */
export function SessionRowButton({
  session,
  active,
  planPending,
  harnessLabel,
  onOpen,
  onToggleArchive,
  onRename,
  onCopyPath,
  onFork,
  onTogglePin,
}: {
  readonly session: SessionRow;
  readonly active: boolean;
  readonly planPending: boolean;
  /** The external agent CLI this session is bound to, when it is not the native agent. */
  readonly harnessLabel?: string | undefined;
  readonly onOpen: () => void;
  readonly onToggleArchive: () => void;
  /** Opens the rename dialog (J-SESSION-rename). Omitted: the menu simply has no Rename. */
  readonly onRename?: () => void;
  /** Copies the workspace folder path (client-only). Omitted: no Copy workspace path item. */
  readonly onCopyPath?: () => void;
  readonly onFork?: () => void;
  /** Toggles the durable pin (F1, J-SESSION-pin). Omitted: no Pin item. */
  readonly onTogglePin?: () => void;
}) {
  const archived = session.archived === true;
  const pinned = session.pinned === true;
  const label = session.title || "New Session";
  // A waiting run is labelled by what it is blocked on: an interrupted step needs operator
  // reconciliation (never an approval); other known non-approval waits name their type.
  const waiting = session.lastStatus === "waiting" && !planPending;
  const needsReconciliation = waiting && session.waitingType === "ambiguous-invocation";
  // A SEA-Forge escalation is an approval, decided by the external authority (P02).
  const otherWait = waiting && !needsReconciliation && session.waitingType && session.waitingType !== "tool-approval" && session.waitingType !== "governance-approval" ? session.waitingType : undefined;
  const status = needsReconciliation || waiting ? "waiting" : session.lastStatus === "running" ? "running" : session.lastStatus === "failed" ? "failed" : undefined;
  const statusLabel = status === "running" ? "Running" : status === "failed" ? "Last run failed" : status === "waiting" ? "Needs you" : undefined;
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [menuOpen]);
  return (
    <div role="treeitem" aria-selected={active} className={`${active ? "session-row-wrap active" : "session-row-wrap"}${menuOpen ? " menu-open" : ""}`}>
      <button type="button" className="session-row" onClick={onOpen} title={session.title}>
        <span className={`session-status-dot${status ? ` is-${status}` : ""}`} aria-hidden="true" title={statusLabel} />
        <span className="session-row-title">
          {/* D-24: the wait/reconcile prefixes duplicated the row's own badge and made the
           *  title truncate mid-name; the badge + status dot + tooltip carry the signal. */}
          {planPending ? "Plan awaiting review " : ""}
          {label}
          {archived ? " (archived)" : ""}
        </span>
        {harnessLabel && (
          <span className="session-agent-tag" title={`Runs ${harnessLabel}`} aria-label={`Agent: ${harnessLabel}`}>
            <TerminalIcon aria-hidden="true" />
          </span>
        )}
        {needsReconciliation && (
          <span className="approval-badge" title="Needs reconciliation">
            <span className="approval-badge-dot" aria-hidden="true" />
            Reconcile
          </span>
        )}
        {waiting && !needsReconciliation && (
          <span className="approval-badge" title={otherWait ? `Waiting: ${otherWait}` : "Waiting for approval"}>
            <span className="approval-badge-dot" aria-hidden="true" />
            {otherWait ? "Waiting" : "Approval"}
          </span>
        )}
        {status === "running" && <span className="sr-only">Running</span>}
        {status === "failed" && <span className="sr-only">Last run failed</span>}
        {pinned && <span className="session-pin-tag" title="Pinned to the top" aria-label="Pinned"><PinIcon aria-hidden="true" /></span>}
        <span className="session-row-time">{relativeTime(session.updatedAt)}</span>
      </button>
      <div className="session-row-menu-wrap" ref={menuRef}>
        <button
          type="button"
          className="icon-btn session-row-more"
          aria-label={`Session actions for ${label}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title="Session actions"
          onClick={() => setMenuOpen((v) => !v)}
        >
          <MoreIcon />
        </button>
        {menuOpen && (
          <div role="menu" className="workspace-actions-menu session-row-menu">
            {onTogglePin && (
              <button
                type="button"
                role="menuitem"
                aria-label={pinned ? `Unpin ${label}` : `Pin ${label} to the top`}
                onClick={() => {
                  setMenuOpen(false);
                  onTogglePin();
                }}
              >
                {pinned ? <UndoIcon /> : <PinIcon />}
                {pinned ? "Unpin" : "Pin to top"}
              </button>
            )}
            {onRename && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onRename();
                }}
              >
                <EditIcon />
                Rename
              </button>
            )}
            {onFork && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onFork();
                }}
              >
                <BranchIcon />
                Fork
              </button>
            )}
            {onCopyPath && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onCopyPath();
                }}
              >
                <CopyIcon />
                Copy workspace path
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              aria-label={archived ? `Restore ${label} from the archive` : `Archive ${label}`}
              onClick={() => {
                setMenuOpen(false);
                onToggleArchive();
              }}
            >
              {archived ? <UndoIcon /> : <ArchiveIcon />}
              {archived ? "Restore from archive" : "Archive"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// The modal focus trap / Escape stack lives in ./shell/useModalFocus.ts (shared with the palette).

/** Shown on the empty states while no model is configured: one clear way forward. */
function ConnectModelNotice({ onConnect }: { readonly onConnect: () => void }) {
  return (
    <div className="connect-model-notice" role="status">
      <div>
        <strong>No model provider connected</strong>
        <span>Connect one to start a conversation.</span>
      </div>
      <button type="button" className="pw-primary" onClick={onConnect}>
        Connect a model provider
      </button>
    </div>
  );
}

/** A refused `workspace.select` in plain words: no capability name, no JSON envelope. */
function workspaceErrorText(err: unknown): string {
  const text = capabilityErrorMessage(err).replace(/^workspace\.select:\s*/, "");
  const missing = /^not a directory in world \w+:\s*(.+)$/.exec(text);
  if (missing) return `There is no folder at ${missing[1]}. Check the path, or pick one from the suggestions.`;
  return text;
}

function WorkspaceChooser({ onConnectModel }: { readonly onConnectModel?: () => void }) {
  const client = useCognate();
  const invoke = useWorkspaceInvoke();
  const choice = useExecutionChoice(invoke);
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const submit = useCallback(async () => {
    setBusy(true);
    setError(undefined);
    try {
      await selectWorkspaceForExecution(invoke, path, choice.mode, choice.inspection);
      setPath("");
    } catch (err) {
      setError(workspaceErrorText(err));
    } finally {
      setBusy(false);
    }
  }, [choice.inspection, choice.mode, invoke, path]);

  return (
    <div className="workspace-chooser">
      <div className="workspace-chooser-card">
        {onConnectModel && <ConnectModelNotice onConnect={onConnectModel} />}
        <div className="workspace-chooser-intro">
          <h1 className="workspace-chooser-title">Choose a folder to work in</h1>
          <p className="workspace-chooser-hint">Cognate runs sessions inside a folder on this computer. Pick the project you want to work on; you can add more later.</p>
        </div>
        {/* J-WS-directory-discovery: the same accessible folder type-ahead the Add-workspace
            dialog uses — the first-run chooser and the dialog share one picker, not two flows. */}
        <DirectoryField
          worldId="local"
          label="Workspace directory path"
          placeholder="/path/to/project"
          value={path}
          onChange={setPath}
          invoke={invoke}
          onSubmit={() => {
            if (path.trim() && !busy && choice.known) void submit();
          }}
          hint="Type a folder path — matching folders appear as you type."
        />
        <ExecutionChoice invoke={invoke} choice={choice} />
        <button type="button" disabled={busy || !choice.known || path.trim().length === 0} onClick={submit}>
          Choose workspace
        </button>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

/** The Full-access confirmation dialog (usage pass U2, checkpoint 22f): selecting "Full access"
 *  from the Permission menu opens it — heading, a Close control, a risk paragraph, an
 *  "I understand…" checkbox, and Cancel / "Enable Full access" with the confirm button disabled
 *  until the checkbox is checked. Same structure as the reference's dialog; the paragraph's
 *  wording is Cognate's own (the copy rule bars DeepSeek text verbatim). While it is open, the
 *  Permission control renders disabled (same checkpoint). */
function FullAccessConfirmDialog({
  onConfirm,
  onCancel,
}: {
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const [ack, setAck] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onCancel);
  return (
    <div className="modal-backdrop modal-backdrop-stacked">
      <div
        className="modal full-access-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="full-access-heading"
        tabIndex={-1}
        ref={dialogRef}
      >
        <DialogHeader title="Enable Full access?" titleId="full-access-heading" closeLabel="full access confirmation" onClose={onCancel} />
        <p>
          Full access lets new sessions act without the usual confirmation steps, including
          sensitive operations, file changes, and external commands. Only turn it on for tasks
          where you already trust what the agent will do.
        </p>
        <label className="full-access-ack">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.currentTarget.checked)} />
          I understand the risks and want to continue
        </label>
        <div className="modal-actions">
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn-primary" disabled={!ack} onClick={onConfirm}>
            Enable Full access
          </button>
        </div>
      </div>
    </div>
  );
}

/** This app's REAL keyboard actions and fixed bindings (usage pass U2, checkpoint 22d) — the
 *  Keyboard shortcuts dialog's data. The editable action list itself lives in `src/shortcuts.ts`
 *  (T11) so the dialog, the conflict rules and their unit tests share one source of truth; this
 *  module keeps only the read-only regions that are UI presentation. */
const SHORTCUT_FIXED_REGIONS: readonly { readonly region: string; readonly rows: readonly { readonly label: string; readonly keys: string }[] }[] = [
  {
    region: "Message input",
    rows: [
      { label: "Send message", keys: "Enter" },
      { label: "New line", keys: "Shift Enter" },
    ],
  },
  {
    region: "Menus and dialogs",
    rows: [
      { label: "Close menu or top dialog", keys: "Esc" },
      { label: "Move menu selection", keys: "↑ ↓" },
      { label: "Select menu item", keys: "Enter" },
    ],
  },
  {
    region: "Approval area",
    rows: [
      { label: "Allow once", keys: "Enter" },
      { label: "Reject", keys: "Esc" },
    ],
  },
];

/** Settings -> Keyboard shortcuts (formerly the stacked `dialog "Keyboard shortcuts"`; now a section
 *  of the Settings page, reached by Ctrl+/ too) (usage pass U2, checkpoint 22d; made real in T11): a searchable
 *  list of this app's real actions/bindings grouped "Application" (editable) / "Message input" /
 *  "Menus and dialogs" / "Approval area", plus a contentinfo "Restore all defaults".
 *
 *  Editing reads the DURABLE overrides from the `settings` projection (survives reload and restart)
 *  and writes them through `settings.changeShortcuts`, so the dialog and the global key listener
 *  always agree. Capture happens in the capture phase on `window` so neither the dialog's own
 *  Escape handling nor the global shortcut listener can fire while a chord is being typed. */
export function ShortcutsPanel({
  overrides,
  onChangeShortcuts,
}: {
  /** Durable per-action overrides from the `settings` projection. */
  readonly overrides: ShortcutOverrides;
  /** Writes one whole-value shortcut patch through `settings.changeShortcuts`. */
  readonly onChangeShortcuts: (shortcuts: ShortcutOverrides) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [capture, setCapture] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const cancelEditing = useCallback(() => {
    setEditingId(undefined);
    setCapture(undefined);
    setError(undefined);
  }, []);

  const commit = useCallback(
    async (chord: string) => {
      if (editingId === undefined) return;
      const decision = validateAssignment(editingId, chord, overrides);
      if (!decision.ok) {
        setError(decision.reason);
        return;
      }
      setSaving(true);
      try {
        await onChangeShortcuts({ [editingId]: chord });
        cancelEditing();
      } catch (err) {
        setError(workspaceErrorText(err));
      } finally {
        setSaving(false);
      }
    },
    [editingId, overrides, onChangeShortcuts, cancelEditing],
  );

  const restore = useCallback(async () => {
    setSaving(true);
    setError(undefined);
    try {
      await onChangeShortcuts(restoreDefaults());
      cancelEditing();
    } catch (err) {
      setError(workspaceErrorText(err));
    } finally {
      setSaving(false);
    }
  }, [onChangeShortcuts, cancelEditing]);

  // Chord capture: window + capture phase so this handler runs before every other keydown listener
  // in the app, and `stopImmediatePropagation` keeps them all from acting on the same keystroke.
  useEffect(() => {
    if (editingId === undefined) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        cancelEditing();
        return;
      }
      if (e.key === "Enter" && capture !== undefined && isChord(capture)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        void commit(capture);
        return;
      }
      const chord = chordFromKeyboardEvent(e);
      if (!chord) {
        // Modifier-only presses (Ctrl, Shift…) are on the way to a chord — swallow them silently.
        if (e.key === "Control" || e.key === "Shift" || e.key === "Alt" || e.key === "Meta") {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      setCapture(chord);
      setError(undefined);
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [editingId, capture, cancelEditing, commit]);

  const q = query.trim().toLowerCase();
  const matches = (...texts: readonly string[]) => q.length === 0 || texts.some((t) => t.toLowerCase().includes(q));
  const actions = SHORTCUT_ACTIONS.filter((a) => matches(a.label, describeChord(effectiveChord(a.id, overrides))));
  const regions = SHORTCUT_FIXED_REGIONS.map((g) => ({
    ...g,
    rows: g.rows.filter((r) => matches(r.label, r.keys)),
  })).filter((g) => g.rows.length > 0);
  const atDefaults = isDefault(overrides);
  return (
    <div className="shortcuts-panel">
      <div className="shortcuts-panel-inner">
        <div role="search" aria-label="Search shortcuts" className="shortcuts-search">
          <input type="search" aria-label="Search shortcuts" placeholder="Search shortcuts" value={query} onChange={(e) => setQuery(e.currentTarget.value)} />
        </div>
        <div className="shortcuts-body">
          {actions.length > 0 && (
            <div role="region" aria-label="Application" className="shortcuts-region">
              <h3>Application</h3>
              <ul>
                {actions.map((a) => {
                  const editing = editingId === a.id;
                  const current = effectiveChord(a.id, overrides);
                  return (
                    <li key={a.id}>
                      <span className="shortcuts-row-text">{a.label}</span>
                      {editing ? (
                        <span className="shortcuts-capture">
                          <span className="shortcuts-capture-hint">
                            {capture === undefined ? "Press keys…" : describeChord(capture)}
                          </span>
                          <button type="button" className="shortcuts-edit-btn" onClick={cancelEditing}>
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <>
                          {current ? (
                            <>
                              <Kbd chord={current} />
                              <span className="sr-only">{describeChord(current)}</span>
                            </>
                          ) : (
                            <span className="shortcuts-unbound">No shortcut</span>
                          )}
                          <button
                            type="button"
                            className="shortcuts-edit-btn"
                            aria-label={`Edit shortcut for ${a.label}`}
                            disabled={saving}
                            onClick={() => {
                              setEditingId(a.id);
                              setCapture(undefined);
                              setError(undefined);
                            }}
                          >
                            Edit
                          </button>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
              {editingId !== undefined && (
                <p role="status" className="shortcuts-capture-status">
                  Press the key combination you want, then Enter to save. Escape cancels.
                </p>
              )}
            </div>
          )}
          {regions.map((g) => (
            <div key={g.region} role="region" aria-label={g.region} className="shortcuts-region">
              <h3>{g.region}</h3>
              <ul>
                {g.rows.map((r) => (
                  <li key={r.label}>
                    <span className="shortcuts-row-text">{r.label}</span>
                    <Kbd chord={r.keys.split(" ").join("+")} />
                    <span className="sr-only">{r.keys}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {actions.length === 0 && regions.length === 0 && (
            <p className="empty-state small">No shortcuts match “{query}”.</p>
          )}
        </div>
        {error && (
          <p role="alert" className="form-error shortcuts-error">
            {error}
          </p>
        )}
        <div className="shortcuts-footer" role="contentinfo">
          <button type="button" disabled={atDefaults || saving} onClick={() => void restore()}>
            {atDefaults ? "Defaults in use" : "Restore all defaults"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** One select control of the General pane, drawn with the shell's own menu (MenuSelect) so it matches
 *  the rest of the app in both themes and is fully keyboard operable. */
function SettingMenu<T extends string>({
  value,
  options,
  onPick,
  disabled,
  ariaLabel,
}: {
  readonly value: T;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly onPick: (value: T) => void;
  readonly disabled?: boolean;
  readonly ariaLabel: string;
}) {
  return <MenuSelect variant="field" placement="down" ariaLabel={ariaLabel} value={value} options={options} onPick={onPick} {...(disabled === undefined ? {} : { disabled })} />;
}

/** One row of a settings card: label + description on the left, the control on the right. */
function SettingRow({ label, description, children }: { readonly label: string; readonly description?: string; readonly children: React.ReactNode }) {
  return (
    <div className="settings-row" role="group" aria-label={label}>
      <div className="settings-row-text">
        <div className="settings-row-label">{label}</div>
        {description && <div className="settings-row-desc">{description}</div>}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}

/** This app's own version string, shown in the General pane footer (reference shows its own
 *  "Current version" line). Kept in lockstep with package.json's version by hand. */

/** Usage pass U4 (reference-behavior-matrix.md §14–15): this app's OWN plugin inventory — the
 *  honest equivalent of the reference's "Built-in plugins" inspector. Session plugins are the
 *  model-facing tools an agent preset composes (`agentCoding.ts`'s PRESET_TOOLS is the source of
 *  truth); global plugins are the always-on capabilities every session shares. Nothing here is
 *  copied from the reference's plugin list. */
const SESSION_PLUGIN_CATALOG: readonly {
  readonly id: string;
  readonly tool: string;
  readonly name: string;
  readonly description: string;
  readonly presets: readonly AgentPreset[];
}[] = [
  { id: "tool-read", tool: "read", name: "File read", description: "Reads a file's contents from the session workspace.", presets: ["standard", "ptc"] },
  { id: "tool-surface", tool: "propose_surface", name: "Surfaces", description: "Lets the agent offer a change to this interface. You try it before it is kept.", presets: ["standard", "ptc"] },
  { id: "tool-edit", tool: "edit", name: "File edit", description: "Exact-string replacement with a read-before-edit guard.", presets: ["standard", "ptc"] },
  { id: "tool-bash", tool: "bash", name: "Terminal", description: "Runs shell commands in the workspace as a subprocess.", presets: ["standard", "ptc", "minimal"] },
  { id: "tool-todo", tool: "todo_write", name: "To-dos", description: "The to-do list behind the To-dos widget and plan mode.", presets: ["standard", "ptc"] },
  { id: "tool-exit-plan", tool: "exit_plan_mode", name: "Plan review", description: "Presents a plan for approval and leaves plan mode on approval.", presets: ["standard", "ptc"] },
  { id: "tool-subagent", tool: "subagent", name: "Subagents", description: "Fire-and-forget delegation to durable child agent runs.", presets: ["standard", "ptc"] },
  { id: "tool-run-code", tool: "run_code", name: "Run code", description: "Privileged code execution; sandbox escalations gate on human approval.", presets: ["ptc"] },
];

const GLOBAL_PLUGIN_CATALOG: readonly { readonly id: string; readonly name: string; readonly description: string; readonly enabled: boolean }[] = [
  { id: "model-provider", name: "Model provider", description: "OpenAI-compatible provider hot-swap backed by write-only secrets.", enabled: true },
  { id: "session-history", name: "Session history", description: "Folds prior runs' durable events into the model context each turn.", enabled: true },
  { id: "workspaces", name: "Workspaces", description: "Path-contained workspace scoping for every tool call.", enabled: true },
  { id: "approvals", name: "Approvals", description: "Policy gate + durable continuations for privileged escalations.", enabled: true },
  { id: "preferences", name: "Preferences", description: "Durable Settings → General state, folded from events.", enabled: true },
  { id: "realitytrace", name: "RealityTrace observations", description: "Optional observation adapter delivering run events to an SXR evidence ledger.", enabled: false },
];

const PRESET_DETAILS: Readonly<Record<AgentPreset, string>> = {
  standard: "The everyday catalog: file read and edit, the terminal, to-dos, plan review, and subagents. Privileged code execution (run_code) is not part of this preset, so a model call for it fails closed.",
  ptc: "Everything in Standard mode plus privileged code execution (run_code) — suited to tasks that call tools in batches and then filter, organize, or summarize the results.",
  minimal: "The agent works using only the terminal tool. Useful for testing and comparing its baseline behavior without the rest of the catalog.",
};

/** Settings → Built-in plugins (§14, checkpoints 25*): an inspect-only view of this deployment's
 *  plugins — Session plugins composed per agent preset (with the preset-inspect dropdown), Global
 *  plugins shared by everything. Search filters both. Read-only by design this pass (no
 *  enable/disable toggles of real capabilities — docs/known-gaps.md). */
function BuiltInPluginsPane({ settings }: { readonly settings: GeneralSettings }) {
  // Usage pass U7: the RealityTrace row reads its durable state and toggles for real; the other
  // rows stay informational (docs/known-gaps.md).
  const realitytrace = useRealityTracePlugin();
  const [inspect, setInspect] = useState<AgentPreset>(settings.preset);
  const [sessionOpen, setSessionOpen] = useState(true);
  const [globalOpen, setGlobalOpen] = useState(false);
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const matches = (...texts: readonly string[]) => q.length === 0 || texts.some((t) => t.toLowerCase().includes(q));
  const sessionRows = SESSION_PLUGIN_CATALOG.filter((p) => matches(p.name, p.id, p.description));
  const globalRows = GLOBAL_PLUGIN_CATALOG.filter((p) => matches(p.name, p.id, p.description));
  return (
    <>
      <input
        type="search"
        aria-label="Search plugins"
        placeholder="Search plugins"
        value={query}
        onChange={(e) => setQuery(e.currentTarget.value)}
        className="plugins-search"
      />
      <button type="button" className="disclosure-btn" aria-expanded={sessionOpen} onClick={() => setSessionOpen((v) => !v)}>
        Session plugins
      </button>
      {sessionOpen && (
        <>
          <SettingMenu
            ariaLabel="Choose the agent preset to inspect"
            value={inspect}
            options={AGENT_PRESETS.map((p) => ({ value: p, label: AGENT_PRESET_LABELS[p] }))}
            onPick={setInspect}
          />
          <p className="settings-description">
            Composed per session by agent presets · {SESSION_PLUGIN_CATALOG.filter((p) => p.presets.includes(inspect)).length} plugins
          </p>
          <ul className="plugins-list" aria-label="Session plugins">
            {sessionRows.map((p) => {
              const enabled = p.presets.includes(inspect);
              return (
                <li key={p.id}>
                  <div className="plugin-row">
                    <div className="plugin-row-text">
                      <strong>{p.name}</strong> <span className={enabled ? "plugin-state" : "plugin-state off"}>{enabled ? "Enabled" : "Disabled"}</span>
                      <span className="plugin-description">{p.description}</span>
                      <code>{p.id}</code>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      <button type="button" className="disclosure-btn" aria-expanded={globalOpen} onClick={() => setGlobalOpen((v) => !v)}>
        Global plugins
      </button>
      {globalOpen && (
        <>
          <p className="settings-description">Shared by the system and every session · {GLOBAL_PLUGIN_CATALOG.length} plugins</p>
          <ul className="plugins-list" aria-label="Global plugins">
            {globalRows.map((p) => {
              const enabled = p.id === "realitytrace" ? realitytrace.enabled : p.enabled;
              return (
              <li key={p.id}>
                <div className="plugin-row">
                  <div className="plugin-row-text">
                    <strong>{p.name}</strong> <span className={enabled ? "plugin-state" : "plugin-state off"}>{enabled ? "Enabled" : "Disabled"}</span>
                    <span className="plugin-description">{p.description}</span>
                    <code>{p.id}</code>
                  </div>
                  {p.id === "realitytrace" && (
                    <div className="plugin-row-actions">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={realitytrace.enabled}
                        aria-label={`Enable ${p.name}`}
                        onClick={() => void realitytrace.toggle(!realitytrace.enabled)}
                        title={realitytrace.enabled ? "Delivering run events to the SXR evidence ledger" : "Deliver run events to the SXR evidence ledger"}
                        className="settings-switch"
                      />
                    </div>
                  )}
                </div>
              </li>
              );
            })}
          </ul>
        </>
      )}
    </>
  );
}

/** Settings → Agent presets (§15, checkpoints 26*): preset cards for this app's three presets —
 *  "Set as new task default" (durable via settings.changePreset), "Mode details" and "View
 *  configuration" dialogs (this app's own copy/composition, not the reference's YAML). The
 *  reference's Creator mode is out of scope (docs/known-gaps.md). */
function AgentPresetsPane({ settings }: { readonly settings: GeneralSettings }) {
  const client = useCognate();
  const [detailsFor, setDetailsFor] = useState<AgentPreset | undefined>(undefined);
  const [configFor, setConfigFor] = useState<AgentPreset | undefined>(undefined);
  return (
    <>
      <ul className="plugins-list" aria-label="Agent presets">
        {AGENT_PRESETS.map((preset) => {
          const isDefault = settings.preset === preset;
          return (
            <li key={preset}>
              <div className="plugin-row preset-card">
                <div className="plugin-row-text">
                  <strong>{AGENT_PRESET_LABELS[preset]}</strong>{" "}
                  <span className="plugin-state">{isDefault ? "New task default" : "Built-in"}</span>
                  <span className="plugin-description">{PRESET_DETAILS[preset]}</span>
                  <code>{preset}</code>
                </div>
                <div className="plugin-row-actions">
                  {isDefault ? (
                    <button type="button" disabled>
                      New task default
                    </button>
                  ) : (
                    <button
                      type="button"
                      aria-label={`Set as new task default: ${AGENT_PRESET_LABELS[preset]}`}
                      onClick={() => void client.invoke("settings.changePreset", { preset } as never).catch((e) => console.error("settings.changePreset failed", e))}
                    >
                      Set as new task default
                    </button>
                  )}
                  <button type="button" aria-label={`Mode details: ${AGENT_PRESET_LABELS[preset]}`} onClick={() => setDetailsFor(preset)}>
                    Mode details
                  </button>
                  <button type="button" aria-label={`View configuration: ${AGENT_PRESET_LABELS[preset]}`} onClick={() => setConfigFor(preset)}>
                    View configuration
                  </button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      {detailsFor && (
        <div className="modal-backdrop modal-backdrop-stacked">
          <div className="modal workspace-dialog" role="dialog" aria-modal="true" aria-labelledby="preset-details-heading" tabIndex={-1}>
            <DialogHeader title={AGENT_PRESET_LABELS[detailsFor]} titleId="preset-details-heading" closeLabel="preset details" onClose={() => setDetailsFor(undefined)} />
            <p>{PRESET_DETAILS[detailsFor]}</p>
            <div className="modal-actions">
              <button type="button" onClick={() => setDetailsFor(undefined)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
      {configFor && (
        <div className="modal-backdrop modal-backdrop-stacked">
          <div className="modal workspace-dialog" role="dialog" aria-modal="true" aria-labelledby="preset-config-heading" tabIndex={-1}>
            <DialogHeader title={`View configuration · ${AGENT_PRESET_LABELS[configFor]}`} titleId="preset-config-heading" closeLabel="preset configuration" onClose={() => setConfigFor(undefined)} />
            <p className="settings-description">The tools this preset registers for the agent's model calls:</p>
            <ul className="plugins-list">
              {SESSION_PLUGIN_CATALOG.filter((p) => p.presets.includes(configFor)).map((p) => (
                <li key={p.id}>
                  <code>{p.tool}</code> — {p.name}: {p.description}
                </li>
              ))}
            </ul>
            <div className="modal-actions">
              <button type="button" onClick={() => setConfigFor(undefined)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** The Settings → General pane (usage pass U2, reference-behavior-matrix.md §11, checkpoints 22*):
 *  the full inventory — Permission (with the Full-access confirmation dialog), Language,
 *  Appearance (Light/Dark/System), Font size (1px stepper, floor 12), Work details, Performance &
 *  usage, Coding Tools, Keyboard shortcuts, Send behavior while busy, and a current-version
 *  footer. Every control writes through its own durable `settings.change*` capability; the
 *  `settings` projection round trip re-renders the pane with the new value. */
function useSettingsChange() {
  const client = useCognate();
  const toast = useToast();
  return useCallback(
    async (capability: string, field: string, value: unknown) => {
      try {
        await client.invoke(capability, { [field]: value } as never);
        toast.show("Settings saved");
      } catch (error) {
        console.error(`settings: ${capability} failed`, error);
        toast.show("Could not save that setting");
      }
    },
    [client, toast],
  );
}

function DesktopNoticesRow() {
  const [deskNotices, setDeskNotices] = useState(desktopNotices);
  return (
    <SettingRow label="Desktop notifications" description={NOTICE_NOTES[deskNotices]}>
      <button
        type="button"
        role="switch"
        aria-checked={deskNotices === "on"}
        aria-label="Desktop notifications"
        disabled={deskNotices === "blocked" || deskNotices === "unsupported"}
        className="settings-switch"
        onClick={() => void setDesktopNotices(deskNotices !== "on").then(setDeskNotices)}
      />
    </SettingRow>
  );
}

function GeneralPane({
  settings,
  fullAccessConfirm,
  setFullAccessConfirm,
}: {
  readonly settings: GeneralSettings;
  readonly fullAccessConfirm: boolean;
  readonly setFullAccessConfirm: (open: boolean) => void;
}) {
  const change = useSettingsChange();
  return (
    <div className="settings-card">
      <SettingRow label="Permission" description="Default permission mode for new sessions">
        <SettingMenu
          ariaLabel="Permission mode for new sessions"
          value={settings.permission}
          disabled={fullAccessConfirm}
          options={PERMISSION_MODES.map((m) => ({ value: m, label: PERMISSION_LABELS[m] }))}
          onPick={(m) => {
            // Checkpoint 22f: "Full access" never commits directly — it opens the confirmation
            // dialog, whose checked-state "Enable Full access" button commits.
            if (m === "full-access") setFullAccessConfirm(true);
            else void change("settings.changePermission", "permission", m);
          }}
        />
      </SettingRow>
      <SettingRow label="Language">
        <SettingMenu
          ariaLabel="Language"
          value={settings.language}
          options={LANGUAGE_CODES.map((l) => ({ value: l, label: LANGUAGE_LABELS[l] }))}
          onPick={(l) => void change("settings.changeLanguage", "language", l)}
        />
      </SettingRow>
      <SettingRow label="Work details" description="How much detail to show for tool calls">
        <SettingMenu
          ariaLabel="Work details"
          value={settings.workDetails}
          options={WORK_DETAILS_MODES.map((m) => ({ value: m, label: WORK_DETAILS_LABELS[m] }))}
          onPick={(m) => void change("settings.changeWorkDetails", "workDetails", m)}
        />
      </SettingRow>
      <SettingRow label="Performance & usage" description="How much performance and usage information to show">
        <SettingMenu
          ariaLabel="Performance and usage detail"
          value={settings.performanceDetail}
          options={(["compact", "detailed"] as const).map((m) => ({ value: m, label: PERFORMANCE_DETAIL_LABELS[m] }))}
          onPick={(m) => void change("settings.changePerformanceDetail", "performanceDetail", m)}
        />
      </SettingRow>
      <SettingRow label="Coding Tools" description="Shows trajectory, code diffs, and Agent preset switching in new chats">
        <button
          type="button"
          role="switch"
          aria-checked={settings.codingTools}
          aria-label="Coding Tools"
          className="settings-switch"
          onClick={() => void change("settings.changeCodingTools", "codingTools", !settings.codingTools)}
        />
      </SettingRow>
      <DesktopNoticesRow />
      <SettingRow label="Send behavior while busy" description="What Enter and the Send button do while the agent is running; Cmd/Ctrl+Enter uses the other behavior">
        <SettingMenu
          ariaLabel="Send behavior while busy"
          value={settings.sendBehavior}
          options={SEND_BEHAVIORS.map((b) => ({ value: b, label: SEND_BEHAVIOR_LABELS[b] }))}
          onPick={(b) => void change("settings.changeSendBehavior", "sendBehavior", b)}
        />
      </SettingRow>
      <SettingRow label="Tool steps per turn" description="The coding agent stops and reports what is left when a turn reaches this many steps">
        <ToolBudgetInput value={settings.maxToolSteps} onSave={(n) => void change("settings.changeToolBudget", "maxToolSteps", n)} />
      </SettingRow>
    </div>
  );
}

/** Settings → Appearance: theme (segmented) and conversation font size (stepper). */
function AppearancePane({ settings }: { readonly settings: GeneralSettings }) {
  const change = useSettingsChange();
  return (
    <div className="settings-card">
      <SettingRow label="Theme" description="Light, dark, or follow the operating system">
        <div role="group" aria-label="Appearance" className="segmented">
          {APPEARANCE_MODES.map((mode) => (
            <button key={mode} type="button" aria-pressed={settings.appearance === mode} onClick={() => void change("settings.changeAppearance", "appearance", mode)}>
              {mode === "light" ? <SunIcon /> : mode === "dark" ? <MoonIcon /> : <ChipIcon />}
              {mode === "light" ? "Light" : mode === "dark" ? "Dark" : "System"}
            </button>
          ))}
        </div>
      </SettingRow>
      <SettingRow label="Font size" description="Only affects conversation content">
        <div className="stepper font-size-stepper" role="group" aria-label="Font size">
          <button
            type="button"
            aria-label="Decrease font size"
            disabled={settings.fontSize <= MIN_FONT_SIZE_PX}
            onClick={() => void change("settings.changeFontSize", "fontSize", settings.fontSize - 1)}
          >
            −
          </button>
          <span className="font-size-value" aria-live="polite">
            {settings.fontSize} px
          </span>
          <button
            type="button"
            aria-label="Increase font size"
            disabled={settings.fontSize >= MAX_FONT_SIZE_PX}
            onClick={() => void change("settings.changeFontSize", "fontSize", settings.fontSize + 1)}
          >
            +
          </button>
        </div>
      </SettingRow>
    </div>
  );
}

/** Settings → About: what this build is and where its keys live. */
function AboutPane() {
  return (
    <div className="settings-card">
      <SettingRow label="Version" description="This build of Cognate Workbench">
        <code>{APP_VERSION}</code>
      </SettingRow>
      <SettingRow label="Keyboard" description="Open the command palette to reach anything">
        <Kbd chord="Ctrl+K" />
      </SettingRow>
      <SettingRow label="Configuration" description="Where settings, provider config and the config export live">
        <span className="settings-row-note">Use “Open configuration file” at the top of this page</span>
      </SettingRow>
    </div>
  );
}


/** Settings sections, in nav order. `description` is the muted line under each section's h2. */
export const SETTINGS_SECTIONS = [
  { id: "general", label: "General", description: "Defaults for new sessions and how the agent reports its work.", icon: <GearIcon /> },
  { id: "appearance", label: "Appearance", description: "Theme and the size of conversation text.", icon: <PaletteIcon /> },
  { id: "models", label: "Providers", description: "Model providers, where their keys are stored, and which one is active.", icon: <ChipIcon /> },
  { id: "agents", label: "Agents", description: "Cognate's own agent and external agent CLIs on this computer.", icon: <TerminalIcon /> },
  { id: "plugins", label: "Plugins", description: "Built-in tools this deployment ships and which sessions get them.", icon: <PluginIcon /> },
  { id: "presets", label: "Agent presets", description: "Choose the agent's tools and how it works. Standard suits everyday tasks.", icon: <BotIcon /> },
  { id: "governance", label: "Governance & evidence", description: "Who decides approvals, whether agent runs are settled, and the proof they are judged by.", icon: <ShieldIcon /> },
  { id: "shortcuts", label: "Keyboard shortcuts", description: "View and edit the shortcuts and input actions available in the app.", icon: <KeyboardIcon /> },
  { id: "about", label: "About", description: "Version and where to find configuration.", icon: <InfoIcon /> },
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];

/** Settings as a full-page takeover of the sidebar + center columns (the right-hand inspector stays
 *  beside it). Left: a vertical tablist. Right: one section at a time in a fixed-width column that
 *  scrolls inside the page, so switching sections never moves the page. The close control is the
 *  top-right X (and Esc, handled by the App's global key listener). */
export interface SettingsWizardRequest {
  /** Edit the configured provider instead of adding a new one. */
  readonly edit?: boolean;
  /** Prefill this model when editing. */
  readonly model?: string;
}

function SettingsPage({
  onClose,
  section,
  onSectionChange,
  settings,
  workspaceId,
  onChangeShortcuts,
  startWizard,
}: {
  readonly onClose: () => void;
  /** Open Models straight into the provider wizard (empty state, composer model picker). */
  readonly startWizard?: SettingsWizardRequest | undefined;
  /** Writes one whole-value shortcut patch through `settings.changeShortcuts`. */
  readonly onChangeShortcuts: (shortcuts: ShortcutOverrides) => Promise<void>;
  readonly section: SettingsSection;
  readonly onSectionChange: (section: SettingsSection) => void;
  /** The app's selected workspace, for the Governance & evidence proof. */
  readonly workspaceId: string | undefined;
  /** Every General setting, resolved with defaults from the durable `settings` row. */
  readonly settings: GeneralSettings;
}) {
  const setSection = onSectionChange;
  const toast = useToast();
  const client = useCognate();
  // Full-access confirmation (checkpoint 22f): opened by selecting "Full access" in the Permission
  // menu; the Permission control stays disabled while it is open, and only the checked-state
  // "Enable Full access" button commits the durable change.
  const [fullAccessConfirm, setFullAccessConfirm] = useState(false);
  const inspector = useInspector();

  const pageRef = useRef<HTMLElement>(null);
  // Page focus contract (it is not a modal, so no trap): land on the active tab when opened and
  // hand focus back to whatever opened it when closed.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    pageRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    return () => opener?.focus?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const onTabKeyDown = (e: React.KeyboardEvent) => {
    const keys = ["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End"];
    if (!keys.includes(e.key)) return;
    e.preventDefault();
    const i = SETTINGS_SECTIONS.findIndex((x) => x.id === section);
    const last = SETTINGS_SECTIONS.length - 1;
    const next = e.key === "Home" ? 0 : e.key === "End" ? last : e.key === "ArrowDown" || e.key === "ArrowRight" ? (i + 1) % (last + 1) : (i - 1 + last + 1) % (last + 1);
    const target = SETTINGS_SECTIONS[next]!.id;
    setSection(target);
    requestAnimationFrame(() => document.getElementById(`settings-tab-${target}`)?.focus());
  };
  const meta = SETTINGS_SECTIONS.find((x) => x.id === section)!;
  return (
    <section className="settings-page" aria-label="Settings" ref={pageRef}>
      <header className="settings-head">
        <h1>Settings</h1>
        <div className="settings-head-actions">
          {/* The configuration file opens in the inspector's Config tab, beside this page, where it can be edited. */}
          <button type="button" className="open-config-file-btn" aria-controls="inspector" onClick={() => { inspector.openInspector("config"); showConfigFile(); }}>
            Open configuration file
          </button>
          <CloseButton label="settings" onClick={onClose} />
        </div>
      </header>
      <nav className="settings-nav" aria-label="Settings sections">
        <div role="tablist" aria-orientation="vertical" aria-label="Settings" onKeyDown={onTabKeyDown}>
          {SETTINGS_SECTIONS.map((x) => (
            <button
              key={x.id}
              type="button"
              role="tab"
              id={`settings-tab-${x.id}`}
              aria-selected={section === x.id}
              aria-controls="settings-panel"
              tabIndex={section === x.id ? 0 : -1}
              className={section === x.id ? "settings-nav-item active" : "settings-nav-item"}
              onClick={() => setSection(x.id)}
            >
              {x.icon}
              <span>{x.label}</span>
            </button>
          ))}
        </div>
      </nav>
      <div className="settings-scroll">
        <div className="settings-column" role="tabpanel" id="settings-panel" aria-labelledby={`settings-tab-${section}`}>
          <div className="settings-section-head">
            <h2>{meta.label}</h2>
            <p>{meta.description}</p>
          </div>
          <div className="settings-content">
            {section === "general" ? (
              <GeneralPane settings={settings} fullAccessConfirm={fullAccessConfirm} setFullAccessConfirm={setFullAccessConfirm} />
            ) : section === "appearance" ? (
              <AppearancePane settings={settings} />
            ) : section === "shortcuts" ? (
              <ShortcutsPanel overrides={settings.shortcuts} onChangeShortcuts={onChangeShortcuts} />
            ) : section === "about" ? (
              <AboutPane />
            ) : section === "plugins" ? (
              <BuiltInPluginsPane settings={settings} />
            ) : section === "presets" ? (
              <AgentPresetsPane settings={settings} />
            ) : section === "governance" ? (
              <GovernancePane workspaceId={workspaceId} />
            ) : section === "agents" ? (
              <AgentsPane />
            ) : (
              <ProvidersPane startWizard={startWizard} />
            )}
          </div>
        </div>
      </div>
      {fullAccessConfirm && (
        <FullAccessConfirmDialog
          onCancel={() => setFullAccessConfirm(false)}
          onConfirm={() => {
            setFullAccessConfirm(false);
            void client
              .invoke("settings.changePermission", { permission: "full-access" } as never)
              .then(() => toast.show("Settings saved"))
              .catch((e) => console.error("settings: full access failed", e));
          }}
        />
      )}
    </section>
  );
}

interface RetryInfo {
  readonly attempt: number;
  readonly maxRetries: number;
  readonly code: string;
  readonly message: string;
  /** HTTP_<status> | TIMEOUT | CONNECTION_REFUSED | DNS_FAILED | NETWORK_ERROR (older events: absent). */
  readonly errorCode?: string;
  readonly delayMs?: number;
  readonly baseURLHost?: string;
  readonly receivedAt: number;
}

interface TurnFailure {
  readonly code: string;
  readonly message: string;
}

const NO_TURN: { readonly text: string; readonly status: "idle" | "streaming" | "completed" | "failed" | "cancelled"; readonly retries: readonly RetryInfo[]; readonly failure: TurnFailure | undefined } = { text: "", status: "idle", retries: [], failure: undefined };
function useStreamingTurn(runId: string | undefined) {
  const client = useCognate();
  const [text, setText] = useState("");
  const [status, setStatus] = useState<"idle" | "streaming" | "completed" | "failed" | "cancelled">("idle");
  // T11 (J-H-provider-error): recorded `model.request.retried` events for the in-flight run — drives
  // "Retried model request (k/5) · Ns" while retrying and its settled value once failed
  // (reference-behavior-matrix.md §8).
  const [retries, setRetries] = useState<readonly RetryInfo[]>([]);
  const [failure, setFailure] = useState<TurnFailure | undefined>(undefined);
  const attemptRef = useRef<number | undefined>(undefined);
  const [of, setOf] = useState<string>(); // the run all of this is about

  useEffect(() => {
    if (!runId) return;
    setOf(runId);
    setText("");
    setStatus("streaming");
    setRetries([]);
    setFailure(undefined);
    attemptRef.current = undefined;
    const unsubscribe = client.subscribe({ runId }, (event) => {
      if (event.eventType === "run.invocation.progress") {
        const attempt = (event.metadata as { readonly attempt?: number } | undefined)?.attempt ?? 0;
        const payload = event.payload as { readonly kind?: string; readonly text?: string };
        if (payload.kind !== "text" || typeof payload.text !== "string") return;
        if (attemptRef.current === undefined || attempt > attemptRef.current) {
          attemptRef.current = attempt;
          setText(payload.text);
        } else if (attempt === attemptRef.current) {
          setText((prev) => prev + payload.text!);
        }
        // deltas from a superseded (lower) attempt are discarded
      } else if (event.eventType === "model.request.retried") {
        const payload = event.payload as { readonly attempt?: number; readonly maxRetries?: number; readonly errorCode?: string; readonly message?: string; readonly delayMs?: number; readonly baseURLHost?: string; readonly error?: { readonly code?: string; readonly message?: string } };
        setRetries((prev) => [
          ...prev,
          {
            attempt: payload.attempt ?? prev.length + 1,
            maxRetries: payload.maxRetries ?? 5,
            code: payload.errorCode ?? payload.error?.code ?? "",
            message: payload.message ?? payload.error?.message ?? "",
            ...(payload.errorCode ? { errorCode: payload.errorCode } : {}),
            ...(typeof payload.delayMs === "number" ? { delayMs: payload.delayMs } : {}),
            ...(payload.baseURLHost ? { baseURLHost: payload.baseURLHost } : {}),
            receivedAt: Date.now(),
          },
        ]);
      } else if (event.eventType === "turn.failed") {
        const payload = event.payload as { readonly code?: string; readonly message?: string };
        setFailure({ code: payload.code ?? "", message: payload.message ?? "" });
      } else if (event.eventType === "message.completed") {
        const payload = event.payload as { readonly text?: string };
        if (typeof payload.text === "string") setText(payload.text);
        setStatus("completed");
      } else if (event.eventType === "run.cancelled") {
        setStatus("cancelled");
      } else if (event.eventType === "run.failed") {
        setFailure((told) => told ?? { code: "", message: runFailureMessage(event.payload) });
        setStatus("failed");
      }
    });
    return unsubscribe;
  }, [client, runId]);

  // Never the last run's state under this one, not even for the render before the effect runs: what ends a turn reads
  // this and the run's tool calls together, and would end it twice.
  return runId !== undefined && of === runId ? { text, status, retries, failure } : NO_TURN;
}

/** Ticks once a second while `active`, purely to re-render "Deep diving for Ns" / "Retried model
 *  request (k/5) · Ns" with a live elapsed time — reference-behavior-matrix.md §8. */
function useElapsedSeconds(active: boolean, startedAtMs: number): number {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [active]);
  return Math.max(0, Math.round((Date.now() - startedAtMs) / 1000));
}

/** Folds this run's `tool.call.*`/`tool.approval.*` events into an ordered `ToolEntry[]`, keyed by
 *  `toolCallId` (a run's tool loop is sequential, so at most one entry is ever `"running"` at a
 *  time — matching the reference's single "current tool" indicator, e.g. `08-tool-running`). */
const clockTime = (iso?: string): string => (iso ? new Date(iso) : new Date()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const NO_ENTRIES: readonly ToolEntry[] = [];
function useToolTimeline(runId: string | undefined): readonly ToolEntry[] {
  const client = useCognate();
  const [timeline, setTimeline] = useState<{ readonly runId: string; readonly entries: readonly ToolEntry[] }>();

  useEffect(() => {
    if (!runId) return;
    const byId = new Map<string, ToolEntry>();
    const flush = () => setTimeline({ runId, entries: [...byId.values()] });
    const unsubscribe = client.subscribe({ runId }, (event) => { if (applyToolEvent(byId, event)) flush(); });
    return unsubscribe;
  }, [client, runId]);

  // Never the last run's entries under this one, not even for the render before the effect runs.
  return timeline !== undefined && timeline.runId === runId ? timeline.entries : NO_ENTRIES;
}

/** The current/latest tool action's accessible label, matching the reference's single running-tool
 *  button (`08-tool-running`: `button "Reading files · src/greet.ts"` / `"Running code · ..."`).
 *  The "· <detail>" suffix is gated on `showsLiveProcessDetail(mode)` (Settings -> General -> "Work
 *  details" — reference-behavior-matrix.md §10a): shown for "standard"/"detailed" (the default),
 *  hidden for "compact"/"verbose", exactly the reference's own `liveProcessDetail` table.
 *
 *  The wording itself now lives in `TOOL_KINDS` (`src/toolGroups.ts`) so this and `verboseStepLabel`
 *  cannot drift apart; `toolActionLabelFor` is the table-driven implementation. */
function toolActionLabel(entry: ToolEntry, mode: WorkDetailsMode = DEFAULT_WORK_DETAILS_MODE): string {
  return toolActionLabelFor(entry.tool, entry.args, showsLiveProcessDetail(mode));
}

/** During a run: the "Deep diving..." status plus a plain-text current-tool-action line, matching
 *  the reference's `08-tool-running` (`status: Deep diving...`, `button "Reading files · ..."` is
 *  read here as a plain row, not a modal card — the card only appears once approval is pending, see
 *  `ApprovalBar` below, which replaces the composer the way the reference's does). */
function ToolActivity({
  entries,
  elapsedSeconds,
  workDetails,
}: {
  readonly entries: readonly ToolEntry[];
  readonly elapsedSeconds: number;
  readonly workDetails?: WorkDetailsMode;
}) {
  const current = entries.length > 0 ? entries[entries.length - 1] : undefined;
  if (!current || current.status !== "running") return null;
  return (
    <div className="tool-activity" data-tool-card>
      {/* Critic round-4 P1-5 gave the base `.status-pill` (message-status-row's completed/failed
       *  duration line) no visible dot — this in-progress "Deep diving" indicator is a distinct case
       *  (critic round-4 batch B's sweep: the colored dot belongs here, not on "Took Ns"), so it
       *  keeps its own modifier class. */}
      <span className="status-pill status-active" role="status">
        <span className="sr-only">Deep diving for {elapsedSeconds}s</span>
      </span>
      <button type="button" className="tool-activity-btn" disabled title={`Deep diving for ${elapsedSeconds}s`}>
        {toolActionLabel(current, workDetails)}
      </button>
    </div>
  );
}

/** T11 (J-H-provider-error): the collapsed-by-default "Retried model request (k/5) · Ns" row
 *  (reference-behavior-matrix.md §8) — shown while retrying (the latest attempt) and, settled at its
 *  final value, on the failed turn itself. */
function RetryDisclosure({ retries, elapsedSeconds }: { readonly retries: readonly RetryInfo[]; readonly elapsedSeconds: number }) {
  const [expanded, setExpanded] = useState(false);
  if (retries.length === 0) return null;
  const latest = retries[retries.length - 1]!;
  return (
    <div className="retry-disclosure" data-retry-card>
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} className="retry-disclosure-btn">
        <ChevronDownIcon className={expanded ? "retry-chev open" : "retry-chev"} />
        <span>Retried model request ({latest.attempt}/{latest.maxRetries}) · {elapsedSeconds}s</span>
      </button>
      {expanded && (
        <ul className="retry-list">
          {retries.map((r, i) => (
            <li key={i}>
              Attempt {r.attempt}/{r.maxRetries}: {r.message} ({r.code})
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** J-H-provider-error: while the model request is being retried, say so plainly in the transcript, with
 *  the underlying error, how long since the last failed attempt, and the two useful ways out. */
function RetryCard({ retries, provider, onStop, onOpenSettings }: { readonly retries: readonly RetryInfo[]; readonly provider: string; readonly onStop: () => void; readonly onOpenSettings: () => void }) {
  const latest = retries[retries.length - 1]!;
  const since = useRef(Date.now());
  useEffect(() => { since.current = Date.now(); }, [retries.length]);
  const sinceSeconds = useElapsedSeconds(true, since.current);
  const httpStatus = /^HTTP_(\d+)$/.exec(latest.errorCode ?? "")?.[1];
  const nextIn = latest.delayMs !== undefined ? Math.max(0, Math.ceil((latest.delayMs - (Date.now() - latest.receivedAt)) / 1000)) : undefined;
  return (
    <div className="retry-card" role="status" data-retry-card>
      <p className="retry-card-title">
        {httpStatus
          ? `${latest.baseURLHost ?? provider} returned an error (HTTP ${httpStatus}) — retrying (${latest.attempt}/${latest.maxRetries})`
          : `Can't reach ${latest.baseURLHost ? `${provider.split(" (")[0]} (${latest.baseURLHost})` : provider} — retrying (${latest.attempt}/${latest.maxRetries})`}
      </p>
      {latest.message && <p className="retry-card-error">{latest.message}{latest.code ? <span className="retry-card-code"> {latest.code}</span> : null}</p>}
      <p className="retry-card-meta">
        Attempt {latest.attempt} failed {sinceSeconds}s ago.{" "}
        {nextIn !== undefined ? (nextIn > 0 ? `Next attempt in ${nextIn}s.` : "Trying again now.") : "The next attempt starts automatically."}
      </p>
      <div className="retry-card-actions">
        <button type="button" className="retry-card-btn" onClick={onStop}>Stop</button>
        <button type="button" className="retry-card-btn" onClick={onOpenSettings}>Open model settings</button>
      </div>
    </div>
  );
}

/** AUTH_REQUIRED shows the CLI's sign-in hint; HARNESS_UNAVAILABLE shows how to install it. The
 *  failing CLI is the one whose label the server named in the message. */
function HarnessFailureHint({ code, message }: { readonly code: string; readonly message: string }) {
  const { harnesses } = useHarnessList();
  const h: HarnessInfo | undefined = harnesses?.find((x) => message.includes(x.label));
  if (!h) return null;
  if (code === "AUTH_REQUIRED") {
    return (
      <p className="failure-hint" data-harness-hint="sign-in">
        Sign in to {h.label}: {h.signInHint}
      </p>
    );
  }
  return (
    <p className="failure-hint" data-harness-hint="install">
      <a href={h.installHint.url} target="_blank" rel="noreferrer">
        Install {h.label}
      </a>
      {h.installHint.command && (
        <>
          {" "}
          or run <code>{h.installHint.command}</code>
        </>
      )}
      , then refresh agents in Settings.
    </p>
  );
}

/** Sent into the agent's own resumed session. Repeating the request could redo finished steps. */
const CONTINUE_AFTER_LOSS = "You were stopped before you finished my last request, and the step you were waiting to run did not run. Check what is already done in the files, then finish the rest. Do not repeat finished steps.";

/** T11 (J-H-provider-error): the terminal failure block — exactly "This turn failed" / message /
 *  a `code` badge (reference-behavior-matrix.md §8). No manual "Retry"/"Dismiss" button; the composer
 *  stays available underneath to start a new message. */
function FailureBlock({ code, message: rawMessage, onRetry }: { readonly code: string; readonly message: string; readonly onRetry?: () => void }) {
  const { harnesses } = useHarnessList();
  // The sign-in hint is shown once, in its own line; do not also repeat it inside the failure message.
  const hintOwner = code === "AUTH_REQUIRED" ? harnesses?.find((x) => rawMessage.includes(x.label)) : undefined;
  const message = hintOwner && hintOwner.signInHint && rawMessage.includes(hintOwner.signInHint) ? rawMessage.replace(hintOwner.signInHint, "").trim() : rawMessage;
  return (
    <div className="failure-block" role="alert">
      <p className="failure-title">This turn failed</p>
      <p className="failure-message">{message.split(/(`[^`]+`)/g).map((part, i) => part.startsWith("`") && part.endsWith("`") && part.length > 2 ? <code key={i}>{part.slice(1, -1)}</code> : part)}</p>
      {(code === "AUTH_REQUIRED" || code === "HARNESS_UNAVAILABLE") && <HarnessFailureHint code={code} message={message} />}
      <div className="retry-card-actions">
        {code && <span className="failure-code">{code}</span>}
        {onRetry && <button type="button" className="failure-retry" onClick={onRetry}>{code === "SESSION_LOST" ? "Continue" : "Retry"}</button>}
      </div>
    </div>
  );
}

/** "To-dos" region: a single summary button (`region "To-dos": button "To-dos N in progress · N
 *  pending"`, reference-behavior-matrix.md §6.3) — renders as soon as `todo_write` has run, under
 *  Standard mode too, and persists after plan mode exits (`13c-plan-completed`). Expandable to the
 *  raw todo list; the reference's own expanded-state content was not captured, so this is this
 *  app's own minimal rendering, not a copy — see docs/known-gaps.md. */
function TodoWidget({ todos }: { readonly todos: readonly PlanTodo[] }) {
  const [expanded, setExpanded] = useState(false);
  if (todos.length === 0) return null;
  const inProgress = todos.filter((t) => t.status === "in_progress").length;
  const pending = todos.filter((t) => t.status === "pending").length;
  return (
    <div role="region" aria-label="To-dos" className="todo-widget">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        To-dos {inProgress} in progress · {pending} pending
      </button>
      {expanded && (
        <ul className="todo-list">
          {todos.map((todo, i) => (
            <li key={i} className={`todo-status-${todo.status}`}>
              {todo.content}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** "Subagent sessions" tree (J-F-delegation): one row per child, reference-behavior-matrix.md §6.4:
 *  `"<title> · <desc> · continuable · completed · 0 tok · 0s"` + `"Open <title> in sidebar"`. "Open
 *  ... in sidebar" opens the child's transcript in the right-hand panel (`RightPanel` below) — the
 *  only source for it is this row itself (prompt + output), since children are not sessions
 *  (`src/projections/sessions.ts`) and so have no `session.history` of their own to fetch. */
export function SubagentTree({ rows, onOpen }: { readonly rows: readonly SubagentRowView[]; readonly onOpen: (row: SubagentRowView) => void }) {
  return (
    <div role="tree" aria-label="Subagent sessions" className="subagent-tree" data-subagent-card>
      {rows.map((row) => (
        <button
          key={row.toolCallId}
          type="button"
          role="treeitem"
          className="subagent-row"
          aria-label={`Open ${row.title} in sidebar`}
          onClick={() => onOpen(row)}
        >
          <span className="subagent-row-text">
            {row.title} · {row.desc} · continuable · {row.status}
          </span>
          <span className="subagent-row-stat">Usage unavailable</span>
          <ChevronRightIcon aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

/** Right-hand panel (reused for J-F-delegation's "Open <title> in sidebar"): the reference's own
 *  right sidebar is otherwise entirely inert this tranche (`docs/known-gaps.md` — "Open right sidebar"),
 *  so this is the first thing to actually populate it; a plan's "View full plan" (J-E-plan) still
 *  renders inline rather than here, unchanged. Shows the child's two-message transcript (its
 *  delegated prompt, its final answer) sourced entirely from its `subagents` projection row. */
function RightPanel({ row, onClose }: { readonly row: SubagentRowView; readonly onClose: () => void }) {
  return (
    <div className="inspector-pane" role="group" aria-label={row.title}>
      <div className="right-panel-tabs" role="tablist">
        <span role="tab" aria-selected="true" className="right-panel-tab">
          {row.title}
          <CloseButton label={row.title} onClick={onClose} />
        </span>
      </div>
      <div className="right-panel-body">
        <div className="message message-user">
          <div className="message-bubble">
            <div className="message-body">{row.prompt}</div>
          </div>
        </div>
        {row.status === "completed" ? (
          <div className="message message-assistant">
            <div className="message-body">{row.output}</div>
          </div>
        ) : (
          <p className="empty-state small">{row.status === "failed" ? "Subagent failed." : "Running…"}</p>
        )}
      </div>
    </div>
  );
}

/** Plan review card (J-E-plan): docked where the composer normally sits, same pattern as
 *  `ApprovalBar` — `region "Approve this plan and leave plan mode?"` (reference-behavior-matrix.md
 *  §6.3, `13b-plan-review-prompt`). The reference also auto-opens the plan in a right-sidebar tab;
 *  this tranche has no right sidebar (`docs/known-gaps.md` — "Open right sidebar" is already inert), so
 *  the full plan is shown inline via "View full plan" instead. */
export function PlanReviewCard({
  heading,
  markdown,
  send,
}: {
  readonly heading: string;
  readonly markdown: string;
  readonly send: SendAnswer | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const { decide, deciding, error, onKeyDown } = useAnswer(send);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  const firstLine = markdown
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("#"));
  return (
    <div
      className="plan-review-card surface-consequential"
      data-plan-panel
      role="region"
      aria-label="Approve this plan and leave plan mode?"
      tabIndex={-1}
      ref={ref}
      onKeyDown={onKeyDown}
    >
      <div className="plan-review-header">
        <span className="plan-review-dot" aria-hidden="true" />
        <span className="plan-review-label">Plan review</span>
      </div>
      <button type="button" className="plan-review-disclosure" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        View full plan
      </button>
      <h3 className="plan-review-heading">{heading}</h3>
      {expanded ? (
        <div className="plan-review-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(markdown) }} />
      ) : (
        firstLine && <p className="plan-review-preview">{firstLine}</p>
      )}
      {error && <p role="alert">Your answer did not arrive: {error}</p>}
      <div className="plan-review-actions">
        <button type="button" className="plan-review-btn plan-review-changes" disabled={deciding} onClick={() => decide(false)}>
          Request changes
        </button>
        <button type="button" className="plan-review-btn plan-review-approve" disabled={deciding} onClick={() => decide(true)}>
          Approve
        </button>
      </div>
    </div>
  );
}

/** The folded diff view for an `edit` tool call — folds to the first 9 rows, expandable
 *  (`10-file-change-collapsed`/`-expanded`). Expanded state is the reference's "Review · turn <n>"
 *  split-diff panel (reference-behavior-matrix.md §6.1: line-numbered old/new panes, red/green
 *  highlighted changed lines) plus its bottom toolbar — "Split view" and "Line wrap" toggles, and an
 *  "Open <file> in sidebar" button (critic round-1 P0-6). */
/** The "Edited <file> +N -M" chip (critic round-2 batch B P0): opens the dedicated right-side
 *  Review panel (`ReviewPanel` below) beside the chat — it must NOT render an inline diff in the
 *  message itself (that was this app's pre-round-2 shape; the reference's `10-file-change-expanded`
 *  is a real split panel with its own tab strip/toolbar/gutter'd diff, reused from the same
 *  right-panel infrastructure the subagent child view already uses). */
function EditDiff({
  summary,
  turnNumber,
  onOpenReview,
}: {
  readonly summary: EditSummary;
  readonly turnNumber: number;
  readonly onOpenReview: (summary: EditSummary, turnNumber: number) => void;
}) {
  const fileName = summary.file_path.split("/").pop() ?? summary.file_path;
  // Critic round-4 P2 (laptop file-change card): a colored file-type glyph by extension, matching
  // the reference's blue "TS" square — consistent at every viewport width since it's not keyed off
  // any breakpoint-dependent card size, just the file name.
  const ext = fileName.includes(".") ? fileName.split(".").pop()!.toLowerCase() : "";
  return (
    <div className="edit-diff">
      <button
        type="button"
        className="edit-diff-toggle edit-diff-card"
        aria-label={`View changes to ${summary.file_path}: Edited ${fileName} +${summary.additions} -${summary.deletions}`}
        onClick={() => onOpenReview(summary, turnNumber)}
      >
        <span className="edit-diff-icon" data-ext={ext} aria-hidden="true">
          {ext === "ts" || ext === "tsx" ? "TS" : <FileIcon />}
        </span>
        <span className="edit-diff-info">
          <span className="edit-diff-heading">Edited {fileName}</span>
          <span className="edit-diff-stat">
            +{summary.additions} -{summary.deletions}
          </span>
        </span>
      </button>
    </div>
  );
}

/** "Files changed during this turn": one card per agent turn that edited files, with the total
 *  +/- counts, a folder tree of the changed files and "Open diff" (opens the inspector Changes tab on
 *  that file). Built from the same edit summaries the transcript already folds. */
function TurnChangesCard({
  summaries,
  turnNumber,
  onOpenReview,
}: {
  readonly summaries: readonly EditSummary[];
  readonly turnNumber: number;
  readonly onOpenReview: (summary: EditSummary, turnNumber: number) => void;
}) {
  const additions = summaries.reduce((n, item) => n + item.additions, 0);
  const deletions = summaries.reduce((n, item) => n + item.deletions, 0);
  const sorted = [...summaries].sort((a, b) => a.file_path.localeCompare(b.file_path));
  const rows: { readonly kind: "dir" | "file"; readonly depth: number; readonly name: string; readonly summary?: EditSummary }[] = [];
  const seenDirs = new Set<string>();
  for (const item of sorted) {
    const parts = item.file_path.split("/").filter(Boolean);
    for (let depth = 0; depth < parts.length - 1; depth += 1) {
      const dir = parts.slice(0, depth + 1).join("/");
      if (!seenDirs.has(dir)) { seenDirs.add(dir); rows.push({ kind: "dir", depth, name: parts[depth]! }); }
    }
    rows.push({ kind: "file", depth: parts.length - 1, name: parts[parts.length - 1] ?? item.file_path, summary: item });
  }
  return (
    <section className="turn-changes" aria-label="Files changed during this turn">
      <header className="turn-changes-head">
        <span className="turn-changes-title">
          {summaries.length === 1 ? "1 file changed" : `${summaries.length} files changed`}<span className="turn-changes-when"> this turn</span>
        </span>
        <span className="turn-changes-stat"><span className="diff-add">+{additions}</span> <span className="diff-del">-{deletions}</span></span>
        <button type="button" className="turn-changes-open" onClick={() => onOpenReview(sorted[0]!, turnNumber)}>Open diff</button>
      </header>
      <ul className="turn-changes-tree">
        {rows.map((row, index) => row.kind === "dir" ? (
          <li key={`d${index}`} className="turn-changes-dir" style={{ paddingLeft: 12 + row.depth * 16 }}>
            <FolderIcon aria-hidden="true" /><span>{row.name}</span>
          </li>
        ) : (
          <li key={`f${index}`}>
            <button
              type="button"
              className="turn-changes-file"
              style={{ paddingLeft: 12 + row.depth * 16 }}
              aria-label={`View changes to ${row.summary!.file_path}: +${row.summary!.additions} -${row.summary!.deletions}`}
              onClick={() => onOpenReview(row.summary!, turnNumber)}
            >
              <FileIcon aria-hidden="true" />
              <span className="turn-changes-name">{row.name}</span>
              <span className="turn-changes-stat"><span className="diff-add">+{row.summary!.additions}</span> <span className="diff-del">-{row.summary!.deletions}</span></span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The Review split-diff panel (critic round-2 batch B P0, `10-file-change-expanded`; layout and
 *  view controls completed in T11): a right-hand pane beside the chat with a real tab strip (open,
 *  switch and close file changes), layout controls (split / fullscreen / collapse), three view
 *  modes (list, split, code), a visible file-location line, and a "More ways to open" menu that
 *  copies the path or hands the patch to another browser tab. Geometry per
 *  product-characterization.md §2 (see `.review-right-panel` in app.css). */
export function ReviewPanel({
  initialTab,
  availableTabs,
  workspaceRoot,
  onClose,
}: {
  readonly initialTab: ReviewTab;
  /** Every other edit in this session — the "Add tab" picker. */
  readonly availableTabs: readonly ReviewTab[];
  readonly workspaceRoot: string | undefined;
  readonly onClose: () => void;
}) {
  const [tabs, setTabs] = useState<readonly ReviewTab[]>([initialTab]);
  const [activeKey, setActiveKey] = useState(initialTab.key);
  const [view, setView] = useState<"list" | "split" | "code">("list"); // unified reads in the narrow inspector; split is one click away
  const [lineWrap, setLineWrap] = useState(true);
  const [showLocation, setShowLocation] = useState(false);
  const [addTabOpen, setAddTabOpen] = useState(false);
  const [openMenu, setOpenMenu] = useState<undefined | "more">(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const toolbarRef = useRef<HTMLDivElement>(null);

  const active = tabs.find((t) => t.key === activeKey) ?? tabs[0]!;
  const summary = active.summary;
  const fileName = summary.file_path.split("/").pop() ?? summary.file_path;
  const { rows, header } = useMemo(() => diffHunk(summary.diffLines), [summary.diffLines]);
  const codeRows = useMemo(() => renderFileAfterChange(summary.diffLines), [summary.diffLines]);
  const absolutePath = workspaceRoot ? `${workspaceRoot.replace(/\/$/, "")}/${summary.file_path}` : undefined;

  // Click-away + Escape close the two menus.
  useEffect(() => {
    if (addTabOpen === false && openMenu === undefined) return;
    const onDown = (e: MouseEvent) => {
      if (toolbarRef.current && !toolbarRef.current.contains(e.target as Node)) {
        setAddTabOpen(false);
        setOpenMenu(undefined);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setAddTabOpen(false);
        setOpenMenu(undefined);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [addTabOpen, openMenu]);

  const openPatchInNewTab = useCallback(() => {
    const text = renderUnifiedPatch(summary, header);
    const url = URL.createObjectURL(new Blob([text], { type: "text/x-diff;charset=utf-8" }));
    const opened = window.open(url, "_blank", "noopener");
    if (!opened) setNotice("The browser blocked the new tab — use Download patch instead.");
    // Revoke once the tab has had a chance to load the blob.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }, [summary, header]);

  const downloadPatch = useCallback(() => {
    const base = fileName.replace(/\.[^.]+$/, "") || "change";
    downloadTextFile(`${base}.diff`, renderUnifiedPatch(summary, header));
  }, [summary, header, fileName]);

  const copyPath = useCallback(
    async (value: string, label: string) => {
      const ok = await copyToClipboard(value);
      setNotice(ok ? `${label} copied.` : `Could not copy — the path is shown in the toolbar.`);
    },
    [],
  );

  const addToTab = useCallback((tab: ReviewTab) => {
    setTabs((prev) => (prev.some((t) => t.key === tab.key) ? prev : [...prev, tab]));
    setActiveKey(tab.key);
    setAddTabOpen(false);
  }, []);

  const closeTab = useCallback(
    (key: string) => {
      setTabs((prev) => {
        const next = prev.filter((t) => t.key !== key);
        if (next.length === 0) {
          onClose();
          return prev;
        }
        setActiveKey((current) => (current === key ? next[next.length - 1]!.key : current));
        return next;
      });
    },
    [onClose],
  );

  const available = availableTabs.filter((t) => !tabs.some((open) => open.key === t.key));

  return (
    <div className="inspector-pane review-right-panel" role="group" aria-label={`Review · turn ${active.turnNumber}`}>
      <div className="right-panel-tabs" role="tablist" ref={toolbarRef}>
        {tabs.map((tab) => (
          <span
            key={tab.key}
            role="tab"
            aria-selected={tab.key === active.key}
            tabIndex={tab.key === active.key ? 0 : -1}
            className={tab.key === active.key ? "right-panel-tab" : "right-panel-tab inactive"}
            onClick={() => setActiveKey(tab.key)}
          >
            Review · turn {tab.turnNumber}
            <button type="button" aria-label={`Close review of ${tab.summary.file_path}`} onClick={() => closeTab(tab.key)}>
              ×
            </button>
          </span>
        ))}
        <button
          type="button"
          className="right-panel-add-tab"
          aria-label="Add tab"
          aria-haspopup="menu"
          aria-expanded={addTabOpen}
          onClick={() => setAddTabOpen((v) => !v)}
        >
          <PlusIcon />
        </button>
        {addTabOpen && (
          <div role="menu" className="right-panel-tab-menu">
            {available.length === 0 ? (
              <span className="right-panel-tab-menu-empty">No other file changes in this session.</span>
            ) : (
              available.map((tab) => (
                <button key={tab.key} type="button" role="menuitem" onClick={() => addToTab(tab)}>
                  Turn {tab.turnNumber} · {tab.summary.file_path}
                </button>
              ))
            )}
          </div>
        )}
        {/* Layout controls at the tab-strip level (critic round-3 P1), now wired: Split mirrors the
         *  toolbar's split view, Fullscreen expands the panel over the frame, and Collapse shrinks
         *  it to a rail with a single expand control. */}
        <button
          type="button"
          className="review-toolbar-btn icon-btn"
          aria-label="Split"
          aria-pressed={view === "split"}
          title="Split"
          onClick={() => setView((v) => (v === "split" ? "list" : "split"))}
        >
          <SplitViewIcon />
        </button>
      </div>
      <div className="review-panel-toolbar" role="toolbar" aria-label="Review view">
        <button type="button" className="review-toolbar-btn icon-btn" aria-pressed={view === "list"} onClick={() => setView("list")} aria-label="List view" title="List view">
          <ListViewIcon />
        </button>
        <button type="button" className="review-toolbar-btn icon-btn" aria-pressed={view === "split"} onClick={() => setView("split")} aria-label="Split view" title="Split view">
          <SplitViewIcon />
        </button>
        <button
          type="button"
          className="review-toolbar-btn icon-btn"
          aria-pressed={view === "code"}
          onClick={() => setView((v) => (v === "code" ? "split" : "code"))}
          aria-label="Code view"
          title="Code view — the file as it will be after this change"
        >
          <CodeViewIcon />
        </button>
        <span className="review-panel-file">{summary.file_path}</span>
        <span className="review-panel-stat">
          +{summary.additions} -{summary.deletions}
        </span>
        {/* D-26: the text toggles and the open-actions collapsed into one options menu — the
         *  toolbar kept wrapping to two rows at 340 px. Toggles render as checkable items. */}
        <button
          type="button"
          className="review-toolbar-btn"
          aria-haspopup="menu"
          aria-expanded={openMenu === "more"}
          onClick={() => setOpenMenu((v) => (v === "more" ? undefined : "more"))}
        >
          Options
        </button>
        {openMenu === "more" && (
          <div role="menu" className="review-more-menu">
            <button type="button" role="menuitemcheckbox" aria-checked={lineWrap} onClick={() => setLineWrap((v) => !v)}>
              {lineWrap ? "✓ " : ""}Line wrap
            </button>
            <button type="button" role="menuitemcheckbox" aria-checked={showLocation} onClick={() => setShowLocation((v) => !v)}>
              {showLocation ? "✓ " : ""}Show file location
            </button>
            <hr />
            <button type="button" role="menuitem" onClick={() => void copyPath(summary.file_path, "Path")}>
              Copy path
            </button>
            <button type="button" role="menuitem" disabled={!absolutePath} onClick={() => absolutePath && void copyPath(absolutePath, "Full path")}>
              Copy full path
            </button>
            <button type="button" role="menuitem" onClick={openPatchInNewTab}>
              Open patch in a new tab
            </button>
            <button type="button" role="menuitem" onClick={downloadPatch}>
              Download patch (.diff)
            </button>
          </div>
        )}
      </div>
      {showLocation && (
        <p className="review-panel-location" role="status">
          {absolutePath ? (
            <>
              <code>{absolutePath}</code>
            </>
          ) : (
            <>
              <code>{summary.file_path}</code> (workspace root unknown — select a workspace to resolve the full path)
            </>
          )}
        </p>
      )}
      {notice && (
        <p className="review-panel-location" role="status">
          {notice}
        </p>
      )}
      <div className="review-panel-body">
        {view === "code" ? (
          <div className={`review-diff-unified${lineWrap ? " wrap-lines" : ""}`} aria-label={`Code view of ${summary.file_path}`}>
            {codeRows.map((r, i) => (
              <div key={i} className="review-diff-row diff-ctx">
                <span className="review-diff-gutter">{r.no}</span>
                <span className="review-diff-text">{r.text}</span>
              </div>
            ))}
          </div>
        ) : (
          <>
            <div className="review-hunk-header">{header}</div>
            {view === "split" ? (
              <div className={`review-diff-split${lineWrap ? " wrap-lines" : ""}`}>
                <div className="review-diff-pane review-diff-old">
                  {rows
                    .filter((r) => r.kind !== "add")
                    .map((r, i) => (
                      <div key={i} className={`review-diff-row${r.kind === "del" ? " diff-del" : " diff-ctx"}`}>
                        <span className="review-diff-gutter">{r.oldNo}</span>
                        <span className="review-diff-text">{r.text}</span>
                      </div>
                    ))}
                </div>
                <div className="review-diff-pane review-diff-new">
                  {rows
                    .filter((r) => r.kind !== "del")
                    .map((r, i) => (
                      <div key={i} className={`review-diff-row${r.kind === "add" ? " diff-add" : " diff-ctx"}`}>
                        <span className="review-diff-gutter">{r.newNo}</span>
                        <span className="review-diff-text">{r.text}</span>
                      </div>
                    ))}
                </div>
              </div>
            ) : (
              <div className={`review-diff-unified${lineWrap ? " wrap-lines" : ""}`}>
                {rows.map((r, i) => (
                  <div key={i} className={`review-diff-row${r.kind === "add" ? " diff-add" : r.kind === "del" ? " diff-del" : " diff-ctx"}`}>
                    <span className="review-diff-gutter">{r.oldNo ?? ""}</span>
                    <span className="review-diff-gutter">{r.newNo ?? ""}</span>
                    <span className="review-diff-text">{r.text}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function CodeBlocks({ containerRef }: { readonly containerRef: React.RefObject<HTMLDivElement | null> }) {
  // Fenced code blocks come back from renderMarkdown() as plain
  // `<pre class="code-block" data-lang="...">` nodes (see ./markdown.ts) — they need a language
  // label + "Wrap lines" / "Copy" controls added after the fact, since dangerouslySetInnerHTML
  // can't carry React event handlers. Runs after every render; idempotent via a data attribute.
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const blocks = root.querySelectorAll<HTMLPreElement>("pre.code-block:not([data-enhanced])");
    blocks.forEach((pre) => {
      pre.setAttribute("data-enhanced", "1");
      const lang = pre.getAttribute("data-lang") || "text";
      const header = document.createElement("div");
      header.className = "code-block-header";
      const label = document.createElement("span");
      label.className = "code-block-lang";
      label.textContent = lang;
      const wrapBtn = document.createElement("button");
      wrapBtn.type = "button";
      wrapBtn.className = "code-block-action";
      wrapBtn.setAttribute("aria-label", "Wrap lines");
      wrapBtn.setAttribute("aria-pressed", "true");
      wrapBtn.textContent = "Wrap lines";
      pre.classList.add("wrap-lines");
      wrapBtn.addEventListener("click", () => {
        const wrapped = pre.classList.toggle("wrap-lines");
        wrapBtn.setAttribute("aria-pressed", String(wrapped));
      });
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "code-block-action";
      copyBtn.setAttribute("aria-label", "Copy");
      copyBtn.textContent = "Copy";
      copyBtn.addEventListener("click", () => {
        const code = pre.querySelector("code")?.textContent ?? "";
        navigator.clipboard?.writeText(code).catch(() => {});
      });
      header.append(label, wrapBtn, copyBtn);
      pre.parentElement?.insertBefore(header, pre);
    });
  });
  return null;
}

/** #220: the composer's pinned-evidence chip for a why lookup. Informational and removable —
 *  it never blocks or alters the string send path (unlike pasted images, which cannot be sent). */
export interface PinnedEvidenceChip {
  readonly lookupId: string;
  readonly label: string;
  readonly status: "pending" | "recorded" | "failed" | "denied";
  readonly revision?: string;
  /** PR69: originating session — the chip is scoped to it and cleared on session change. */
  readonly sessionId?: string;
}

/** #220: inspector detail for a why lookup, keyed by lookupId with basis-id fallback under fold lag. */
export interface WhyDetailRequest {
  readonly lookupId: string;
  readonly taskId?: string;
  readonly criterionId?: string;
  readonly attemptId?: string;
  readonly invocationId?: string;
  readonly observationId?: string;
  readonly operationId?: string;
  /** PR69: originating session (see PinnedEvidenceChip). */
  readonly sessionId?: string;
}

/** PR69: a why completion may update UI state only for its own lookup, still in its session. */
export function whyCompletionApplies(
  currentLookupId: string | undefined,
  completionLookupId: string,
  originSession: string | undefined,
  activeSession: string | undefined,
): boolean {
  return currentLookupId === completionLookupId && (originSession === undefined || originSession === activeSession);
}

/** Details-tab branch for a why lookup (#220 R-220-10): allowlisted linked fields only, resolved
 *  from the already-loaded conversation record / outcome fact — no new fetch, no raw bytes. */
export function WhyDetailPanel({
  detail,
  record,
  fact,
  onClose,
}: {
  readonly detail: WhyDetailRequest;
  readonly record?: ConversationRecord;
  readonly fact?: OutcomeFact;
  readonly onClose?: () => void;
}) {
  const row = (label: string, value: unknown) => (value !== undefined && value !== null && value !== "" ? (<><dt>{label}</dt><dd>{String(value)}</dd></>) : null);
  const settledText = fact ? (record?.status === "settled" || fact.status === "settled" ? "settled" : undefined) : record?.status;
  return (
    <div className="inspector-pane why-detail" role="group" aria-label="Why evidence detail">
      <div className="right-panel-tabs">
        <span className="trace-details-heading">Why?</span>
        {onClose ? <CloseButton label="why detail" onClick={onClose} /> : null}
      </div>
      <div className="right-panel-body">
        <dl className="trace-kv">
          {row("Lookup", detail.lookupId)}
          {row("Actor", record?.actorId)}
          {row("Criterion", record?.criterionId ?? fact?.criterionId ?? detail.criterionId)}
          {row("Revision", record?.revision ?? fact?.criterionRevision)}
          {row("Criterion digest", fact?.criterionDigest)}
          {row("Attempt", record?.attemptId ?? fact?.attemptId ?? detail.attemptId)}
          {row("Invocation", record?.invocationId ?? fact?.invocationId ?? detail.invocationId)}
          {row("Observation", record?.observationId ?? fact?.observationId ?? detail.observationId)}
          {row("Operation", record?.operationId ?? fact?.operationId ?? detail.operationId)}
          {row("Status", record?.status ?? fact?.status ?? settledText)}
          {row("Outcome", record?.outcome ?? fact?.outcome)}
          {row("Containment showing", record?.showingId ?? fact?.showingId)}
          {row("Evidence eligible", (record?.evidenceEligible ?? fact?.showingEligible) === undefined ? undefined : String(record?.evidenceEligible ?? fact?.showingEligible))}
          {row("SXR status", record?.sxrStatus ?? fact?.sxrStatus)}
          {row("Qualified", record?.qualified === undefined && fact?.qualified === undefined ? undefined : String(record?.qualified ?? fact?.qualified))}
          {row("Receipt", record?.receiptRef ?? fact?.receiptRef ?? record?.ledgerEntry ?? fact?.ledgerEntry)}
          {/* PR69: the recorded lookup snapshot is the explanation of record — a matching
              evidence fact (which pickBasisDetail may return first) carries no reason. */}
          {row("Reason", record?.reason ?? fact?.reason)}
          {row("Reasons", record?.reasons?.join("; ") ?? fact?.reasons?.join("; "))}
          {row("Unsettled reason", record?.unsettledReason)}
          {row("Material", fact?.material ? `${fact.material.identity}@${fact.material.revision}` : undefined)}
        </dl>
        {!record && !fact && <p className="settings-description">Why lookup {detail.lookupId} — result not yet folded; basis ids above are the pinned fallback.</p>}
      </div>
    </div>
  );
}

// Text belongs to the session across the three composer placements. Subscribe only the
// composer, so typing does not redraw the shell. With a name, a reload brings it back.
function composerText(name?: string, kept = name ? unsent.box(name) : ""): Draft & { readonly subscribe: (notify: () => void) => () => void; readonly handOver: (text: string) => () => void } {
  let value = kept;
  const listeners = new Set<() => void>();
  let handingOver: readonly { readonly text: string }[] = [];
  const keep = () => { if (name) unsent.keepBox(name, [...handingOver.map((m) => m.text), value].filter(Boolean).join("\n")); };
  return {
    get: () => value,
    /** Words taken from here that nothing else has a record of yet: a reload finds them in the box, until `done`. */
    handOver(text: string) {
      const message = { text };
      handingOver = [...handingOver, message];
      keep();
      return () => { handingOver = handingOver.filter((m) => m !== message); keep(); };
    },
    set(text: string) {
      value = text;
      keep();
      for (const notify of listeners) notify();
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  };
}

export function Composer({
  textDraft,
  disabled,
  sending,
  modelLabel,
  modelControl,
  planMode,
  onSend,
  onStop,
  onTogglePlanMode,
  turns = 0,
  steps = 0,
  accessMode,
  onAccessModeChange,
  sendBehavior,
  onBusySubmit,
  queued,
  held,
  disabledReason,
  doubtful,
  onSendAgain,
  onDiscard,
  onCancelQueued,
  onSteerQueued,
  focusToken,
  contextBar,
  pinnedEvidence,
  onRemovePinnedEvidence,
  whyAlert,
}: {
  /** The context bar (workspace, posture, task, focus, run status), drawn at the card's top edge. */
  readonly contextBar?: ReactNode;
  readonly disabled: boolean;
  readonly sending: boolean;
  readonly modelLabel: string | undefined;
  /** Replaces the plain model label (the shell passes the model picker). */
  readonly modelControl?: ReactNode;
  /** J-E-plan: whether the active session is currently in plan mode — swaps the composer
   *  placeholder and shows the "Plan mode on, press to turn off" toggle (reference-behavior-matrix.md
   *  §6.3, `13-plan-active`). */
  readonly planMode: boolean;
  readonly onSend: (message: string) => void;
  readonly onStop: () => void;
  readonly onTogglePlanMode: () => void;
  /** This session's completed-turn / tool-step counts (critic round-2 batch A P1) — derived from
   *  the transcript's own `stepCount`s, not a stub 0. */
  readonly turns?: number;
  readonly steps?: number;
  /** Usage pass U2 (§11): the session's access mode — a functional per-session dropdown now, whose
   *  value `send()` passes to `agent.coding` as `AgentCodingInput.mode` for `approvalGate`. */
  readonly accessMode: PermissionMode;
  readonly onAccessModeChange: (mode: PermissionMode) => void;
  /** Usage pass U2 (§11): "What Enter and the Send button do while the agent is running;
   *  Cmd/Ctrl+Enter uses the other behavior." While a run streams, the composer stays typeable and
   *  Enter performs this behavior (Queue: park the message; Steer: cancel + send). */
  readonly sendBehavior: SendBehavior;
  readonly onBusySubmit: (message: string, behavior: SendBehavior) => void;
  /** T04: messages parked by the Queue behavior, oldest first, each individually cancellable and
   *  steerable. Absent on surfaces that never queue (the hero composer). */
  readonly queued?: readonly QueuedMessage[];
  /** Why nothing can be typed, when it is not the missing workspace or model. */
  readonly disabledReason?: string;
  /** Steers that may or may not have reached the agent. Only the person sends one again. */
  readonly doubtful?: readonly SteerView[];
  readonly onSendAgain?: (steer: SteerView) => void;
  readonly onDiscard?: (steer: SteerView) => void;
  /** Why the first queued message is not being sent. */
  readonly held?: string;
  readonly onCancelQueued?: (id: string) => void;
  /** Send one parked message into the running turn now. Absent when no run is live. */
  readonly onSteerQueued?: (message: QueuedMessage) => void;
  /** J-SESSION-draft: bumped when this composer should take focus (a fresh draft, a reopened
   *  session) — focusing only when the field is actually usable (not `disabled`). */
  readonly focusToken?: number;
  /** #220: pinned evidence attached by a Why? click (pending -> recorded/failed/denied). */
  readonly pinnedEvidence?: PinnedEvidenceChip;
  readonly onRemovePinnedEvidence?: () => void;
  /** #220: immediate authority feedback for a why lookup (denial/failure), beside the durable row. */
  readonly textDraft?: ReturnType<typeof composerText>;
  readonly whyAlert?: string;
}) {
  const [localText] = useState(composerText);
  const store = textDraft ?? localText;
  const message = useSyncExternalStore(store.subscribe, store.get, store.get);
  const setMessage = store.set;
  const [attachments, setAttachments] = useState<readonly PastedImage[]>([]);
  const [pasteNotice, setPasteNotice] = useState<string | undefined>(undefined);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Before the next keystroke, and at the end of words that came along.
  useLayoutEffect(() => {
    const field = textareaRef.current;
    if (focusToken === undefined || focusToken === 0 || disabled || !field) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }, [focusToken, disabled]);
  // A leaked object URL is invisible in the UI but pins the image bytes for the document's life, so
  // revoke on unmount as well as on removal (plan T02 step 2).
  useEffect(() => {
    return () => {
      setAttachments((current) => {
        revokeAll(current, (url) => URL.revokeObjectURL(url));
        return [];
      });
    };
  }, []);
  const removePasted = useCallback((id: string) => {
    setAttachments((current) => removeAttachment(current, id, (url) => URL.revokeObjectURL(url)));
    setPasteNotice(undefined);
  }, []);
  const assist = useComposerAssist({ draft: store, value: message, setValue: setMessage, textarea: textareaRef, notify: setPasteNotice });
  /** Preview-only paste handler (plan T02 step 3). Declines to `preventDefault` when the clipboard
   *  holds no image, so an ordinary text paste is never swallowed. */
  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      if (disabled) return;
      const files = [...(e.clipboardData?.items ?? [])]
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((f): f is File => f !== null);
      if (files.length === 0) return;
      const result = reducePaste(attachments, files, (f) => URL.createObjectURL(f as unknown as Blob));
      if (result.accepted.length === 0 && result.rejected.length === 0) return;
      // Only claim the paste when something actually happened; otherwise the browser's default text
      // handling should proceed.
      e.preventDefault();
      if (result.accepted.length > 0) setAttachments((current) => [...current, ...result.accepted]);
      const rejection = result.rejected[0];
      setPasteNotice(rejection?.message);
    },
    [attachments, disabled],
  );
  const submit = useCallback(() => {
    // Slice 2's teeth: the send path is `string`-only, so sending with an attachment present would
    // silently drop the image. Refuse, and say why rather than no-opping.
    if (attachmentsBlockSend(attachments)) {
      setPasteNotice("Remove the attached images before sending — they cannot be included in a message.");
      return;
    }
    const trimmed = message.trim();
    if (!trimmed) return;
    deliver(trimmed, message, onSend);
  }, [attachments, message, onSend, assist.prepare]);
  const busySubmit = useCallback(
    (behavior: SendBehavior) => {
      if (attachmentsBlockSend(attachments)) {
        setPasteNotice("Remove the attached images before sending — they cannot be included in a message.");
        return;
      }
      const trimmed = message.trim();
      if (!trimmed) return;
      deliver(trimmed, message, (text, steer) => onBusySubmit(text, steer ? "steer" : behavior));
    },
    [attachments, message, onBusySubmit, assist.prepare],
  );
  /** The last message still being prepared, and its draft: what is written there after it goes after it. */
  const preparing = useRef<{ readonly draft: unknown; readonly done: Promise<void> } | undefined>(undefined);
  /** Send what the composer's commands and mentions make of the message; keep the words if that fails. */
  function deliver(trimmed: string, typed: string, send: (text: string, steer: boolean) => void) {
    const finish = (prepared: Prepared) => {
      if (prepared.type === "handled") return;
      setPasteNotice(undefined);
      send(prepared.text, prepared.type === "steer");
    };
    const handedOver = store.handOver(typed);
    // Used up before anything runs: a command such as /new must not find itself still in the box.
    setMessage("");
    const prepared = assist.prepare(trimmed);
    const before = preparing.current?.draft === store ? preparing.current.done : undefined;
    if (!(prepared instanceof Promise) && (prepared.type === "handled" || !before)) { finish(prepared); return handedOver(); }
    // A "handled" result here is a project command, which has filled the composer again.
    const done: Promise<void> = (before ?? Promise.resolve()).then(() => prepared).then(
      finish,
      (error: unknown) => {
        setMessage([typed, store.get()].filter(Boolean).join("\n"));
        setPasteNotice(`Not sent: ${capabilityErrorMessage(error)}`);
      },
    ).finally(() => { handedOver(); if (preparing.current?.done === done) preparing.current = undefined; });
    preparing.current = { draft: store, done };
  }
  return (
    <div className="composer-card">
      {contextBar}
      {assist.popup}
      <textarea
        ref={textareaRef}
        aria-label={planMode ? "describe your task to generate plan" : "Message or run a task, / commands, @ files or sessions"}
        disabled={disabled}
        placeholder={
          disabled
            ? disabledReason ?? "Choose a workspace and model to start"
            : planMode
              ? "describe your task to generate plan"
              : "Message or run a task, / commands, @ files or sessions"
        }
        value={message}
        {...assist.inputProps}
        onChange={(e) => { setMessage(e.currentTarget.value); assist.onCaret(e.currentTarget.selectionStart); }}
        onSelect={(e) => assist.onCaret(e.currentTarget.selectionStart)}
        onPaste={handlePaste}
        onKeyDown={(e) => {
          // Keys that compose a character (IME) neither choose nor send.
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (assist.onKeyDown(e)) return;
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (sending) {
              // Cmd/Ctrl+Enter uses the other behavior (§11's description, verbatim semantics).
              busySubmit(e.ctrlKey || e.metaKey ? (sendBehavior === "queue" ? "steer" : "queue") : sendBehavior);
            } else {
              submit();
            }
          }
        }}
      />
      {attachments.length > 0 && (
        <div className="composer-attachments">
          {/* The limit notice is a limitation, not a promise: these images do not reach the model. */}
          <p className="composer-attachment-notice" role="status">
            {attachmentLimitNotice(attachments.length)}
          </p>
          <ul className="composer-attachment-strip" role="list" aria-label="Attached images">
            {attachments.map((attachment, index) => (
              <li key={attachment.id} className="composer-attachment">
                <img className="composer-attachment-thumb" src={attachment.previewUrl} alt="" />
                <span className="composer-attachment-name" title={attachment.name}>
                  {attachment.name}
                </span>
                <button
                  type="button"
                  className="icon-btn composer-attachment-remove"
                  aria-label={`Remove ${attachment.name}`}
                  onClick={() => removePasted(attachment.id)}
                >
                  ×
                </button>
                <span className="sr-only">{`attachment ${index + 1} of ${attachments.length}`}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {pinnedEvidence !== undefined && (
        <div className="composer-pinned-evidence" role="status">
          <span className="composer-pinned-evidence-label">Why? pinned evidence {pinnedEvidence.label}</span>
          <span className={`composer-pinned-evidence-status composer-pinned-evidence-${pinnedEvidence.status}`}>{pinnedEvidence.status}</span>
          {onRemovePinnedEvidence !== undefined && (
            <button type="button" className="icon-btn composer-pinned-evidence-remove" aria-label="Remove pinned evidence" onClick={onRemovePinnedEvidence}>
              ×
            </button>
          )}
        </div>
      )}
      {whyAlert !== undefined && (
        <p className="composer-why-alert" role="alert">
          {whyAlert}
        </p>
      )}
      {pasteNotice !== undefined && (
        <p className="composer-paste-notice" role="alert">
          {pasteNotice}
        </p>
      )}
      {doubtful !== undefined && doubtful.length > 0 && (
        <div className="composer-queued" role="status">
          <ul className="composer-queue-list" role="list" aria-label="Messages that may not have arrived">
            {doubtful.map((attempt) => (
              <li key={attempt.id} className="composer-queue-row">
                <span className="composer-queue-text" title={attempt.text}>{attempt.text.split("\n")[0]}</span>
                <span className="composer-queued-text">{attempt.status === "returned" ? "Not given to the agent" : "It is not known whether the agent got this"}</span>
                <button type="button" className="composer-queue-action" onClick={() => onSendAgain?.(attempt)}>Send again</button>
                <button type="button" className="composer-queue-action" onClick={() => onDiscard?.(attempt)}>Discard</button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {queued !== undefined && queued.length > 0 && (
        <div className="composer-queued" role="status">
          <span className="composer-queued-text">{queueNotice(queued.length)}</span>
          {held && <span className="composer-queued-held">{held}</span>}
          <ul className="composer-queue-list" role="list" aria-label="Queued messages">
            {queued.map((entry, index) => (
              <li key={entry.id} className="composer-queue-row">
                <span className="composer-queue-index" aria-hidden="true">{index + 1}</span>
                <span className="composer-queue-text" title={entry.text}>{entry.text.split("\n")[0] || "(empty)"}</span>
                {onSteerQueued !== undefined && (
                  <button
                    type="button"
                    className="composer-queue-action"
                    aria-label={`Steer queued message ${index + 1} into the running turn`}
                    onClick={() => onSteerQueued(entry)}
                  >
                    Steer
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Remove queued message ${index + 1}`}
                  onClick={() => onCancelQueued?.(entry.id)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="composer-toolbar">
        <AccessSlot>
          <MenuSelect
            ariaLabel={`Access mode, current: ${PERMISSION_LABELS[accessMode]}`}
            value={accessMode}
            disabled={disabled}
            options={PERMISSION_MODES.map((m) => ({ value: m, label: PERMISSION_LABELS[m] }))}
            onPick={onAccessModeChange}
          />
        </AccessSlot>
        {planMode && (
          <button type="button" className="plan-mode-toggle" aria-label="Plan mode on, press to turn off" onClick={onTogglePlanMode}>
            Plan
          </button>
        )}
        {modelControl ?? (
          <span className="composer-info-label" title="Model configured in Settings → Providers">
            {modelLabel ?? "No model"}
          </span>
        )}
        <div className="composer-spacer" />
        {sending ? (
          <button type="button" className="send-btn stop" aria-label="Stop generating" onClick={onStop}>
            <StopIcon />
          </button>
        ) : (
          <button
            type="button"
            className="send-btn"
            aria-label="Send message"
            disabled={disabled || message.trim().length === 0}
            onClick={submit}
          >
            <SendIcon />
          </button>
        )}
      </div>
      <div className="composer-stats">
        <span className="stat-chip">
          {turns} turn{turns === 1 ? "" : "s"} · {steps} step{steps === 1 ? "" : "s"}
        </span>
      </div>
    </div>
  );
}

/** One collapsed group of consecutive tool calls (plan T01, ported from PandaCode's folded header).
 *
 *  Collapsed by default so a multi-step turn reads as one line. The header is a `<button>` with
 *  `aria-expanded`, matching this codebase's disclosure convention (`TodoWidget` above) rather than
 *  `<details>`, so keyboard and screen-reader behaviour stays consistent with the rest of the app.
 *
 *  The summary is always visible and always states failures, so collapsing can never hide a problem:
 *  a refused `edit` is still surfaced separately by `AuthorityNotice`, which stays outside this
 *  component and always visible.
 */
export function ToolGroup({
  steps,
  defaultOpen = false,
}: {
  readonly steps: readonly ToolStepLike[];
  readonly defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const summary = summarizeToolRuns(steps);
  if (steps.length === 0) return null;
  const failed = summary.openFailures > 0;
  return (
    <div className={`tool-group${failed ? " tool-group-failed" : ""}`}>
      <button
        type="button"
        className="tool-group-header"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {summary.running && <span className="tool-group-spinner" aria-hidden="true" />}
        <span className="tool-group-summary">{summary.text}</span>
        {failed && (
          <span className="tool-group-failed-mark" aria-hidden="true">
            !
          </span>
        )}
      </button>
      {open && (
        <ul className="verbose-step-list tool-group-steps" aria-label="Tool call steps">
          {steps.map((entry) => (
            <li key={entry.toolCallId} className={entry.status === "failed" ? "verbose-step-failed" : undefined}>
              {toolStepLabelFor(entry.tool, entry.args)}
              {entry.status === "failed" && entry.error && <span className="verbose-step-error"> · Error: {entry.error}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Reality over narrative: a call the task's authority refused is always shown, whatever the
 *  Work details verbosity, because the agent's own summary may say otherwise. */
function AuthorityNotice({ steps }: { readonly steps?: readonly ToolEntry[] }) {
  const blocked = (steps ?? []).filter((e) => e.status === "failed" && /blocked by authority/.test(e.error ?? ""));
  if (blocked.length === 0) return null;
  return (
    <div className="authority-notice" role="alert">
      <strong>Blocked by the task&apos;s authority</strong>
      <ul>
        {blocked.map((e) => (
          <li key={e.toolCallId}>
            <span className="authority-notice-tool">{e.tool}</span> {(e.error ?? "").replace(/^Error: blocked by authority \(([^)]*)\): /, "$1: ")}
          </li>
        ))}
      </ul>
      <p>The blocked change was not made. Check the agent&apos;s summary against what actually happened.</p>
    </div>
  );
}

function MessageBubble({
  message,
  elapsedSeconds,
  turnNumber,
  onOpenReview,
  workDetails,
  currentAction,
  onRetry,
  onFork,
}: {
  readonly message: ChatMessage;
  readonly elapsedSeconds?: number;
  readonly turnNumber?: number;
  /** Offered on the latest failed turn: resend the preceding user message. */
  readonly onRetry?: () => void;
  /** Go on from before this message in a new conversation. */
  readonly onFork?: () => void;
  readonly onOpenReview?: (summary: EditSummary, turnNumber: number) => void;
  readonly workDetails?: WorkDetailsMode;
  /** D-22: the running tool's action label (trace projection), so the streaming status names
   *  what is happening instead of the vague "Deep diving". */
  readonly currentAction?: string;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);

  if (message.role === "system") {
    return (
      <div className="message message-system" role="status" data-event-ids={message.eventIds?.join(" ")}>
        {message.content}
      </div>
    );
  }

  if (message.role === "user") {
    return (
      <div className="message message-user" data-event-ids={message.eventIds?.join(" ")}>
        <div className="message-bubble">
          <div className="message-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(message.content) }} />
        </div>
        <div className="message-meta">
          <button type="button" className="meta-action" aria-label="Copy" title="Copy">
            <CopyIcon />
          </button>
          {onFork && (
            <button type="button" className="meta-action" aria-label="Fork from before this message" title="Fork from before this message" onClick={onFork}>
              <BranchIcon />
            </button>
          )}
          {message.at && <span className="meta-time">{message.at}</span>}
        </div>
      </div>
    );
  }

  return (
    <div className={`message message-assistant${message.failed ? " message-failed" : ""}`} data-event-ids={message.eventIds?.join(" ")}>
      {message.streaming ? (
        <div className="message-status-row">
          <span className="status-pill status-streaming" role="status">
            <span className="sr-only">{currentAction ? `${currentAction} · ${elapsedSeconds ?? 0}s` : `Deep diving for ${elapsedSeconds ?? 0}s`}</span>
          </span>
          <span className="took-btn" aria-hidden="true">{currentAction ?? `Deep diving for ${elapsedSeconds ?? 0}s`}</span>
        </div>
      ) : (
        <div className="message-status-row">
          {/* Critic round-3 P2: reference's "Stopped" line carries no leading dot (unlike
           *  "Worked"/"Failed") — `status-cancelled` keeps the accessible status text but removes
           *  the visual indicator. */}
          <span
            className={`status-pill${message.failed ? " status-failed" : ""}${message.cancelled ? " status-cancelled" : ""}${message.failed ? " disabled" : ""}`}
            role="status"
          >
            <span className="sr-only">{message.failed ? "Failed" : message.cancelled ? "Stopped" : "Worked"}</span>
          </span>
          {/* T11 (J-H-cancellation): a disabled "Stopped" chip in place of the duration badge —
           *  matches reference/observations/aria/19-cancelled.desktop.txt's `button "Stopped"
           *  [disabled]` (no "Took Ns" text on a cancelled turn). */}
          <button type="button" className="took-btn" disabled>
            {message.cancelled ? "Stopped" : `Took ${Math.max(0, Math.round((message.tookMs ?? 0) / 1000))}s`}
          </button>
        </div>
      )}
      {message.failed && message.retryCount !== undefined && (
        <RetryDisclosure
          retries={[{ attempt: message.retryCount, maxRetries: 5, code: message.failureCode ?? "", message: message.failureMessage ?? "", receivedAt: 0 }]}
          elapsedSeconds={Math.max(0, Math.round((message.tookMs ?? 0) / 1000))}
        />
      )}
      <div className="message-divider" />
      {/* Collapsed tool activity (plan T01). Consecutive calls fold into one group whose summary
       *  names the work; "Verbose" Work details means "groups start open", not "no grouping".
       *  Grouping is per-turn and per-run: a narration boundary breaks a run, so a group can never
       *  span an intervening assistant message. */}
      {message.steps && message.steps.length > 0 && (
        <div className="tool-groups">
          {groupToolRuns<ToolStepLike>(message.steps, toolStepKey, DEFAULT_TOOL_RUN_CAP).map((run) =>
            run.kind === "tools" ? (
              <ToolGroup key={run.key} steps={run.items} defaultOpen={workDetails === "verbose"} />
            ) : (
              // A narration boundary renders as its own plain row, never as a group child.
              // NOTE: unreachable for `message.steps` today — every `ToolEntry` carries a
              // `toolCallId`, so `toolStepKey` never returns `undefined` for a settled turn. The
              // branch exists because `groupToolRuns` supports heterogeneous entries (the donor's
              // live activity stream interleaves narration with calls); it is exercised by the
              // unit tests, not by this call site.
              <div key={`narration-${run.item.toolCallId}`} className="tool-group-narration">
                {toolStepLabelFor(run.item.tool, run.item.args)}
              </div>
            ),
          )}
        </div>
      )}
      <div className="message-body" ref={bodyRef} dangerouslySetInnerHTML={{ __html: renderMarkdown(message.content) }} />
      <CodeBlocks containerRef={bodyRef} />
      <AuthorityNotice steps={message.steps} />
      {onOpenReview && (message.editSummaries?.length ?? 0) > 0 ? (
        <TurnChangesCard summaries={message.editSummaries!} turnNumber={turnNumber ?? 1} onOpenReview={onOpenReview} />
      ) : message.editSummary && onOpenReview ? (
        <EditDiff summary={message.editSummary} turnNumber={turnNumber ?? 1} onOpenReview={onOpenReview} />
      ) : null}
      {message.failed && message.failureMessage && <FailureBlock code={message.failureCode ?? ""} message={message.failureMessage} {...(onRetry ? { onRetry } : {})} />}
      {!message.failed && !message.streaming && (
        <div className="message-actions">
          {message.cancelled && <span className="cancelled-tag">Stopped</span>}
          <button type="button" className="meta-action" aria-label="Copy" title="Copy">
            <CopyIcon />
          </button>
          {message.at && <span className="meta-time">{message.at}</span>}
        </div>
      )}
    </div>
  );
}

/** Usage pass U3 (§12): the "Add workspace" dialog — the same path-input + `workspace.select`
 *  flow the no-workspace chooser uses, opened from the sidebar header's "Add workspace" button or
 *  the hero menu's "Add workspace…". (The reference's full directory-browser dialog is out of scope
 *  this pass — docs/known-gaps.md.) */
type WorkspaceInvoke = (capability: string, input: unknown) => Promise<unknown>;

/** How often the event stream has been lost. Counted from the stream itself: it is "reconnecting" too briefly for a
 *  render to see. */
function useConnectionCount(): number {
  const client = useCognate();
  const [lost, setLost] = useState(0);
  useEffect(() => client.status.subscribe(() => { if (client.status.get() === "reconnecting") setLost((n) => n + 1); }), [client]);
  return lost;
}

export async function selectWorkspaceForExecution(
  invoke: WorkspaceInvoke,
  path: string,
  mode: "local" | "contained",
  inspection: ContainmentInspection | undefined,
): Promise<void> {
  if (mode === "contained") {
    if (inspection?.configured !== true || inspection.platformSupported !== true) {
      throw new Error(inspection?.reason ?? "Linux child containment is not available.");
    }
    await invoke("workspace.contained.select", { path });
    return;
  }
  // "Read only for agents" is what the form said; the server refuses it if that is no longer so.
  const readOnly = inspection !== undefined && inspection.executionPosture !== "uncontained-local";
  await invoke("workspace.select", { path, ...(readOnly ? { agents: "read-only" } : {}) });
}

/** The local workspace picker. A folder is opened sandboxed once this computer is ready for it, and read only until
 *  then; under the explicit uncontained-local posture it stays local. */
export function LocalWorkspaceForm({
  invoke,
  onClose,
}: {
  readonly invoke: WorkspaceInvoke;
  readonly onClose: () => void;
}) {
  const [path, setPath] = useState("");
  const choice = useExecutionChoice(invoke);
  const { mode, inspection, known } = choice;
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const submit = useCallback(async () => {
    setBusy(true);
    setError(undefined);
    try {
      await selectWorkspaceForExecution(invoke, path, mode, inspection);
      onClose();
    } catch (err) {
      setError(workspaceErrorText(err));
      setBusy(false);
    }
  }, [inspection, invoke, mode, onClose, path]);

  return (
    <>
      <p className="settings-description">Choose a folder for the agent to read and edit files in.</p>
      {/* J-WS-directory-discovery: folder completion from the *selected execution world* — for the
          local tab that is this machine; typing a partial path shows matching folders, keyboard
          (arrows + Tab/Enter) and pointer both complete, and pasting a full path still works. */}
      <DirectoryField
        worldId="local"
        label="Workspace directory path"
        placeholder="/path/to/project"
        value={path}
        onChange={setPath}
        invoke={invoke}
        onSubmit={() => {
          if (path.trim() && !busy && known) void submit();
        }}
        hint="This computer — start typing a folder path to see matches."
      />
      <ExecutionChoice invoke={invoke} choice={choice} />
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <div className="modal-actions">
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn-primary" disabled={busy || !known || path.trim().length === 0} onClick={() => void submit()}>
          Open
        </button>
      </div>
    </>
  );
}

/** Capability calls for the folder pickers: opening a folder also takes the person to it. */
function useWorkspaceInvoke(): WorkspaceInvoke {
  const client = useCognate();
  return useCallback<WorkspaceInvoke>(
    (capability, input) => capability === "workspace.select" || capability === "workspace.contained.select"
      ? chooseWorkspace(client, input as { path: string }, { capability })
      : client.invoke(capability, input as never) as unknown as Promise<unknown>,
    [client],
  );
}

function AddWorkspaceDialog({ onClose }: { readonly onClose: () => void }) {
  const [place, setPlace] = useState<"local" | "ssh" | "wsl">("local");
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose);
  const invoke = useWorkspaceInvoke();
  const places = [["local", "This computer"], ["ssh", "SSH"], ["wsl", "WSL"]] as const;
  return (
    <div className="modal-backdrop modal-backdrop-stacked">
      <div className="modal workspace-dialog" role="dialog" aria-modal="true" aria-labelledby="add-workspace-heading" tabIndex={-1} ref={dialogRef}>
        <DialogHeader title="Add workspace" titleId="add-workspace-heading" closeLabel="add workspace" onClose={onClose} />
        <div role="tablist" aria-label="Where the workspace lives" className="rw-tabs">
          {places.map(([id, text], i) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`ws-place-${id}`}
              aria-selected={place === id}
              aria-controls="ws-place-panel"
              tabIndex={place === id ? 0 : -1}
              className="rw-tab"
              onClick={() => setPlace(id)}
              onKeyDown={(e) => {
                if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
                e.preventDefault();
                const next = places[(i + (e.key === "ArrowRight" ? 1 : places.length - 1)) % places.length]![0];
                setPlace(next);
                requestAnimationFrame(() => document.getElementById(`ws-place-${next}`)?.focus());
              }}
            >
              {text}
            </button>
          ))}
        </div>
        <div role="tabpanel" id="ws-place-panel" aria-labelledby={`ws-place-${place}`}>
          {place === "local" ? (
            <LocalWorkspaceForm invoke={invoke} onClose={onClose} />
          ) : place === "ssh" ? (
            <>
              <p className="settings-description">Work in a folder on another machine over SSH. Files and commands stay on that machine.</p>
              <SshWorkspaceForm onAdded={onClose} />
            </>
          ) : (
            <>
              <p className="settings-description">Work in a folder inside a WSL distribution on this machine.</p>
              <WslWorkspaceForm onAdded={onClose} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Delete-workspace confirmation: names the workspace, states what is and is not touched. */
function DeleteWorkspaceDialog({
  workspace,
  onClose,
}: {
  readonly workspace: { readonly id: string; readonly title: string; readonly root: string; readonly sessionCount: number };
  readonly onClose: () => void;
}) {
  const client = useCognate();
  const toast = useToast();
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose);
  const confirm = useCallback(async () => {
    setBusy(true);
    try {
      await client.invoke("workspace.delete", { workspaceId: workspace.id } as never);
      toast.show(`Removed workspace "${workspace.title}"`);
      onClose();
    } catch (err) {
      setBusy(false);
      setError(workspaceErrorText(err));
    }
  }, [client, toast, workspace, onClose]);
  return (
    <div className="modal-backdrop modal-backdrop-stacked">
      <div className="modal workspace-dialog" role="dialog" aria-modal="true" aria-labelledby="delete-workspace-heading" tabIndex={-1} ref={dialogRef}>
        <DialogHeader title={`Delete workspace “${workspace.title}”?`} titleId="delete-workspace-heading" closeLabel="delete workspace" onClose={onClose} />
        <p className="dialog-copy">
          This removes <strong>{workspace.title}</strong>{workspace.sessionCount > 0 ? <> and its {workspace.sessionCount === 1 ? "1 conversation" : `${workspace.sessionCount} conversations`}</> : null} from the sidebar. Files in <code>{workspace.root}</code> are not touched, and you can add the folder again later.
        </p>
        {error && <p role="alert" className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="button" className="btn-danger" disabled={busy} onClick={() => void confirm()}>Delete workspace</button>
        </div>
      </div>
    </div>
  );
}

/** Usage pass U3 (§12): the per-workspace "Rename" dialog — writes the durable `workspace.rename`
 *  capability; the `workspaces` projection round trip updates the sidebar row. */
function RenameWorkspaceDialog({
  workspace,
  onClose,
}: {
  readonly workspace: { readonly id: string; readonly title: string };
  readonly onClose: () => void;
}) {
  const client = useCognate();
  const toast = useToast();
  const [title, setTitle] = useState(workspace.title);
  const [error, setError] = useState<string | undefined>(undefined);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose);
  const submit = useCallback(async () => {
    try {
      await client.invoke("workspace.rename", { workspaceId: workspace.id, title } as never);
      toast.show("Workspace renamed");
      onClose();
    } catch (err) {
      setError(workspaceErrorText(err));
    }
  }, [client, toast, workspace.id, title, onClose]);
  return (
    <div className="modal-backdrop modal-backdrop-stacked">
      <div className="modal workspace-dialog" role="dialog" aria-modal="true" aria-labelledby="rename-workspace-heading" tabIndex={-1} ref={dialogRef}>
        <DialogHeader title="Rename workspace" titleId="rename-workspace-heading" closeLabel="rename workspace" onClose={onClose} />
        <input aria-label="Workspace name" value={title} onChange={(e) => setTitle(e.currentTarget.value)} onKeyDown={(e) => {
          if (e.key === "Enter" && title.trim()) void submit();
        }} autoFocus />
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn-primary" disabled={!title.trim()} onClick={() => void submit()}>
            Rename
          </button>
        </div>
      </div>
    </div>
  );
}

/** J-SESSION-rename: the per-session "Rename" dialog — writes the durable `session.rename` capability. */
function RenameSessionDialog({ session, onClose }: { readonly session: { readonly id: string; readonly title: string }; readonly onClose: () => void }) {
  const client = useCognate();
  const toast = useToast();
  const [title, setTitle] = useState(session.title === "New Session" ? "" : session.title);
  const [error, setError] = useState<string | undefined>(undefined);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose);
  const submit = useCallback(async () => {
    try {
      await client.invoke("session.rename", { sessionId: session.id, title } as never);
      toast.show("Session renamed");
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  }, [client, toast, session.id, title, onClose]);
  return (
    <div className="modal-backdrop modal-backdrop-stacked">
      <div className="modal workspace-dialog" role="dialog" aria-modal="true" aria-labelledby="rename-session-heading" tabIndex={-1} ref={dialogRef}>
        <DialogHeader title="Rename session" titleId="rename-session-heading" closeLabel="rename session" onClose={onClose} />
        <input aria-label="Session name" value={title} maxLength={120} placeholder="Name this session" onChange={(e) => setTitle(e.currentTarget.value)} onKeyDown={(e) => {
          if (e.key === "Enter" && title.trim()) void submit();
        }} autoFocus />
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn-primary" disabled={!title.trim()} onClick={() => void submit()}>
            Rename
          </button>
        </div>
      </div>
    </div>
  );
}

/** The session header's agent-preset selector (usage pass U4, §15): the mode badge is a menu button
 *  labelled with the session's current preset ("Standard mode" / "PTC mode" / "Minimal mode"); a
 *  pick applies to the session's NEXT turn (the composer sends `AgentCodingInput.preset`). The
 *  current value comes from the `sessions` projection's folded `mode` field (last run's preset,
 *  or the approval-derived sticky "ptc" fallback for direct-API sessions); `fallback` is the
 *  settings default for sessions that have not run a turn yet. */
function PresetMenu({
  current,
  fallback,
  onPick,
}: {
  readonly current: AgentPreset | undefined;
  readonly fallback: AgentPreset;
  readonly onPick: (preset: AgentPreset) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const value = current ?? fallback;
  return (
    <div className="preset-menu-wrap" ref={ref}>
      <button type="button" className="mode-badge mode-badge-btn" aria-label={`Agent preset, current: ${AGENT_PRESET_LABELS[value]}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {(() => {
          const words = AGENT_PRESET_LABELS[value].split(" ");
          return words.length > 1 ? (
            <>
              {words.slice(0, -1).join(" ")}
              <span className="preset-label-suffix"> {words[words.length - 1]}</span>
            </>
          ) : (
            AGENT_PRESET_LABELS[value]
          );
        })()}
      </button>
      {open && (
        <div role="menu" className="workspace-actions-menu preset-menu">
          {AGENT_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              role="menuitem"
              aria-checked={preset === value}
              title={PRESET_DETAILS[preset]}
              onClick={() => {
                onPick(preset);
                setOpen(false);
              }}
            >
              {AGENT_PRESET_LABELS[preset]}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Presentational body of the sidebar Plugins panel — data and callbacks as props, so the status
 *  words, the refresh line, the "only render a control that acts" toggle rule and the install /
 *  refusal outcomes are assertable without a client. Serves `j_plg_install` (T11). */
export function PluginsPanelBody({
  detail,
  catalog,
  loading,
  error,
  refreshedAt,
  outcome,
  pending,
  addOpen,
  enabledKeys,
  onClose,
  onOpenDetail,
  onCloseDetail,
  onRefresh,
  onOpenAdd,
  onCloseAdd,
  onInstall,
  onToggle,
  onOpenModelSettings,
}: {
  /** Opens Settings > Models; offered on the model-provider plugin's detail. */
  readonly onOpenModelSettings?: () => void;
  readonly detail: PluginView | undefined;
  readonly catalog: PluginCatalogResult | undefined;
  readonly loading: boolean;
  readonly error: string | undefined;
  readonly refreshedAt: string | undefined;
  readonly outcome: string | undefined;
  readonly pending: string | undefined;
  readonly addOpen: boolean;
  readonly enabledKeys: ReadonlySet<string>;
  readonly onClose: () => void;
  readonly onOpenDetail: (id: string) => void;
  readonly onCloseDetail: () => void;
  readonly onRefresh: () => void;
  readonly onOpenAdd: () => void;
  readonly onCloseAdd: () => void;
  readonly onInstall: (pluginId: string, install: boolean) => void;
  readonly onToggle: (pluginId: string, next: boolean) => void;
}) {
  return (
    <div className="plugins-panel" role="region" aria-label="Plugins">
      <div className="plugins-panel-header">
        <div>
          <h1>{detail ? detail.name : "Plugins"}</h1>
          <p className="settings-description">
            {detail ? "Plugin detail" : "Add and manage plugins"}
            {catalog && !detail ? ` · ${catalog.views.length} in ${catalog.sources.length} source${catalog.sources.length === 1 ? "" : "s"}` : ""}
          </p>
        </div>
        <div className="plugins-panel-actions">
          {detail ? (
            <button type="button" onClick={onCloseDetail}>
              ← All plugins
            </button>
          ) : (
            <>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Refresh plugin list${refreshedAt ? `, last refreshed ${refreshedAt}` : ""}`}
                disabled={loading}
                onClick={onRefresh}
              >
                ⟳
              </button>
              <button type="button" className="btn-primary" onClick={onOpenAdd}>
                <PlusIcon /> Add plugin
              </button>
            </>
          )}
          <CloseButton label="plugins panel" onClick={onClose} />
        </div>
      </div>

      {refreshedAt && !detail && (
        <p className="plugins-status" role="status">
          Refreshed {refreshedAt}
        </p>
      )}
      {loading && !catalog && <p className="empty-state small">Loading plugins…</p>}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {outcome && (
        <p role="status" className="plugins-status">
          {outcome}
        </p>
      )}

      {detail ? (
        <div className="plugin-detail">
          <p className="plugin-detail-description">{detail.description}</p>
          <dl className="plugin-detail-facts">
            <dt>Identifier</dt>
            <dd>
              <code>{detail.id}</code>
            </dd>
            <dt>Lifecycle</dt>
            <dd>{detail.lifecycle}</dd>
            <dt>Status</dt>
            <dd>{STATUS_LABELS[detail.status]}</dd>
            {detail.implementation.kind === "tool" && (
              <>
                <dt>Tool</dt>
                <dd>
                  <code>{detail.implementation.tool}</code>
                </dd>
              </>
            )}
            {detail.presets && detail.presets.length > 0 && (
              <>
                <dt>Composed by</dt>
                <dd>{detail.presets.join(", ")} preset{detail.presets.length === 1 ? "" : "s"}</dd>
              </>
            )}
          </dl>
          {detail.reason && <p className="plugin-detail-reason">{detail.reason}</p>}
          <div className="plugin-detail-actions">
            {detail.id === "model-provider" && onOpenModelSettings && (
              <button type="button" className="btn-primary" onClick={onOpenModelSettings}>
                Configure in Settings → Providers
              </button>
            )}
            {detail.lifecycle === "optional" &&
              (detail.status === "installed" ? (
                <button type="button" disabled={pending !== undefined} onClick={() => onInstall(detail.id, false)}>
                  {pending === detail.id ? "Removing…" : "Uninstall"}
                </button>
              ) : (
                <button type="button" className="btn-primary" disabled={pending !== undefined} onClick={() => onInstall(detail.id, true)}>
                  {pending === detail.id ? "Installing…" : "Install"}
                </button>
              ))}
          </div>
        </div>
      ) : (
        <>
          <h3>Official</h3>
          <ul className="plugins-list" aria-label="Official plugins">
            {catalog?.views.map((p) => (
              <li key={p.id}>
                <div className="plugin-row">
                  <div className="plugin-row-text">
                    <strong>{p.name}</strong>
                    <span className="plugin-description">{p.description}</span>
                    <span className="plugin-status-line">{STATUS_LABELS[p.status]}</span>
                  </div>
                  <div className="plugin-row-actions">
                    <button type="button" aria-label={`View ${p.name}`} onClick={() => onOpenDetail(p.id)}>
                      View
                    </button>
                    {p.toggleable && p.implementation.kind === "settings-toggle" ? (
                      <button
                        type="button"
                        role="switch"
                        aria-checked={optionalPluginEnabled(enabledKeys, p)}
                        aria-label={`Enable ${p.name}`}
                        onClick={() => onToggle(p.implementation.kind === "settings-toggle" ? p.implementation.key : p.id, !optionalPluginEnabled(enabledKeys, p))}
                        title={optionalPluginEnabled(enabledKeys, p) ? "On — switch off to stop it" : "Off — switch on to start it"}
                        className="settings-switch"
                      />
                    ) : (
                      <span className="plugin-not-toggleable" title={p.reason}>
                        {p.reason}
                      </span>
                    )}
                  </div>
                </div>
              </li>
            ))}
            {catalog && catalog.views.length === 0 && <p className="empty-state small">This deployment's catalog is empty.</p>}
          </ul>
        </>
      )}

      {addOpen && (
        <AddPluginDialog
          installable={catalog?.installable ?? []}
          installed={new Set(catalog?.records.map((r) => r.pluginId) ?? [])}
          busy={pending}
          onInstall={(id) => onInstall(id, true)}
          onClose={onCloseAdd}
        />
      )}
    </div>
  );
}

/** The sidebar "Plugins" global panel (usage pass U4 §14, checkpoint 25b; made real in T11).
 *
 *  Every row is now backed by the server-authoritative `plugin.catalog`: lifecycle decides whether
 *  a switch may exist at all (see `src/plugins.ts`), so nothing renders that would do nothing.
 *  Refresh re-queries the registry; "Add plugin" installs through `plugin.install`; View opens the
 *  `#plugins/<id>` route, which survives Back, Forward and reload. */
function PluginsPanel({
  detailId,
  onClose,
  onOpenDetail,
  onCloseDetail,
  onOpenModelSettings,
}: {
  readonly onOpenModelSettings?: () => void;
  /** From the `#plugins/<id>` hash route. `undefined` is the list view. */
  readonly detailId: string | undefined;
  readonly onClose: () => void;
  readonly onOpenDetail: (id: string) => void;
  readonly onCloseDetail: () => void;
}) {
  const client = useCognate();
  const settings = useGeneralSettings();
  const [catalog, setCatalog] = useState<PluginCatalogResult | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);
  const [refreshedAt, setRefreshedAt] = useState<string | undefined>(undefined);
  const [addOpen, setAddOpen] = useState(false);
  const [pending, setPending] = useState<string | undefined>(undefined);
  const [outcome, setOutcome] = useState<string | undefined>(undefined);

  const enabledKeys = useMemo(() => {
    const entries = Object.entries(settings.plugins ?? {}).filter(([, on]) => on);
    return new Set(entries.map(([k]) => k));
  }, [settings.plugins]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const result = (await client.invoke("plugin.catalog", {})) as unknown as PluginCatalogResult;
      setCatalog(result);
      setRefreshedAt(new Date().toLocaleTimeString());
    } catch (err) {
      setError(workspaceErrorText(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const runInstall = useCallback(
    async (pluginId: string, install: boolean) => {
      setPending(pluginId);
      setOutcome(undefined);
      try {
        const result = (await client.invoke(install ? "plugin.install" : "plugin.uninstall", { pluginId } as never)) as unknown as {
          readonly ok?: boolean;
          readonly message?: string;
        };
        setOutcome(result.message ?? (result.ok ? "Done." : "The request was refused."));
        await load();
      } catch (err) {
        setOutcome(err instanceof Error ? err.message : String(err));
      } finally {
        setPending(undefined);
      }
    },
    [client, load],
  );

  const detail = detailId === undefined ? undefined : catalog?.views.find((v) => v.id === detailId);

  return (
    <PluginsPanelBody
      detail={detail}
      catalog={catalog}
      loading={loading}
      error={error}
      refreshedAt={refreshedAt}
      outcome={outcome}
      pending={pending}
      addOpen={addOpen}
      enabledKeys={enabledKeys}
      onClose={onClose}
      onOpenDetail={onOpenDetail}
      onCloseDetail={onCloseDetail}
      {...(onOpenModelSettings ? { onOpenModelSettings } : {})}
      onRefresh={() => void load()}
      onOpenAdd={() => setAddOpen(true)}
      onCloseAdd={() => setAddOpen(false)}
      onInstall={(pluginId, install) => void runInstall(pluginId, install)}
      onToggle={(pluginKey, next) => {
        void client
          .invoke("settings.changePlugin", { plugins: { [pluginKey]: next } } as never)
          .catch((e) => console.error("settings.changePlugin failed", e));
      }}
    />
  );
}

/** Plain-language status for each lifecycle outcome — never colour alone. */
const STATUS_LABELS: Readonly<Record<PluginStatus, string>> = {
  "always-on": "Always on",
  "composes-tools": "Composed by presets",
  installed: "Installed",
  available: "Not installed",
  inert: "Installed, inert",
};

/** "Add plugin" (T11): a picker over the ids the registry declares installable. Installs are
 *  reported back verbatim, including an inert install or a refusal. */
function AddPluginDialog({
  installable,
  installed,
  busy,
  onInstall,
  onClose,
}: {
  readonly installable: readonly string[];
  readonly installed: ReadonlySet<string>;
  readonly busy: string | undefined;
  readonly onInstall: (id: string) => void;
  readonly onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose);
  const candidates = installable.filter((id) => !installed.has(id));
  return (
    <div className="modal-backdrop modal-backdrop-stacked">
      <div className="modal add-plugin-dialog" role="dialog" aria-modal="true" aria-labelledby="add-plugin-heading" tabIndex={-1} ref={dialogRef}>
        <DialogHeader title="Add plugin" titleId="add-plugin-heading" closeLabel="add plugin" onClose={onClose} />
        <div className="add-plugin-body">
          {candidates.length === 0 ? (
            <p className="empty-state small">Everything this deployment offers is already installed.</p>
          ) : (
            <ul className="plugins-list">
              {candidates.map((id) => {
                const entry = catalogEntry(id);
                return (
                  <li key={id}>
                    <div className="plugin-row">
                      <div className="plugin-row-text">
                        <strong>{entry?.name ?? id}</strong>
                        <span className="plugin-description">{entry?.description ?? ""}</span>
                      </div>
                      <div className="plugin-row-actions">
                        <button type="button" disabled={busy !== undefined} onClick={() => onInstall(id)}>
                          {busy === id ? "Installing…" : "Install"}
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

/** Usage pass U5 (reference-behavior-matrix.md SS13): the session's trace row from the public
 *  `session-trace` projection — live during a run, durable after a reload (the projection re-folds
 *  from durable Cognate events). */
function useSessionTrace(sessionId: string | undefined): TraceRow | undefined {
  const rows = useProjection("session-trace");
  return useMemo(() => {
    if (!sessionId) return undefined;
    const found = rows?.find((r) => r.key === `trace/${sessionId}`);
    return found ? (found.value as unknown as TraceRow) : undefined;
  }, [rows, sessionId]);
}

function toolDurationMs(tool: TraceTool): number | undefined {
  if (!tool.completedAt) return undefined;
  return Math.max(0, Date.parse(tool.completedAt) - Date.parse(tool.startedAt));
}

function requestDurationMs(request: TraceRequest, turn: TraceTurn): number | undefined {
  // Approximate: the request ends when the next trace event after it was recorded (the turn's
  // last event is the cheapest deterministic bound). Tool rows carry exact durations instead.
  const after = [...turn.tools.map((t) => t.startedAt), ...turn.tools.map((t) => t.completedAt ?? "")].filter((t) => t.length > 0).map((t) => Date.parse(t)).sort((a, b) => a - b);
  const start = Date.parse(request.startedAt);
  const end = after.find((t) => t > start);
  return end === undefined ? undefined : end - start;
}

/** Format a duration the way the reference's trajectory rows show it ("1,408 ms"). */
function formatDurationMs(ms: number): string {
  return `${ms.toLocaleString("en-US")} ms`;
}

/** Usage pass U7 (reference-behavior-matrix.md §SS13 checkpoint 24): the trajectory timeline —
 *  a horizontal duration bar per lane (Input / Model / Tools) above the table, positioned from
 *  the events' own timestamps. Input marks where each turn begins (the turn's first recorded
 *  event), Model spans each recorded `model.generate` invocation, Tools spans each tool call's
 *  start→end. Colors are the app's identity (cobalt user / violet model / amber tools), not the
 *  reference's palette. Returns undefined when the trace has no timestamped events yet. */
function buildTrajectoryTimeline(trace: TraceRow | undefined): { readonly lanes: { readonly label: string; readonly cls: string; readonly segs: readonly { readonly left: number; readonly width: number }[] }[] } | undefined {
  if (!trace || trace.turns.length === 0) return undefined;
  const input: { start: number }[] = [];
  const model: { start: number; end?: number }[] = [];
  const tools: { start: number; end?: number }[] = [];
  for (const turn of trace.turns) {
    const starts = [...turn.requests.map((r) => Date.parse(r.startedAt)), ...turn.tools.map((t) => Date.parse(t.startedAt))].filter(Number.isFinite);
    if (starts.length > 0) input.push({ start: Math.min(...starts) });
    for (const request of turn.requests) {
      const start = Date.parse(request.startedAt);
      if (!Number.isFinite(start)) continue;
      const duration = requestDurationMs(request, turn);
      model.push({ start, end: duration !== undefined && duration > 0 ? start + duration : undefined });
    }
    for (const tool of turn.tools) {
      const start = Date.parse(tool.startedAt);
      if (!Number.isFinite(start)) continue;
      const duration = toolDurationMs(tool);
      tools.push({ start, end: duration !== undefined && duration > 0 ? start + duration : undefined });
    }
  }
  const all = [...input.map((e) => e.start), ...model.flatMap((e) => [e.start, e.end ?? e.start]), ...tools.flatMap((e) => [e.start, e.end ?? e.start])];
  if (all.length === 0) return undefined;
  const min = Math.min(...all);
  const max = Math.max(...all);
  const span = Math.max(max - min, 1);
  const place = (start: number, end?: number): { left: number; width: number } => {
    const left = ((start - min) / span) * 100;
    const width = end !== undefined ? Math.max(((end - start) / span) * 100, 0.6) : 1.2;
    return { left: Math.min(left, 99.4), width: Math.min(width, 100 - Math.min(left, 99.4)) };
  };
  return {
    lanes: [
      { label: "Input", cls: "tl-input", segs: input.map((e) => place(e.start)) },
      { label: "Model", cls: "tl-model", segs: model.map((e) => place(e.start, e.end)) },
      { label: "Tools", cls: "tl-tools", segs: tools.map((e) => place(e.start, e.end)) },
    ],
  };
}

/** The Trajectory tab (SS13, checkpoints 24*): toolbar (Collapse turns / Search trajectory), a
 *  role-badged trace table (USER rows, ASSISTANT "Request #N" rows, TOOL `tool{args} -> result`
 *  rows), and the right-hand "Event details" panel (TOOL: Summary/Payload/Result/Schema/Timing;
 *  Request: Summary/Options/Timing). Structurally per the pinned reference; the timeline strip and
 *  the Calls toggle are approximated (docs/known-gaps.md). The SYSTEM row kind exists in the data model
 *  but this app sends no system prompt, so no SYSTEM rows appear — honest, not invented. */
function TrajectoryView({
  trace,
  onSelect,
}: {
  readonly trace: TraceRow | undefined;
  readonly onSelect: (detail: { readonly kind: "request" | "tool"; readonly turnIndex: number; readonly requestNumber?: number; readonly toolCallId?: string }) => void;
}) {
  const [collapseTurns, setCollapseTurns] = useState(false);
  const [collapseCalls, setCollapseCalls] = useState(false);
  const [actualDuration, setActualDuration] = useState(false);
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const turnMatches = (turn: TraceTurn) =>
    q.length === 0 ||
    turn.userText.toLowerCase().includes(q) ||
    turn.requests.some((r) => (r.responseText ?? "").toLowerCase().includes(q) || (r.failure ?? "").toLowerCase().includes(q)) ||
    turn.tools.some((t) => t.tool.toLowerCase().includes(q) || t.args.toLowerCase().includes(q) || (t.result ?? "").toLowerCase().includes(q) || (t.error ?? "").toLowerCase().includes(q));
  const timeline = buildTrajectoryTimeline(trace);
  return (
    <div className="trajectory-view">
      <div className="trajectory-toolbar" role="toolbar" aria-label="Trajectory toolbar">
        <button type="button" aria-pressed={actualDuration} aria-label="Use actual duration" onClick={() => setActualDuration((v) => !v)}>
          Duration
        </button>
        <button type="button" aria-pressed={collapseTurns} aria-label={collapseTurns ? "Expand turns" : "Collapse turns"} onClick={() => setCollapseTurns((v) => !v)}>
          Turns
        </button>
        <button type="button" aria-pressed={collapseCalls} aria-label={collapseCalls ? "Expand calls" : "Collapse calls"} onClick={() => setCollapseCalls((v) => !v)}>
          Calls
        </button>
        <input type="search" aria-label="Search trajectory" placeholder="Search" value={query} onChange={(e) => setQuery(e.currentTarget.value)} />
      </div>
      {timeline !== undefined && (
        <div className="trajectory-timeline" role="region" aria-label="Trajectory timeline">
          {timeline.lanes.map((lane) => (
            <div key={lane.label} className="trajectory-timeline-row">
              <span className="trajectory-timeline-label">{lane.label}</span>
              <span className={`trajectory-timeline-track ${lane.cls}`}>
                {lane.segs.map((seg, i) => (
                  <span key={i} className="trajectory-timeline-seg" style={{ left: `${seg.left}%`, width: `${seg.width}%` }} />
                ))}
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="trajectory-table" role="table" aria-label="Execution trace">
        {!trace || trace.turns.length === 0 ? (
          <p className="empty-state small">No trace yet for this session.</p>
        ) : (
          trace.turns.filter(turnMatches).map((turn) =>
            collapseTurns ? (
              <div key={turn.index} role="row" className="trace-row trace-collapsed">
                <span className="trace-role-badge">Turn {turn.index}</span>
                <span className="trace-cell">
                  Collapsed turn summary, {turn.requests.length + turn.tools.length} steps · {turn.tools.length} tool call{turn.tools.length === 1 ? "" : "s"}
                </span>
              </div>
            ) : (
              <div key={turn.index} role="rowgroup" className="trace-turn">
                <div role="row" className="trace-row">
                  <span className="trace-role-badge role-user">USER</span>
                  <span className="trace-cell">{turn.userText}</span>
                </div>
                {turn.requests.map((request) => (
                  <div key={`req-${request.requestNumber}`} role="row" className="trace-row">
                    <span className="trace-role-badge">
                      <button type="button" className="trace-request-btn" onClick={() => onSelect({ kind: "request", turnIndex: turn.index, requestNumber: request.requestNumber })}>
                        Request #{request.requestNumber}
                      </button>
                      ASSISTANT
                    </span>
                    <span className="trace-cell">
                      {request.responseText ? request.responseText : request.failure ? request.failure : "(tool call only)"}
                      {actualDuration && turn !== undefined && requestDurationMs(request, turn) !== undefined && (
                        <span className="trace-duration">{formatDurationMs(requestDurationMs(request, turn)!)}</span>
                      )}
                    </span>
                  </div>
                ))}
                {collapseCalls ? (
                  <div role="row" className="trace-row trace-collapsed">
                    <span className="trace-role-badge role-tool">TOOL</span>
                    <span className="trace-cell">Collapsed calls, {turn.tools.length} tool call{turn.tools.length === 1 ? "" : "s"}</span>
                  </div>
                ) : (
                  turn.tools.map((tool) => {
                    const duration = toolDurationMs(tool);
                    return (
                      <div key={tool.toolCallId} role="row" className="trace-row">
                        <span className="trace-role-badge role-tool">TOOL</span>
                        <button type="button" className="trace-cell trace-tool-btn" onClick={() => onSelect({ kind: "tool", turnIndex: turn.index, toolCallId: tool.toolCallId })}>
                          <code>
                            {tool.tool}
                            {tool.args}
                          </code>
                          <span className="trace-tool-result">→ {tool.status === "failed" ? tool.error : tool.status === "running" ? "(running…)" : (tool.result ?? "(no output)")}</span>
                          {actualDuration && duration !== undefined && <span className="trace-duration">{formatDurationMs(duration)}</span>}
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            ),
          )
        )}
      </div>
    </div>
  );
}

/** The "Event details" panel for a selected trace row (SS13): TOOL rows get
 *  Summary/Payload/Result/Schema/Timing; ASSISTANT requests get Summary/Options/Timing. Payload and
 *  Schema render this app's own recorded data / TOOL_DEFS — nothing is copied from the reference. */
function TraceDetailsPanel({
  trace,
  detail,
  onClose,
}: {
  readonly trace: TraceRow | undefined;
  readonly detail: { readonly kind: "request" | "tool"; readonly turnIndex: number; readonly requestNumber?: number; readonly toolCallId?: string };
  readonly onClose: () => void;
}) {
  const turn = trace?.turns.find((t) => t.index === detail.turnIndex);
  const request = detail.requestNumber !== undefined ? turn?.requests.find((r) => r.requestNumber === detail.requestNumber) : undefined;
  const tool = detail.toolCallId !== undefined ? turn?.tools.find((t) => t.toolCallId === detail.toolCallId) : undefined;
  // Usage pass U7: the RealityTrace enrichment reflects the plugin's durable state — when the
  // plugin is off, receipts stay queued and the panel says so instead of implying delivery.
  const realitytrace = useRealityTracePlugin();
  const client = useCognate();
  const [tab, setTab] = useState<"summary" | "payload" | "result" | "schema" | "options" | "timing" | "ledger">(request ? "summary" : "summary");
  // Usage pass U6 (RealityTrace, Option A): the receipt layer for this row's events — queried on
  // mount via `observation.status`; the drill-down reads the SXR record's correlation payload.
  const [ledger, setLedger] = useState<readonly { readonly eventId: string; readonly state?: string; readonly observationId?: string; readonly targetRef?: string | null; readonly attempts?: number }[] | undefined>(undefined);
  const [sxrRecord, setSxrRecord] = useState<string | undefined>(undefined);
  const eventIds = useMemo(() => [request?.eventId, tool?.eventId].filter((id): id is string => Boolean(id)), [request?.eventId, tool?.eventId]);
  useEffect(() => {
    setLedger(undefined);
    setSxrRecord(undefined);
    if (eventIds.length === 0) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = (await client.invoke("observation.status", { eventIds } as never)) as unknown as {
          readonly statuses: readonly { readonly eventId: string; readonly state?: string; readonly observationId?: string; readonly targetRef?: string | null; readonly attempts?: number }[];
        };
        if (!cancelled) setLedger(res.statuses);
      } catch {
        if (!cancelled) setLedger([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, eventIds]);
  const toolStep = tool && turn ? turn.tools.findIndex((t) => t.toolCallId === tool.toolCallId) + 1 : undefined;
  const heading = request ? `Request #${request.requestNumber} Turn ${turn?.index}` : tool ? `TOOL Turn ${turn?.index} · Step ${toolStep}` : "";
  const tabs = request
    ? (["summary", "options", "timing", "ledger"] as const)
    : (["summary", "payload", "result", "schema", "timing", "ledger"] as const);
  return (
    <div className="inspector-pane trace-details" role="group" aria-label="Event details">
      <div className="right-panel-tabs" role="tablist">
        <span className="trace-details-heading">{heading}</span>
        <div className="trace-details-tabs">
          {tabs.map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
              {t === "summary" ? "Summary" : t === "payload" ? "Payload" : t === "result" ? "Result" : t === "schema" ? "Schema" : t === "options" ? "Options" : t === "timing" ? "Timing" : "RealityTrace"}
            </button>
          ))}
        </div>
        <CloseButton label="details" onClick={onClose} />
      </div>
      <div className="right-panel-body">
        {request && tab === "summary" && (
          <dl className="trace-kv">
            <dt>Status</dt>
            <dd>{request.status === "completed" ? "Completed" : "Failed"}</dd>
            <dt>Tool calls</dt>
            <dd>{String(request.responseToolCalls?.length ?? 0)}</dd>
            {request.responseText !== undefined && (
              <>
                <dt>Result</dt>
                <dd>{request.responseText}</dd>
              </>
            )}
            {request.failure !== undefined && (
              <>
                <dt>Failure</dt>
                <dd>{request.failure}</dd>
              </>
            )}
          </dl>
        )}
        {request && tab === "options" && (
          <dl className="trace-kv">
            <dt>Tools offered</dt>
            <dd>{request.toolNames.join(", ") || "(none)"}</dd>
            <dt>Messages</dt>
            <dd>{request.messages.length}</dd>
          </dl>
        )}
        {tool && tab === "summary" && (
          <dl className="trace-kv">
            <dt>Hierarchy</dt>
            <dd>
              <button type="button" onClick={() => undefined}>
                Assistant Message
              </button>
            </dd>
            <dt>Status</dt>
            <dd>{tool.status === "success" ? "Completed" : tool.status === "failed" ? "Failed" : "Running"}</dd>
          </dl>
        )}
        {tool && tab === "payload" && <pre className="trace-json">{tool.args}</pre>}
        {tool && tab === "result" && <pre className="trace-json">{tool.status === "failed" ? (tool.error ?? "") : (tool.result ?? "(no output)")}</pre>}
        {tool && tab === "schema" && (
          <>
            <h4>{tool.tool}</h4>
            <p className="settings-description">{TOOL_DEFS.find((t) => t.name === tool.tool)?.description ?? "No schema recorded for this tool."}</p>
            <pre className="trace-json">{JSON.stringify(TOOL_DEFS.find((t) => t.name === tool.tool)?.inputSchema ?? {}, null, 2)}</pre>
          </>
        )}
        {tab === "timing" && (
          <dl className="trace-kv">
            <dt>Started</dt>
            <dd>{(request ?? tool)?.startedAt}</dd>
            <dt>Duration</dt>
            <dd>
              {tool
                ? toolDurationMs(tool) !== undefined
                  ? `${toolDurationMs(tool)} ms`
                  : "(running)"
                : request
                  ? turn && requestDurationMs(request, turn) !== undefined
                    ? `${requestDurationMs(request, turn)} ms`
                    : "(n/a)"
                  : ""}
            </dd>
            <dt>Timing source</dt>
            <dd>Session timestamps</dd>
          </dl>
        )}
        {tab === "ledger" && (
          <div className="trace-ledger">
            <p className="settings-description">
              RealityTrace receipts for this row's events — the trace itself stays event-sourced; this is the evidence layer.
            </p>
            {!realitytrace.enabled && (
              <p className="settings-description plugin-off-banner">
                RealityTrace observations are disabled — enable the RealityTrace plugin in the sidebar Plugins panel. Events stay queued and deliver when enabled.
              </p>
            )}
            {ledger === undefined ? (
              <p className="settings-description">Checking receipts…</p>
            ) : ledger.length === 0 ? (
              <p className="settings-description">No observation receipts recorded for this row's events.</p>
            ) : (
              ledger.map((entry) => (
                <dl key={entry.eventId} className="trace-kv">
                  <dt>Event</dt>
                  <dd>
                    <code>{entry.eventId}</code>
                  </dd>
                  <dt>Status</dt>
                  <dd>{entry.state ?? "queued"}</dd>
                  {entry.observationId !== undefined && (
                    <>
                      <dt>Observation</dt>
                      <dd>
                        <code>{entry.observationId}</code>
                      </dd>
                    </>
                  )}
                  {entry.targetRef ? (
                    <>
                      <dt>Ledger position</dt>
                      <dd>
                        <code>{entry.targetRef}</code>{" "}
                        <button
                          type="button"
                          onClick={() =>
                            void client
                              .invoke("observation.record", { targetRef: entry.targetRef } as never)
                              .then((res: unknown) => {
                                const correlation = (res as { readonly correlation?: unknown }).correlation;
                                setSxrRecord(correlation === null || correlation === undefined ? "no record at this position" : JSON.stringify(correlation, null, 2));
                              })
                              .catch((e) => setSxrRecord(`read failed: ${e instanceof Error ? e.message : String(e)}`))
                          }
                        >
                          View SXR record
                        </button>
                      </dd>
                    </>
                  ) : null}
                  {entry.attempts !== undefined && (
                    <>
                      <dt>Attempts</dt>
                      <dd>{entry.attempts}</dd>
                    </>
                  )}
                </dl>
              ))
            )}
            {sxrRecord !== undefined && <pre className="trace-json">{sxrRecord}</pre>}
          </div>
        )}
      </div>
    </div>
  );
}

/** "Into the Unknown" hero landing (critic round-2 batch A P0, checkpoints 04/05): a workspace is
 *  selected but the active session has no messages yet — reference/observations/aria/
 *  04-workspace-selected.desktop.txt and 05-empty-session.desktop.txt are byte-identical, both
 *  showing this centered landing (logo, heading, "Preview" badge, workspace/mode pills, a centered
 *  composer) with no tab bar or header actions. The session chrome (title bar, Chat/Trajectory
 *  tabs) only appears once the session has an actual message (06-user-message onward). */
function HeroLanding({
  textDraft,
  workspaceLabel,
  composerDisabled,
  modelLabel,
  modelControl,
  noModelNotice,
  onSend,
  accessMode,
  onAccessModeChange,
  sendBehavior,
  workspaces,
  onSwitchWorkspace,
  onAddWorkspace,
  composerFocusToken,
  contextBar,
}: {
  readonly contextBar?: ReactNode;
  readonly textDraft: ReturnType<typeof composerText>;
  readonly workspaceLabel: string;
  readonly modeLabel?: string;
  readonly composerDisabled: boolean;
  readonly modelLabel: string | undefined;
  readonly modelControl?: ReactNode;
  /** Shown above the composer while no model is connected. */
  readonly noModelNotice?: ReactNode;
  readonly onSend: (message: string) => void;
  /** Usage pass U2: the hero composer's access-mode dropdown edits the pending choice the
   *  session-creating send() consumes (no session id exists yet to key an override onto). */
  readonly accessMode: PermissionMode;
  readonly onAccessModeChange: (mode: PermissionMode) => void;
  readonly sendBehavior: SendBehavior;
  /** Usage pass U3 (§12): the composer-area "Choose workspace" control — a dropdown of added
   *  workspaces + "Add workspace…" once at least one exists. */
  readonly workspaces: readonly WorkspaceRow[];
  readonly onSwitchWorkspace: (ws: WorkspaceRow) => void;
  readonly onAddWorkspace: () => void;
  /** J-SESSION-draft: forwarded to the composer so a fresh draft takes focus. */
  readonly composerFocusToken?: number;
}) {
  const [chooseOpen, setChooseOpen] = useState(false);
  const chooseRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!chooseOpen) return;
    const onDown = (e: MouseEvent) => {
      if (chooseRef.current && !chooseRef.current.contains(e.target as Node)) setChooseOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setChooseOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [chooseOpen]);
  return (
    <>
      <div className="hero-landing">
        <LogoIcon className="hero-logo" />
        <div className="hero-heading-row">
          <h1 className="hero-heading">Start a session</h1>
          <span className="hero-preview-badge">Preview</span>
        </div>
        <div className="hero-pills">
          <div className="hero-pill hero-pill-choice" ref={chooseRef}>
            <button
              type="button"
              aria-label="Choose workspace"
              aria-haspopup="menu"
              aria-expanded={chooseOpen}
              title={workspaceLabel}
              onClick={() => setChooseOpen((v) => !v)}
            >
              <FolderIcon aria-hidden="true" />
              {workspaceLabel}
              <ChevronDownIcon aria-hidden="true" />
            </button>
            {chooseOpen && (
              <div role="menu" className="workspace-actions-menu hero-choose-menu">
                {workspaces.map((ws) => (
                  <button
                    key={ws.id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setChooseOpen(false);
                      onSwitchWorkspace(ws);
                    }}
                  >
                    {ws.title || ws.id}
                  </button>
                ))}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setChooseOpen(false);
                    onAddWorkspace();
                  }}
                >
                  Add workspace…
                </button>
              </div>
            )}
          </div>
        </div>
        {noModelNotice}
        <div className="hero-composer">
          <Composer
            textDraft={textDraft}
            disabled={composerDisabled}
            sending={false}
            modelLabel={modelLabel}
            {...(modelControl ? { modelControl } : {})}
            planMode={false}
            onSend={onSend}
            onStop={() => undefined}
            onTogglePlanMode={() => undefined}
            accessMode={accessMode}
            onAccessModeChange={onAccessModeChange}
            sendBehavior={sendBehavior}
            onBusySubmit={() => undefined}
            focusToken={composerFocusToken}
            {...(contextBar ? { contextBar } : {})}
          />
        </div>
      </div>
    </>
  );
}


function WorkbenchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="3.5" rx="1" />
      <rect x="2" y="8.5" width="5" height="5" rx="1" />
      <rect x="9" y="8.5" width="5" height="5" rx="1" />
    </svg>
  );
}

/** Short, never-truncated posture word for chips, plus the full statement for the tooltip. */
export function workspacePosture(worldId: string | undefined, world: { readonly kind?: string; readonly label?: string } | undefined, root: string | undefined, state?: "unknown" | "read-only" | "unavailable"): { readonly short: string; readonly detail: string } {
  if (state === "unknown") return { short: "Unknown", detail: `It is not known yet what agents may do in ${root ?? "this folder"}.` };
  if (state === "unavailable") return { short: "Unavailable", detail: `The sandbox for ${root ?? "this folder"} cannot run, so agents cannot work there.` };
  if (!worldId || worldId === "local") {
    if (state === "read-only") return { short: "Read only", detail: `Workbench's agent can read ${root ?? "this folder"} but cannot run commands or change files there. Connected command-line agents follow their own rules.` };
    return { short: "Local", detail: `Local · uncontained. Commands run directly on this computer with your user permissions${root ? ` in ${root}` : ""}.` };
  }
  const label = world?.label ?? worldId;
  if (world?.kind === "linux-bubblewrap") return { short: "Contained", detail: `Linux child containment · ${label}. Commands run inside a restricted sandbox${root ? ` over ${root}` : ""}.` };
  // The list of workspaces can arrive before the list of places they run in. Never name a place by guessing.
  if (!world?.kind) return { short: "Unknown", detail: `${label}. It is not known yet where commands run${root ? ` for ${root}` : ""}.` };
  const kind = world.kind.toUpperCase();
  return { short: kind, detail: `${kind} · ${label}. Commands run on a remote machine${root ? ` in ${root}` : ""}.` };
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const apply = () => setMatches(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [query]);
  return matches;
}

const SIDEBAR_STORAGE_KEY = "cognate.sidebar.width";
const SIDEBAR_DEFAULT = 280;
const SIDEBAR_MIN = 220;
const SIDEBAR_MAX = 420;
function readSidebarWidth(): number {
  try {
    const n = Number(window.localStorage.getItem(SIDEBAR_STORAGE_KEY));
    return Number.isFinite(n) && n > 0 ? clampWidth(n, SIDEBAR_MIN, SIDEBAR_MAX) : SIDEBAR_DEFAULT;
  } catch {
    return SIDEBAR_DEFAULT;
  }
}

function AppShell() {
  const client = useCognate();
  const toast = useToast();
  const workspaces = useWorkspaces();
  const worlds = useExecutionWorlds();
  const sessions = useSessions();
  const modelConfig = useModelConfig();
  const harnessList = useHarnessList();
  const harnessBindings = useHarnessBindings();
  // The agent chosen before a session exists (hero composer); bound when the first send creates it.
  const [agentBindError, setAgentBindError] = useState<string | undefined>(undefined);
  // A change of agent or model takes a moment. The new choice shows at once, and a message waits for it.
  const [agentChange, setAgentChange] = useState<{ readonly sessionId: string; readonly choice: HarnessChoice; readonly done: Promise<boolean> } | undefined>(undefined);
  const agentChangeRef = useRef(agentChange);
  agentChangeRef.current = agentChange;
  const recordedWorkspaceId = useCurrentWorkspaceId();
  const chosenWorkspace = useChosenWorkspace();
  const currentWorkspaceId = chosenWorkspace?.id ?? recordedWorkspaceId;
  const [chosenHarness, setPendingHarness] = useState<HarnessChoice | undefined>();
  /** The agent for a session that has not started: the person's pick, else the one last used here. */
  const usedAgents = useRef(new Map<string, UsedAgent>());
  /** Sessions this page has sent something to. The server's list may call them empty a moment longer. */
  const sentTo = useRef(new Set<string>());
  const lastHarness = useMemo(() => lastAgentChoice(sessions, harnessBindings, currentWorkspaceId, harnessList.harnesses, usedAgents.current.get(currentWorkspaceId ?? "")), [sessions, harnessBindings, currentWorkspaceId, harnessList.harnesses]);
  const pendingHarness = chosenHarness ?? lastHarness;
  const workspacesKnown = useProjection("workspaces") !== undefined;
  // The open Case (if any) rides on each run so the agent gets the Case-scoped tools and mediation context.
  const activeCaseId = useProjection("cognitive")?.find((r) => r.key === "activeCase")?.value as string | undefined;
  // Usage pass U2: every General setting resolves from the durable `settings` row (one merged
  // "current" row folded from `settings.changed` events); the concrete theme follows the
  // `appearance` setting (light/dark/system — system tracks the OS scheme live).
  const settings = useGeneralSettings();
  const theme = useTheme(settings.appearance);
  const workDetails = settings.workDetails;
  const [collapsed, setCollapsed] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches);
  const inspector = useInspector();
  const isMobile = useMediaQuery("(max-width: 760px)");
  const roomy = useMediaQuery("(min-width: 1100px)");
  const [sidebarWidth, setSidebarWidthState] = useState(readSidebarWidth);
  // J-TERMINAL-session: the docked working surface (terminal today; browser with its phase).
  // The dock is a view of a server-side session — height is the only local preference.
  const [surface, setSurface] = useState<"none" | "terminal" | "browser">("none");
  const [surfaceMaximized, setSurfaceMaximized] = useState(false);
  const [surfaceHeight, setSurfaceHeight] = useState<number>(() => {
    const raw = Number(localStorage.getItem("cognate.surface.height"));
    return Number.isFinite(raw) && raw >= 180 && raw <= 800 ? raw : 320;
  });
  const setSurfaceHeightPersisted = useCallback((px: number) => {
    const clamped = Math.round(Math.max(180, Math.min(800, px)));
    setSurfaceHeight(clamped);
    try { localStorage.setItem("cognate.surface.height", String(clamped)); } catch { /* storage may be unavailable */ }
  }, []);
  const toggleSurface = useCallback((next: "terminal" | "browser") => {
    setSurface((current) => (current === next ? "none" : next));
    setSurfaceMaximized(false);
  }, []);
  /** How wide the browser is when it stands beside the canvas. */
  const [besideWidth, setBesideWidth] = useState<number>(() => {
    const raw = Number(localStorage.getItem("cognate.surface.width"));
    return raw >= 340 && raw <= 1400 ? raw : 560;
  });
  useEffect(() => { try { localStorage.setItem("cognate.surface.width", String(besideWidth)); } catch { /* storage may be unavailable */ } }, [besideWidth]);
  const startSurfaceResize = useCallback((event: React.PointerEvent) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = surfaceHeight;
    const move = (moveEvent: PointerEvent) => setSurfaceHeightPersisted(startHeight + (startY - moveEvent.clientY));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }, [surfaceHeight, setSurfaceHeightPersisted]);
  const setSidebarWidth = useCallback((w: number) => {
    setSidebarWidthState(w);
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(w));
    } catch {
      /* storage unavailable — width is simply not remembered */
    }
  }, []);
  // Settings is a page (not a modal): `settingsSection` is both "is it open" and "which section".
  const [settingsSection, setSettingsSection] = useState<SettingsSection | undefined>(undefined);
  const showSettings = settingsSection !== undefined;
  const [settingsWizard, setSettingsWizard] = useState<SettingsWizardRequest | undefined>(undefined);
  const openSettings = useCallback((section: SettingsSection = "general", wizard?: SettingsWizardRequest) => {
    setSettingsWizard(wizard);
    setSettingsSection(section);
  }, []);
  // A reply's link to the kept versions opens the section that lists them.
  useEffect(() => {
    const open = (event: MouseEvent): void => {
      if (event.target instanceof Element && event.target.closest('a[href="#earlier-versions"]')) openSettings("agents");
    };
    document.addEventListener("click", open);
    return () => document.removeEventListener("click", open);
  }, [openSettings]);
  const closeSettings = useCallback(() => {
    setSettingsSection(undefined);
    setSettingsWizard(undefined);
  }, []);
  /** Opens the model picker: whichever one is shown, or only the one of the agent named, once the session is bound to it. */
  const [pickerRequest, setPickerRequest] = useState<true | { readonly agent: string } | undefined>(undefined);
  const clearPickerRequest = useCallback(() => setPickerRequest(undefined), []);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [fileSearch, setFileSearch] = useState<"name" | "content">();
  // Usage pass U2: per-session access mode (the composer dropdown) — an override map keyed by
  // session id, seeded from the settings default for new sessions (`pendingAccessMode` carries a
  // hero-composer choice into the session send() creates). The `sessions` projection folds each
  // run's mode back from durable events, so a reload restores the last-used value.
  const [accessModeOverrides, setAccessModeOverrides] = useState<Record<string, PermissionMode>>({});
  const pages = usePages((workspace, first) => (first ? composerText(`page:${workspace}`, unsent.gather(`page:${workspace}`)) : composerText(`page:${workspace}#${crypto.randomUUID()}`, "")), currentWorkspaceId ?? "");
  // Both belong to the page they were chosen on, like its draft: a page left behind keeps its own.
  const [chosenOn, setChosenOn] = useState<Readonly<Record<string, { readonly mode?: PermissionMode | undefined; readonly taskId?: string | undefined }>>>({});
  const chosenOnRef = useRef(chosenOn);
  const chooseOn = useCallback((pageId: string, choice: { readonly mode?: PermissionMode | undefined; readonly taskId?: string | undefined }) => {
    chosenOnRef.current = { ...chosenOnRef.current, [pageId]: { ...chosenOnRef.current[pageId], ...choice } };
    setChosenOn(chosenOnRef.current);
  }, []);
  const { mode: pendingAccessMode, taskId: pendingTaskId } = chosenOn[pages.shown().id] ?? {};
  // Send behavior while busy (§11): a Queue-parked message waits (ref-mirrored so the settle
  // effect reads it without a dependency loop); Steer cancels + sends immediately.
  const [queuedMessages, setQueuedMessages] = useState<readonly QueuedMessage[]>(unsent.queue);
  const queuedRef = useRef(queuedMessages);
  useEffect(() => unsent.keepQueue(queuedMessages), [queuedMessages]);
  // Why a message may not be sent now, or nothing. Every way of sending asks this.
  const heldRef = useRef<(writtenIn?: string) => string | undefined>(() => undefined);
  // The conversations this page has shown as read only.
  const readOnlySessions = useRef(new Set<string>());
  // Steering messages written into a live run, tracked until the durable log settles them. See
  // `src/steerQueue.ts` — a message is only "applied" once `workbench.steer.consumed` names its id.
  // Usage pass U3 (reference-behavior-matrix.md §12): the sidebar's Workspaces header controls and
  // multi-workspace tree — search, view options (grouping/ordering), per-workspace collapse state,
  // the per-workspace actions menu, and the Add-workspace / Rename dialogs.
  const [searchOpen, setSearchOpen] = useState(false);
  const [sessionSearch, setSessionSearch] = useState("");
  const [viewOptionsOpen, setViewOptionsOpen] = useState(false);
  const viewOptionsRef = useRef<HTMLDivElement>(null);
  const [groupBy, setGroupBy] = useState<GroupBy>("workspace-tree");
  const [orderBy, setOrderBy] = useState<OrderBy>("manual");
  // T11 (J-SESSION-archive): whether archived conversations are listed is a view preference, not
  // stored state — archiving is durable, visibility is not.
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>("hide-archived");
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<ReadonlySet<string>>(new Set());
  const [wsMenuFor, setWsMenuFor] = useState<string | undefined>(undefined);
  const [addWorkspaceOpen, setAddWorkspaceOpen] = useState(false);
  const [deleteFor, setDeleteFor] = useState<{ readonly id: string; readonly title: string; readonly root: string; readonly sessionCount: number } | undefined>(undefined);
  const [renameFor, setRenameFor] = useState<{ readonly id: string; readonly title: string } | undefined>(undefined);
  const [renameSessionFor, setRenameSessionFor] = useState<{ readonly id: string; readonly title: string } | undefined>(undefined);
  const [chooseWsOpen, setChooseWsOpen] = useState(false);
  const chooseWsRef = useRef<HTMLDivElement>(null);
  // Usage pass U4 (§14): the sidebar "Plugins" global panel — a toggle that swaps the center
  // column for the plugin manager (the reference's panel replaces the session surface, per the
  // 25b checkpoint's aria tree).
  const [pluginsPanelOpen, setPluginsPanelOpen] = useState(false);
  const [expertsPanelOpen, setExpertsPanelOpen] = useState(false);
  // T11: `#plugins/<id>` is the panel's only route. The hash is the source of truth, so Back,
  // Forward and a reload all restore the same view; opening pushes one history entry and closing
  // unwinds it (or replaces it when the page was deep-linked).
  const [detailPluginId, setDetailPluginId] = useState<string | undefined>(undefined);
  const pushedDetailRef = useRef(false);
  useEffect(() => {
    const readHash = () => {
      const match = /^#?\/?plugins\/(.+)$/.exec(window.location.hash);
      const id = match ? decodeURIComponent(match[1]!) : undefined;
      setDetailPluginId(id);
      if (id) setPluginsPanelOpen(true);
    };
    readHash();
    window.addEventListener("hashchange", readHash);
    return () => window.removeEventListener("hashchange", readHash);
  }, []);
  const openPluginDetail = useCallback((id: string) => {
    pushedDetailRef.current = true;
    window.location.hash = `plugins/${encodeURIComponent(id)}`;
  }, []);
  const closePluginDetail = useCallback(() => {
    if (pushedDetailRef.current) {
      pushedDetailRef.current = false;
      window.history.back();
      return;
    }
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    setDetailPluginId(undefined);
  }, []);
  /** Closing the panel must also unwind its route, so a stale hash never re-opens it on reload. */
  const closePluginsPanel = useCallback(() => {
    if (detailPluginId !== undefined) {
      if (pushedDetailRef.current) {
        pushedDetailRef.current = false;
        window.history.back();
      } else {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
        setDetailPluginId(undefined);
      }
    }
    setPluginsPanelOpen(false);
  }, [detailPluginId]);
  // Workbench: the cockpit view (tasks, workflows, capabilities, automations) and the task the
  // conversation is bound to (scopes authority, attributes usage).
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  // Focus (ported from gs-term): the person's explicit selection in the Workbench. "this" is resolved
  // by fixed precedence and FROZEN at send time, so it cannot drift while the agent works.
  const [focusSelection, setFocusSelection] = useState<FocusRef | undefined>(undefined);
  // Usage pass U4 (§15): per-session agent preset (the header selector) — the value the composer
  // sends as `AgentCodingInput.preset` on this session's NEXT turn; the `sessions` projection folds
  // the last run's preset back into the row's `mode` badge field.
  const [presetOverrides, setPresetOverrides] = useState<Record<string, AgentPreset>>({});
  // Usage pass U5 (§13): the session header's Chat/Trajectory tab strip (gated on the Coding Tools
  // setting) and the Event-details panel's selected row.
  const [sessionTab, setSessionTab] = useState<"chat" | "trajectory">("chat");
  const [traceDetail, setTraceDetail] = useState<{ readonly kind: "request" | "tool"; readonly turnIndex: number; readonly requestNumber?: number; readonly toolCallId?: string } | undefined>(undefined);
  // #220: Why? pinned-evidence chip (pending until the folded lookup record promotes it — the
  // steer pattern, never optimistic), its immediate authority alert, and the inspector detail key.
  const [pinnedEvidence, setPinnedEvidence] = useState<PinnedEvidenceChip | undefined>(undefined);
  const [whyAlert, setWhyAlert] = useState<string | undefined>(undefined);
  const [whyDetail, setWhyDetail] = useState<WhyDetailRequest | undefined>(undefined);
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>(undefined);
  // PR69: the current why lookup + active session, mirrored for async completion guards.
  const pinnedLookupRef = useRef<string | undefined>(undefined);
  const whyActiveSessionRef = useRef<string | undefined>(undefined);
  whyActiveSessionRef.current = activeSessionId;
  const [transcript, setTranscript] = useState<readonly ChatMessage[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | undefined>(undefined);
  // J-TASK-scope/link: which task this conversation serves is a *durable per-session binding*
  // (the `session-task-bindings` projection, written by `session.task.bind`), not global UI state —
  // a new session never inherits another session's task. Two presentation-only overlays span the
  // sub-second fold window without ever becoming the truth:
  //  - `optimisticBind`: the value the user just picked, until the projection row agrees;
  //  - `pendingTaskId`: a task picked from the session-less hero surface, consumed (and made
  //    durable) by the session-creating first send — same shape as `pendingAccessMode`.
  const sessionTaskBinding = useSessionTaskBinding(activeSessionId);
  // #219: the governed chronology comes from the server `conversation` projection (bounded,
  // position-ordered) — never a client-side full scan. Criterion surfaces render only for the
  // durably bound Task when the conversation row agrees (R6); otherwise operation-scope only.
  const conversationRows = useProjection("conversation");
  const conversationRow = useMemo(
    () => (activeSessionId ? ((conversationRows ?? []).find((r) => r.key === `conversation/session/${activeSessionId}`)?.value as unknown as ConversationRow | undefined) : undefined),
    [conversationRows, activeSessionId],
  );
  const durableTaskId = sessionTaskBinding?.taskId ?? undefined;
  const outcomeTaskRow = useOutcomeRow<TaskOutcomeRow>(durableTaskId ? `outcome/task/${durableTaskId}` : "");
  const boundTaskId = durableTaskId && (!conversationRow?.taskId || conversationRow.taskId === durableTaskId) ? durableTaskId : undefined;
  /** Task-row chronology for the bound Task (#219 review): task-only events (review
   *  overrides, criterion approvals, human evidence) fold under `conversation/task/<id>`
   *  because they carry no session; merge them in (binding-checked, event-id deduped) so the
   *  bound conversation shows them. */
  const conversationTaskRow = useMemo(
    () => (boundTaskId ? ((conversationRows ?? []).find((r) => r.key === `conversation/task/${boundTaskId}`)?.value as unknown as ConversationRow | undefined) : undefined),
    [conversationRows, boundTaskId],
  );
  const mergedConversationRecords = useMemo(
    () => mergeConversationRecords(conversationRow?.records ?? [], conversationTaskRow?.records ?? [], boundTaskId),
    [conversationRow, conversationTaskRow, boundTaskId],
  );
  const governedItems = useMemo(
    () => (mergedConversationRecords.length > 0 ? conversationHighlights(conversationGovernedItems(mergedConversationRecords, { ...(outcomeTaskRow ? { taskRow: outcomeTaskRow } : {}), ...(boundTaskId ? { boundTaskId } : {}) }), resolvedApprovalKeys(mergedConversationRecords)) : []),
    [mergedConversationRecords, outcomeTaskRow, boundTaskId],
  );
  /** Interleave governed items between transcript bubbles by server position (R2): each
   *  message anchors at its own preserved position (history) or a per-role derivation from
   *  its event ids; unanchored live messages drain nothing before them. */
  const governedSegments = useMemo(() => {
    const posByEvent = new Map<string, number>();
    for (const r of mergedConversationRecords) if (r.position !== undefined) posByEvent.set(r.eventId, r.position);
    return segmentConversationItems(transcript.map((m) => messageAnchorPosition(m, posByEvent)), governedItems);
  }, [mergedConversationRecords, governedItems, transcript]);

  /** On-demand evidence detail by id (R5): existing projection reads keyed by the surface's
   *  keyValues ids — the outcome row's facts first, then the conversation record itself. */
  const loadSurfaceDetail = useCallback(
    async (ids: Readonly<Record<string, string>>): Promise<string> => {
      const wanted = [ids["attempt"], ids["invocation"], ids["observation"], ids["operation"], ids["criterion"]].filter(Boolean) as string[];
      const basis = { attempt: ids["attempt"], invocation: ids["invocation"], observation: ids["observation"], operation: ids["operation"], criterion: ids["criterion"] };
      const fact = outcomeTaskRow ? pickBasisDetail(outcomeTaskRow.facts, basis) : undefined;
      if (fact) return JSON.stringify(fact, null, 2);
      const record = pickBasisDetail(mergedConversationRecords, basis);
      if (record) return `${record.eventType} · ${record.summary}`;
      return `No recorded detail for ${wanted.join(", ") || "this surface"}.`;
    },
    [mergedConversationRecords, outcomeTaskRow],
  );
  /** #220 R-220-7: Why-click attaches the composer chip AND invokes immediately (read-only
   *  governed op, no model turn). The chip stays pending until the folded lookup record
   *  promotes it (steer pattern); denial/failure retains the chip failed with a composer
   *  alert, beside the salient chronology row the durable decision folds into. */
  const askWhy = useCallback(
    async (ids: Readonly<Record<string, string>>, refs: readonly SemanticRef[]) => {
      const lookupId = crypto.randomUUID();
      const taskId = ids["task"] ?? boundTaskId;
      const criterionId = ids["criterion"];
      const criterionRef = refs.find((r) => r.materialKind === "criterion") ?? refs[0];
      const revision = criterionRef?.selector?.mode === "pinned" && "revision" in criterionRef.selector ? criterionRef.selector.revision : undefined;
      const label = `${criterionId ?? "evidence"}${revision ? `@${revision}` : ""}`;
      const originSession = activeSessionId;
      pinnedLookupRef.current = lookupId;
      const detail: WhyDetailRequest = {
        lookupId,
        ...(originSession ? { sessionId: originSession } : {}),
        ...(taskId ? { taskId } : {}),
        ...(criterionId ? { criterionId } : {}),
        ...(ids["attempt"] ? { attemptId: ids["attempt"] } : {}),
        ...(ids["invocation"] ? { invocationId: ids["invocation"] } : {}),
        ...(ids["observation"] ? { observationId: ids["observation"] } : {}),
      };
      setWhyDetail(detail);
      setPinnedEvidence({ lookupId, label, status: "pending", ...(revision ? { revision } : {}), ...(originSession ? { sessionId: originSession } : {}) });
      setWhyAlert(undefined);
      const fail = (status: "failed" | "denied", alert: string): void => {
        // PR69: an older request finishing late must not overwrite a newer lookup's state/alert.
        if (!whyCompletionApplies(pinnedLookupRef.current, lookupId, originSession, whyActiveSessionRef.current)) return;
        setPinnedEvidence((prev) => (prev?.lookupId === lookupId ? { ...prev, status } : prev));
        setWhyAlert(alert);
      };
      try {
        const out = (await client.invoke("evidence.why", {
          lookupId,
          ...(taskId ? { taskId } : {}),
          ...(criterionId ? { criterionId } : {}),
          ...(ids["attempt"] ? { attemptId: ids["attempt"] } : {}),
          ...(ids["invocation"] ? { invocationId: ids["invocation"] } : {}),
          ...(ids["observation"] ? { observationId: ids["observation"] } : {}),
          ...(ids["operation"] ?? ids["operations"]?.split(",")[0]?.trim() ? { operationId: (ids["operation"] ?? ids["operations"]?.split(",")[0]?.trim())! } : {}),
          ...(activeSessionId ? { sessionId: activeSessionId } : {}),
          ...(criterionRef ? { ref: criterionRef } : {}),
        } as never)) as { readonly denied?: boolean; readonly decisionId?: string; readonly reason?: string; readonly matched?: boolean } | null;
        if (out?.denied === true) {
          fail("denied", `Why lookup denied${out.decisionId ? ` (${out.decisionId})` : ""}${out.reason ? `: ${out.reason}` : ""}`);
          return;
        }
        if (out?.matched === false) {
          fail("failed", `Why lookup failed${out.reason ? `: ${out.reason}` : ""}`);
          return;
        }
        // success: promotion happens only when the lookup record folds in (effect below)
      } catch (e) {
        fail("failed", `Why lookup failed: ${errorText(e)}`);
      }
    },
    [client, boundTaskId, activeSessionId],
  );
  const openWhyDetail = useCallback(
    (record: ConversationRecord) => {
      setWhyDetail({
        lookupId: record.lookupId ?? record.eventId,
        ...(record.sessionId ? { sessionId: record.sessionId } : {}),
        ...(record.taskId ? { taskId: record.taskId } : {}),
        ...(record.criterionId ? { criterionId: record.criterionId } : {}),
        ...(record.attemptId ? { attemptId: record.attemptId } : {}),
        ...(record.invocationId ? { invocationId: record.invocationId } : {}),
        ...(record.observationId ? { observationId: record.observationId } : {}),
        ...(record.operationId ? { operationId: record.operationId } : {}),
      });
      setTraceDetail(undefined);
      inspector.openInspector("details");
    },
    [inspector],
  );
  const [optimisticBind, setOptimisticBind] = useState<{ readonly sessionId: string; readonly taskId: string | null } | undefined>(undefined);
  const [taskBindError, setTaskBindError] = useState<string | undefined>(undefined);
  const activeTaskId = useMemo(() => {
    if (!activeSessionId) return pendingTaskId;
    if (optimisticBind && optimisticBind.sessionId === activeSessionId && sessionTaskBinding?.taskId !== optimisticBind.taskId) {
      return optimisticBind.taskId ?? undefined;
    }
    return sessionTaskBinding?.taskId ?? undefined;
  }, [activeSessionId, pendingTaskId, optimisticBind, sessionTaskBinding]);
  /** Attach (`taskId`) or detach (`null`) the durable binding for the active session. */
  const bindTask = useCallback(
    async (taskId: string | null) => {
      setTaskBindError(undefined);
      if (!activeSessionId) {
        // No conversation yet: park the choice for the session the next send creates.
        chooseOn(pages.shown().id, { taskId: taskId ?? undefined });
        return;
      }
      setOptimisticBind({ sessionId: activeSessionId, taskId });
      try {
        await client.invoke("session.task.bind", { sessionId: activeSessionId, taskId } as never);
      } catch (e) {
        setOptimisticBind(undefined);
        setTaskBindError(errorText(e));
      }
    },
    [client, activeSessionId],
  );
  const bindableTasks = useBindableTasks(currentWorkspaceId, activeSessionId);
  const attentionNow = useMemo(() => {
    const bound = bindableTasks.find((t) => t.id === activeTaskId);
    return {
      workspaceId: currentWorkspaceId ?? "",
      ...(focusSelection ? { selection: focusSelection } : {}),
      ...(bound ? { activeRun: { kind: "task" as const, id: bound.id, workspaceId: bound.workspaceId, label: bound.title } } : {}),
      pinned: [] as readonly FocusRef[],
    };
  }, [currentWorkspaceId, focusSelection, bindableTasks, activeTaskId]);
  const resolvedAttention = useMemo(() => resolveAttention(attentionNow), [attentionNow]);
  const messageWithFocus = useCallback((message: string) => withReferent(message, captureSnapshot(crypto.randomUUID(), attentionNow, new Date().toISOString())), [attentionNow]);
  const runStartedAtRef = useRef<number>(0);
  const streaming = useStreamingTurn(activeRunId);
  const elapsedSeconds = useElapsedSeconds(streaming.status === "streaming", runStartedAtRef.current);
  const toolEntries = useToolTimeline(activeRunId);
  const { open: openContinuations, resolve: resolveContinuation } = useContinuations(activeRunId);

  // The card can be there a moment before the wait it answers: it answers only the wait that names its own tool call.
  // Both are of the active run (`useToolTimeline`, `useContinuations`); an id is only unique within its run.
  const answerTo = (wait: (typeof openContinuations)[number] | undefined): SendAnswer | undefined => wait && ((approved) => resolveContinuation(wait.id, "resume", { approved }));
  const pendingApproval = toolEntries.find((e) => e.approval?.status === "pending");

  // J-E-plan: the active session's plan state (`plans` projection) — used for the To-dos widget,
  // the composer's plan-mode placeholder/toggle, and the review card below. A run's tool loop is
  // sequential (same invariant as approvals above), so at most one `plan-review` continuation is
  // ever open at a time.
  const planState = usePlanState(activeSessionId);
  const planReviewPendingSessions = usePlanReviewPendingSessions();
  // Usage pass U5 (§13): the active session's execution trace + the Coding Tools gate.
  const trace = useSessionTrace(activeSessionId);

  // J-F-delegation: subagent rows for the active session, plus a local toggle for the banner's "N
  // subagent(s)" disclosure (reference-behavior-matrix.md §6.4).
  const subagentRows = useSubagents(activeSessionId);
  const [subagentsExpanded, setSubagentsExpanded] = useState(false);
  const [openChildToolCallId, setOpenChildToolCallId] = useState<string | undefined>(undefined);
  const openChildRow = subagentRows.find((r) => r.toolCallId === openChildToolCallId);
  // Review split-diff panel (critic round-2 batch B P0) — mutually exclusive with the subagent
  // child-transcript panel; both reuse the same right-hand-pane slot beside the chat.
  const [openReview, setOpenReview] = useState<{ readonly summary: EditSummary; readonly turnNumber: number } | undefined>(undefined);
  // T11: every edit in this session, keyed the same way ReviewPanel keys its tabs — the "Add tab"
  // picker and the panel's initial tab come from one source.
  const availableReviewTabs = useMemo(
    () =>
      transcript
        .flatMap((message, index) => (message.editSummaries ?? (message.editSummary ? [message.editSummary] : [])).map((summary) => reviewTabKey(summary, index + 1))),
    [transcript],
  );
  const openReviewPanel = useCallback(
    (summary: EditSummary, turnNumber: number) => {
      setOpenReview({ summary, turnNumber });
      inspector.openInspector("changes");
    },
    [inspector.openInspector],
  );
  const closeReview = useCallback(() => setOpenReview(undefined), []);
  const invokeChanges = useCallback((capability: string, input: unknown) => client.invoke(capability as never, input as never) as unknown as Promise<unknown>, [client]);
  const planReviewContinuation = openContinuations.find((c) => c.type === "plan-review");
  // An interrupted agent step (`run.invocation.reconcile`): the run waits, unrepeated, until the
  // operator records what actually happened. Only a direct operator call can resolve it.
  const ambiguousContinuation = openContinuations.find((c) => c.type === "ambiguous-invocation");
  const [reconcileBusy, setReconcileBusy] = useState(false);
  const [reconcileError, setReconcileError] = useState<string>();
  const decideAmbiguous = useCallback(
    async (outcome: "succeeded" | "failed", reason: string) => {
      if (!ambiguousContinuation) return;
      setReconcileBusy(true);
      setReconcileError(undefined);
      try {
        await client.invoke("run.invocation.reconcile", { continuationId: ambiguousContinuation.id, outcome, reason } as never);
      } catch (failure: unknown) {
        setReconcileError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        setReconcileBusy(false);
      }
    },
    [ambiguousContinuation, client],
  );
  // A consequential action escalated to SEA-Forge (P02): the run waits until the external authority
  // records a decision. The operator's choice goes to SEA-Forge on the operator's behalf.
  const governanceContinuation = openContinuations.find((c) => c.type === "governance-approval");
  const governanceApproval = governanceContinuation ? governanceApprovalOf(governanceContinuation) : undefined;
  const [governanceBusy, setGovernanceBusy] = useState(false);
  const [governanceError, setGovernanceError] = useState<string>();
  const decideGovernance = useCallback(
    async (resolution: "approved" | "rejected") => {
      if (!governanceApproval) return;
      setGovernanceBusy(true);
      setGovernanceError(undefined);
      try {
        await client.invoke("governance.approval.resolve", { approvalId: governanceApproval.approvalId, resolution } as never);
      } catch (failure: unknown) {
        setGovernanceError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        setGovernanceBusy(false);
      }
    },
    [governanceApproval, client],
  );
  // Generic fallback: an open continuation of a type this view does not render is still visible.
  const otherContinuation = openContinuations.find((c) => !["tool-approval", "plan-review", "ambiguous-invocation", "governance-approval"].includes(c.type));

  // Sidebar auto-collapses *below* 1024px viewport width, matching the reference's
  // `SIDEBAR_AUTO_COLLAPSE = 1024px` breakpoint (product-characterization.md §2: "sidebar
  // auto-collapses to rail below this width" — 1024px itself, the laptop checkpoint viewport, stays
  // expanded; critic round-1 P0-2 confirmed the reference keeps the full sidebar at exactly
  // 1024x768). A manual toggle can still re-expand it over a squeezed center column.
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1023px)");
    const apply = () => setCollapsed(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  /** The page on screen while it has no session; `newPage` when New session put it up. */
  const page = activeSessionId ? undefined : pages.shown();
  const newPage = activeSessionId ? undefined : pages.opened();
  const selectedCli = activeSessionId ? harnessBindings.get(activeSessionId)?.harnessId : (newPage?.choice ?? pendingHarness).harnessId;
  const cliInfo = harnessList.harnesses?.find(h=>h.installed && h.id===selectedCli);
  const hasCli = harnessList.harnesses?.some(h=>h.installed);
  const composerDisabled = !currentWorkspaceId || (selectedCli ? !cliInfo : !modelConfig);
  const currentSession = sessions.find((s) => s.id === activeSessionId);
  /** The workspace of each fork made here: what is sent to it before its row arrives belongs there too. */
  const forkedIn = useRef(new Map<string, string>());
  const currentWorkspace = workspaces.find((w) => w.id === currentWorkspaceId) ?? chosenWorkspace;
  // Usage pass U2: the composer dropdown's effective value — the per-session override, else the
  // `sessions` projection's folded access mode (last run's `mode`), else the settings default
  // (hero composer: a pending choice made before the session exists, else the settings default).
  const effectiveAccessMode: PermissionMode =
    (activeSessionId ? accessModeOverrides[activeSessionId] : undefined) ??
    // Never what an earlier turn ran with: that is not a choice, and may be more than the person now allows.
    (activeSessionId ? settings.permission : (pendingAccessMode ?? settings.permission));
  // The last choice made here for each session, so a send waits for it to be recorded.
  const accessWrite = useRef<Record<string, { readonly mode: PermissionMode; readonly done: Promise<unknown> }>>({});
  const chooseAccess = useCallback((sessionId: string, mode: PermissionMode) => {
    const done = recordAccess(client, sessionId, mode);
    done.catch(() => undefined); // the next send records it again
    accessWrite.current[sessionId] = { mode, done };
  }, [client]);
  // A choice recorded for this session (before a reload, or elsewhere) is what the composer shows.
  useEffect(() => {
    if (!activeSessionId) return;
    const show = () => {
      const chosen = recordedChoices(accessState(client, activeSessionId)).at(-1)?.mode;
      if (!isPermissionMode(chosen)) return;
      setAccessModeOverrides((prev) => (prev[activeSessionId] === chosen ? prev : { ...prev, [activeSessionId]: chosen }));
    };
    const stop = client.threadSharedState(`session:${activeSessionId}`).subscribe(show);
    show();
    return stop;
  }, [client, activeSessionId]);
  const changeAccessMode = useCallback(
    (mode: PermissionMode) => {
      if (activeSessionId) setAccessModeOverrides((prev) => ({ ...prev, [activeSessionId]: mode }));
      else chooseOn(pages.shown().id, { mode });
      // Recorded for the session, so work already running and everything it starts hears of it. A run
      // already going is only ever tightened.
      if (activeSessionId) chooseAccess(activeSessionId, mode);
    },
    [activeSessionId, chooseAccess],
  );

  // Remembers the last-open session per workspace (`localStorage`, per-browser only — see Artifact
  // tool's browser-storage guidance; this is a UI convenience, not durable state) so a reload lands
  // back on the same session instead of the empty "no session selected" shell
  // (`17-restored-after-reload`, `11b-approval-pending-after-reload`). The actual run/approval state
  // shown once reopened comes entirely from durable events/projections, not from this key.
  const rememberSession = useCallback((workspaceId: string, sessionId: string) => {
    try {
      localStorage.setItem(`cognate.lastSession.${workspaceId}`, sessionId);
    } catch {
      // best-effort; ignore storage failures (private mode, quota, etc.)
    }
  }, []);

  // The session most recently asked to open; a history response for any other session is stale and dropped.
  const openingSessionRef = useRef<string | undefined>(undefined);
  /** The session whose history is not known: still coming, or `failed` with why. */
  const [history, setHistory] = useState<{ readonly sessionId: string; readonly failed?: string }>();
  const openSession = useCallback(
    async (sessionId: string) => {
      openingSessionRef.current = sessionId;
      pages.leave();
      setHistory({ sessionId });
      // The conversation left behind goes at once: nothing of it may stand under this one.
      if (activeSessionIdRef.current !== sessionId) setTranscript([]);
      activeSessionIdRef.current = sessionId;
      setActiveSessionId(sessionId);
      composing(false);
      // PR69: Why lookup state is scoped to its originating session — never leak across sessions.
      pinnedLookupRef.current = undefined;
      setPinnedEvidence(undefined);
      setWhyAlert(undefined);
      setWhyDetail(undefined);
      setOpenReview(undefined);
      setTraceDetail(undefined);
      setSessionTab("chat");
      // J-SESSION-draft: reopening (a click, a reload, a restart) puts the person straight back in
      // the conversation — the composer is focused and ready when prerequisites are satisfied.
      setComposerFocusToken((token) => token + 1);
      // Reattach to a still-in-flight run (running, or waiting on an approval continuation) so its
      // live tool/approval state survives a reload (`11b-approval-pending-after-reload`) — the
      // `sessions` projection's `runId`/`lastStatus` are durable, so this works after a full
      // restart too, not just a soft reload.
      const row = sessions.find((s) => s.id === sessionId);
      const stillInFlight = row && (row.lastStatus === "running" || row.lastStatus === "waiting") && row.runId;
      setActiveRunId(stillInFlight ? (row.runId as string) : undefined);
      // Reattaching after a reload loses the in-memory "when did this run start" clock — reset it to
      // now rather than leaving it at its initial 0, which would render a nonsensical "Took Ns"
      // duration (`Date.now() - 0`) once the reattached run completes.
      if (stillInFlight) runStartedAtRef.current = Date.now();
      if (row) rememberSession(row.workspaceId, sessionId);
      const turns = (await client.invoke("session.history", { sessionId, includeEventIds: true }).catch((e: unknown) => {
        if (openingSessionRef.current === sessionId) setHistory({ sessionId, failed: capabilityErrorMessage(e) });
        throw e;
      })) as unknown as ({
        role: string;
        content: string;
        stepCount?: number;
        eventIds?: string[];
        anchorPosition?: number;
      } & TurnRecord)[];
      if (openingSessionRef.current !== sessionId) return;
      setHistory(undefined);
      const running = stillInFlight ? turns.findLast((m) => m.role === "user")?.at : undefined;
      if (running) runStartedAtRef.current = Date.parse(running);
      setTranscript(
        turns.map((m) => ({
          ...(m.role === "assistant" ? { role: "assistant" as const } : { role: "user" as const, sessionId }),
          content: m.content,
          ...(m.at ? { at: clockTime(m.at) } : {}),
          ...(m.tookMs !== undefined ? { tookMs: m.tookMs } : {}),
          ...(m.steps ? { steps: m.steps } : {}),
          ...(m.steps && editsOf(m.steps).length > 0 ? { editSummaries: editsOf<EditSummary>(m.steps), editSummary: editsOf<EditSummary>(m.steps).at(-1) } : {}),
          ...(m.status === "cancelled" ? { cancelled: true } : {}),
          ...(m.status === "failed" ? { failed: true, failureCode: m.error?.code, failureMessage: m.error?.message } : {}),
          // Critic round-4 P1-3: reopening a session from history must feed the same "N turns M
          // steps" footer counter (`sessionSteps` below) that a live-finished turn does — see
          // `sessionHistory.ts`'s `stepCount` (tool-call count + 1, matching `useToolTimeline(...)
          // .length + 1`), not the unset/`0` default that regressed `15-completed-session`.
          stepCount: m.role === "assistant" ? (m.stepCount ?? 1) : undefined,
          ...(m.eventIds ? { eventIds: m.eventIds } : {}),
          ...(m.runId ? { runId: m.runId } : {}),
          ...(m.anchorPosition !== undefined ? { position: m.anchorPosition } : {}),
        })),
      );
    },
    [client, sessions, rememberSession],
  );

  // Auto-restore the last-open session for the current workspace on mount/reload (see
  // `rememberSession` above) — `openSession` itself reattaches to any still-in-flight run from
  // durable state, so this is what makes `17-restored-after-reload`/`11b-approval-pending-after-
  // reload` show the same session instead of the empty shell.
  useEffect(() => {
    if (!currentWorkspaceId || activeSessionId || newPage || page?.sending) return;
    // A pending session link wins over the remembered session.
    if (window.location.hash.startsWith("#sessions/") || window.location.hash.startsWith("#handoffs/")) return;
    let remembered: string | null = null;
    try {
      remembered = localStorage.getItem(`cognate.lastSession.${currentWorkspaceId}`);
    } catch {
      remembered = null;
    }
    if (remembered && sessions.some((s) => s.id === remembered)) void openSession(remembered).catch(() => {});
  }, [currentWorkspaceId, sessions, activeSessionId, openSession]);

  // Horizon deep link: `#sessions/<sessionId>[/<eventId>]` opens that session. The hash is the source of
  // truth, so a reload or a link from Horizon lands on the same view. It waits until the sessions
  // projection holds the row, and opens each distinct hash once.
  const openedLinkRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const apply = () => {
      const hash = window.location.hash;
      // Leaving the session route forgets the handled link, so Back to the same link opens it again.
      if (!hash.startsWith("#sessions/")) {
        openedLinkRef.current = undefined;
        return;
      }
      if (openedLinkRef.current === hash) return;
      const target = resolveSessionLink(hash, sessions);
      if (!target) return;
      openedLinkRef.current = hash;
      setExpertsPanelOpen(false);
      setPluginsPanelOpen(false);
      setWorkbenchOpen(false);
      openSession(target.session.id).then(
        () => {
          if (target.eventId === undefined) return;
          // Messages carry their run's event ids (`data-event-ids`); bring the one holding the linked event into view.
          window.setTimeout(() => document.querySelector(`[data-event-ids~="${CSS.escape(target.eventId!)}"]`)?.scrollIntoView({ block: "center" }), 300);
        },
        () => {
          // A failed load stays retryable: the next hashchange or projection update tries the link again.
          if (openedLinkRef.current === hash) openedLinkRef.current = undefined;
        },
      );
    };
    apply();
    window.addEventListener("hashchange", apply);
    return () => window.removeEventListener("hashchange", apply);
  }, [sessions, openSession]);

  const [handoffConversation, setHandoffConversation] = useState<string>();
  const openHandoffConversation = (conversationId: string) => {
    setPluginsPanelOpen(false);
    setWorkbenchOpen(false);
    setExpertsPanelOpen(true);
    setHandoffConversation(conversationId);
  };
  const handoffMissing = useHandoffLink({
    // The session link does the rest, waiting for the sessions list when it has to.
    session: (sessionId) => { window.location.hash = `sessions/${encodeURIComponent(sessionId)}`; },
    conversation: openHandoffConversation,
  });

  // J-SESSION-draft: pressing + creates a REAL, durable session (a `session.create` recording run,
  // folded by the `sessions` projection) before any prompt — not an in-memory UUID. Each click
  // mints a fresh idempotency identity, so each click is one new conversation; the invoke waits
  // for its recording run to settle, so the row exists by the time the sidebar selects it.
  const [newSessionPending, setNewSessionPending] = useState(false);
  const [newSessionError, setNewSessionError] = useState<string | undefined>(undefined);
  // Bumped whenever a fresh draft should take composer focus (J-SESSION-draft: "the composer is
  // focused and ready when prerequisites are satisfied" — a model must be configured).
  const [composerFocusToken, setComposerFocusToken] = useState(0);

  // J-SESSION-draft: the + action means "take me to the conversation" — the center surface
  // switches immediately (from Workbench, Experts & Teams, Plugins or chat), so the composer
  // is visible the moment the click lands; only the durable identity then arrives async, and
  // does not bring the person back when they have gone elsewhere by then.
  const showConversation = useCallback(() => {
    setExpertsPanelOpen(false);
    setPluginsPanelOpen(false);
    setWorkbenchOpen(false);
  }, []);

  /** Sessions whose agent is still being bound: what is written for one waits to learn which. */
  const settlingRef = useRef(new Map<string, Promise<unknown>>());
  const startNewSession = useCallback(
    async (workspaceId: string, show = true, choose?: () => Promise<boolean>) => {
      if (show) showConversation();
      composing(false);
      // Answers the agent the session is meant to have, whether or not binding it worked.
      const bindLastAgent = async (sessionId: string, asked?: Page<ReturnType<typeof composerText>>): Promise<string | null | undefined> => {
        // Right after the page opens the installed agents may still be looked up.
        const installed = harnessList.harnesses ?? (await client.invoke("agent.harness.list", {} as never).then((r) => (r as unknown as { harnesses: typeof harnessList.harnesses }).harnesses, () => undefined));
        const chosen = asked?.choice;
        if (!installed && !chosen) {
          setAgentBindError("The installed agents could not be looked up, so your last agent was not selected. Choose one below, or start another session to try again.");
          return undefined;
        }
        const agent = chosen ?? lastAgentChoice(sessions, harnessBindings, workspaceId, installed!, usedAgents.current.get(workspaceId));
        if (agent.harnessId) await client.invoke("session.harness.bind", { sessionId, ...agent } as never).catch((e) => setAgentBindError(capabilityErrorMessage(e)));
        return agent.harnessId;
      };
      // An empty draft (no prompt yet) elsewhere in the list already is "a new session": take the person to it
      // instead of stacking identical untitled rows. (Pressing + while already on one still starts a fresh one.)
      const emptyDraft = pages.of(workspaceId).asked || pages.of(workspaceId).sending ? undefined : sessions.find((row) => row.workspaceId === workspaceId && !sentTo.current.has(row.id) && row.lastStatus === "draft" && row.archived !== true && row.id !== activeSessionId);
      // With a workspace still to select, its page is up at once all the same and waits like a new one.
      if (emptyDraft && !choose) {
        setNewSessionError(undefined);
        if (!harnessBindings.has(emptyDraft.id)) {
          settlingRef.current.set(emptyDraft.id, bindLastAgent(emptyDraft.id).finally(() => settlingRef.current.delete(emptyDraft.id)));
        }
        await openSession(emptyDraft.id);
        return;
      }
      // The page is the new session's from here: nothing of the one left behind stays, or is sent to.
      const made = pages.open(workspaceId);
      if (harnessList.harnesses) made.choice ??= lastAgentChoice(sessions, harnessBindings, workspaceId, harnessList.harnesses, usedAgents.current.get(workspaceId));
      const arrive = made.begin("press");
      openingSessionRef.current = undefined;
      activeSessionIdRef.current = undefined;
      setActiveSessionId(undefined);
      setActiveRunId(undefined);
      setTranscript([]);
      setHistory(undefined);
      // No state may leak from a previous session: review, trace, plan tab and the explicit focus
      // selection all reset; the task binding is per-session by construction.
      pinnedLookupRef.current = undefined;
      setPinnedEvidence(undefined);
      setWhyAlert(undefined);
      setWhyDetail(undefined);
      setOpenReview(undefined);
      setTraceDetail(undefined);
      setSessionTab("chat");
      setFocusSelection(undefined);
      setComposerFocusToken((token) => token + 1);
      setNewSessionError(undefined);
      if (!arrive) return; // its session is on its way already
      setNewSessionPending(true);
      try {
        if (choose && !(await choose())) return arrive.fail();
        const result = emptyDraft ? { sessionId: emptyDraft.id } : (await client.invoke("session.create", { workspaceId, requestId: made.id } as never)) as { sessionId: string };
        const has = emptyDraft && harnessBindings.get(emptyDraft.id);
        const meant = has ? has.harnessId : await bindLastAgent(result.sessionId, made);
        // What was chosen on the new page goes with its session, before anything written there is sent to it.
        const { mode, taskId } = chosenOnRef.current[made.id] ?? {};
        if (mode !== undefined) {
          setAccessModeOverrides((prev) => ({ ...prev, [result.sessionId]: mode }));
          chooseOn(made.id, { mode: undefined });
        }
        if (taskId !== undefined) {
          chooseOn(made.id, { taskId: undefined });
          setOptimisticBind({ sessionId: result.sessionId, taskId });
          await client.invoke("session.task.bind", { sessionId: result.sessionId, taskId } as never).catch((e) => {
            setOptimisticBind(undefined);
            setTaskBindError(errorText(e));
          });
        }
        // Only when the person is still on its page: they are not pulled back from where they went.
        const still = activeSessionIdRef.current === undefined && pages.shown() === made;
        arrive.arrive(draftFor(result.sessionId), { sessionId: result.sessionId, agent: meant });
        if (still) {
          activeSessionIdRef.current = result.sessionId;
          setActiveSessionId(result.sessionId);
          rememberSession(workspaceId, result.sessionId);
          if (emptyDraft) await openSession(emptyDraft.id);
        }
      } catch (e) {
        // Visible, actionable failure (never console-only); "Try again" asks for the same session.
        arrive.fail();
        setNewSessionError(errorText(e));
      } finally {
        setNewSessionPending(false);
      }
    },
    [client, rememberSession, sessions, openSession, activeSessionId, showConversation, harnessBindings, harnessList.harnesses],
  );

  const newSession = useCallback(() => {
    if (currentWorkspaceId) void startNewSession(currentWorkspaceId);
  }, [currentWorkspaceId, startNewSession]);

  // Usage pass U3 (§12): "New session in <name>" — a workspace row's hover action. Selecting the
  // workspace (an idempotent re-select for a known path) switches the current pointer, then a
  // fresh durable session opens in it. The creation names the workspace by stable id explicitly,
  // so the current pointer and the creation can never race.
  const newSessionIn = useCallback(
    async (ws: WorkspaceRow) => {
      await startNewSession(ws.id, true, async () => {
        try {
          await chooseWorkspace(client, { path: ws.root, worldId: ws.executionWorldId ?? "local" }, { known: ws });
          return true;
        } catch (error) {
          setNewSessionError(errorText(error));
          return false;
        }
      });
    },
    [client, startNewSession],
  );

  // ---- Global keyboard shortcuts + command palette (T1a) -----------------------------------
  // `chordFor` is the effective chord (durable override, else shipped default) for an action id.
  const chordFor = useCallback((id: string) => effectiveChord(id, settings.shortcuts), [settings.shortcuts]);
  const closeCenterPanels = useCallback(() => {
    setExpertsPanelOpen(false);
    setWorkbenchOpen(false);
    if (pluginsPanelOpen) closePluginsPanel();
  }, [pluginsPanelOpen, closePluginsPanel]);

  const openFileSearch = useCallback((mode: "name" | "content") => {
    setPaletteOpen(false);
    setFileSearch(mode);
  }, []);
  const openFoundFile = useCallback((path: string, line?: number) => {
    if (!currentWorkspaceId) return;
    closeSettings();
    inspector.openInspector("files");
    requestFile({ workspaceId: currentWorkspaceId, path, ...(line ? { line } : {}) });
  }, [currentWorkspaceId, closeSettings, inspector.openInspector]);
  const actionHandlers = useRef<Record<string, () => void>>({});
  actionHandlers.current = {
    "open-command-palette": () => setPaletteOpen((open) => !open),
    "open-settings": () => (showSettings ? closeSettings() : openSettings()),
    "open-shortcuts": () => openSettings("shortcuts"),
    "toggle-sidebar": () => setCollapsed((c) => !c),
    "toggle-inspector": () => inspector.toggleInspector(),
    "go-to-file": () => openFileSearch("name"),
    "search-files": () => openFileSearch("content"),
    "new-session": () => {
      closeSettings();
      newSession();
    },
  };
  const shortcutOverridesRef = useRef(settings.shortcuts);
  shortcutOverridesRef.current = settings.shortcuts;
  // The Tauri shell dispatches menu actions into this bridge (desktop-native-completion B3);
  // in a browser or CLI context nothing registers it and the shell is not there to call it.
  // Handlers are read live on every dispatch so the bridge always routes to the current map.
  useEffect(() => {
    registerShellBridge(() => actionHandlers.current);
  }, []);
  const escapeStateRef = useRef({ showSettings, drawerOpen: false, closeDrawer: () => {} });
  escapeStateRef.current = { showSettings, drawerOpen: isMobile && !collapsed, closeDrawer: () => setCollapsed(true) };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        // Escape closes the topmost surface. Dialogs (OPEN_MODAL_STACK) and open menus own their
        // own Escape; the palette is a dialog; only then does it fall through to the Settings page.
        if (OPEN_MODAL_STACK.length > 0) return;
        if (document.querySelector('[aria-haspopup][aria-expanded="true"]')) return;
        if (escapeStateRef.current.drawerOpen) {
          e.preventDefault();
          escapeStateRef.current.closeDrawer();
          return;
        }
        if (escapeStateRef.current.showSettings) {
          e.preventDefault();
          closeSettings();
        }
        return;
      }
      // Cmd acts as Ctrl on Apple platforms, so the stored "Ctrl+K" is Cmd+K there.
      const event = { key: e.key, ctrlKey: e.ctrlKey || (isApplePlatform && e.metaKey), shiftKey: e.shiftKey, altKey: e.altKey, metaKey: !isApplePlatform && e.metaKey };
      // Every chord carries a modifier (shortcuts.ts refuses bare keys), so it can never be
      // someone typing. The composer is the default focus, so firing from <input>/<textarea> is
      // required (Ctrl+K from the composer); only a rich-text editing surface is protected, via
      // `isTypingTarget`'s contenteditable rule.
      const target = e.target as HTMLElement | null;
      const guard = target?.isContentEditable === true ? { tagName: "DIV", isContentEditable: true } : null;
      const action = resolveKeypress(event, shortcutOverridesRef.current, guard);
      const handler = action ? actionHandlers.current[action] : undefined;
      if (!handler) return;
      e.preventDefault();
      handler();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeSettings]);

  const paletteItems = useMemo<readonly PaletteItem[]>(() => {
    const items: PaletteItem[] = [];
    const go = (fn: () => void) => () => {
      closeSettings();
      fn();
    };
    items.push({ id: "new-session", group: "Actions", label: "New session", icon: <PlusIcon />, chord: chordFor("new-session"), keywords: "chat conversation create", run: () => actionHandlers.current["new-session"]?.() });
    items.push({ id: "go-to-file", group: "Actions", label: "Go to file", icon: <FileIcon />, chord: chordFor("go-to-file"), keywords: "open quick find name", run: () => openFileSearch("name") });
    items.push({ id: "search-files", group: "Actions", label: "Search in files", icon: <FileIcon />, chord: chordFor("search-files"), keywords: "grep find text content", run: () => openFileSearch("content") });
    items.push({ id: "add-workspace", group: "Actions", label: "Add workspace", icon: <FolderIcon />, keywords: "open folder project directory", run: go(() => setAddWorkspaceOpen(true)) });
    items.push({ id: "toggle-sidebar", group: "Actions", label: "Toggle sidebar", icon: <CollapseIcon />, chord: chordFor("toggle-sidebar"), keywords: "collapse expand navigation", run: () => setCollapsed((c) => !c) });
    items.push({ id: "toggle-inspector", group: "Actions", label: "Toggle inspector", icon: <PanelRightIcon />, chord: chordFor("toggle-inspector"), keywords: "right panel context changes details files config", run: () => inspector.toggleInspector() });
    items.push({
      id: "toggle-theme",
      group: "Actions",
      label: theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
      icon: theme === "dark" ? <SunIcon /> : <MoonIcon />,
      keywords: "appearance dark light mode",
      run: () => void client.invoke("settings.changeAppearance", { appearance: theme === "dark" ? "light" : "dark" } as never).then(() => toast.show("Settings saved")).catch(() => toast.show("Could not save that setting")),
    });
    items.push({
      id: "switch-model",
      group: "Actions",
      label: "Switch model",
      icon: <BotIcon />,
      keywords: "model provider change llm manage providers",
      run: go(() => {
        closeCenterPanels();
        if (currentWorkspaceId) setPickerRequest(true);
        else openSettings("models", modelConfig ? { edit: true } : { edit: false });
      }),
    });
    items.push({
      id: "choose-agent",
      group: "Actions",
      label: "Choose agent…",
      icon: <TerminalIcon />,
      keywords: "agent harness cli claude code codex opencode native cognate permission mode",
      run: go(() => {
        closeCenterPanels();
        if (currentWorkspaceId) requestAnimationFrame(() => document.getElementById("agent-chip")?.click());
        else openSettings("agents");
      }),
    });
    items.push({
      id: "refresh-agents",
      group: "Actions",
      label: "Refresh agent CLIs",
      icon: <TerminalIcon />,
      keywords: "agents harness detect installed rescan",
      run: go(() => {
        void harnessList.refresh().then(() => toast.show("Agent CLIs refreshed"));
      }),
    });
    items.push({ id: "experts", group: "Actions", label: "Experts & Teams", icon: <BotIcon />, keywords: "agents teams", run: go(() => { closeCenterPanels(); setExpertsPanelOpen(true); }) });
    if (currentWorkspaceId) items.push({ id:"compose",group:"Actions",label:"Canvas",icon:<WorkbenchIcon/>,keywords:"canvas note document diagram",run:go(()=>{closeCenterPanels();setSessionTab("chat");composing(true)}) })
    if (currentWorkspaceId) items.push({ id: "workbench", group: "Actions", label: "Workbench", icon: <WorkbenchIcon />, keywords: "tasks workflows automations", run: go(() => { closeCenterPanels(); setWorkbenchOpen(true); }) });
    items.push({ id: "plugins", group: "Actions", label: "Plugins", icon: <PluginIcon />, keywords: "extensions", run: go(() => { setExpertsPanelOpen(false); setWorkbenchOpen(false); setPluginsPanelOpen(true); }) });
    items.push({ id: "settings", group: "Settings", label: "Settings", icon: <GearIcon />, chord: chordFor("open-settings"), keywords: "preferences configuration", run: () => openSettings() });
    for (const section of SETTINGS_SECTIONS) {
      items.push({
        id: `settings-${section.id}`,
        group: "Settings",
        label: section.id === "shortcuts" ? "Keyboard shortcuts" : `Settings: ${section.label}`,
        icon: section.icon,
        ...(section.id === "shortcuts" ? { chord: chordFor("open-shortcuts") } : {}),
        keywords: `settings ${section.description}`,
        run: () => openSettings(section.id),
      });
    }
    for (const ws of workspaces) {
      items.push({
        id: `ws-${ws.id}`,
        group: "Workspaces",
        label: ws.title || ws.id,
        detail: ws.root,
        icon: <FolderIcon />,
        keywords: "workspace switch",
        run: go(() => void chooseWorkspace(client, { path: ws.root, worldId: ws.executionWorldId ?? "local" }, { known: ws }).catch((e) => toast.show(errorText(e)))),
      });
    }
    const titleOf = new Map(workspaces.map((w) => [w.id, w.title || w.id]));
    [...sessions]
      .filter((x) => x.archived !== true)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .forEach((session) => {
        items.push({
          id: `session-${session.id}`,
          group: "Sessions",
          label: session.title || "New Session",
          detail: titleOf.get(session.workspaceId) ?? "",
          icon: <SessionIcon />,
          keywords: "session conversation",
          run: go(() => {
            closeCenterPanels();
            void openSession(session.id).catch(() => {});
          }),
        });
      });
    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chordFor, theme, workspaces, sessions, currentWorkspaceId, modelConfig, client, toast, closeCenterPanels, openSession, openSettings, closeSettings, inspector]);

  // Close the sidebar's floating menus on outside click / Escape (same pattern as SettingMenu).
  useEffect(() => {
    if (!viewOptionsOpen && !chooseWsOpen && wsMenuFor === undefined) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (viewOptionsOpen && viewOptionsRef.current && !viewOptionsRef.current.contains(target)) setViewOptionsOpen(false);
      if (chooseWsOpen && chooseWsRef.current && !chooseWsRef.current.contains(target)) setChooseWsOpen(false);
      if (wsMenuFor !== undefined && !(target instanceof Element && target.closest(".workspace-actions-menu, .workspace-actions-btn"))) setWsMenuFor(undefined);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setViewOptionsOpen(false);
        setChooseWsOpen(false);
        setWsMenuFor(undefined);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [viewOptionsOpen, chooseWsOpen, wsMenuFor]);

  const { steers, put: putSteer, resend: resendSteer, withdraw: withdrawSteer } = useSteers(client, activeSessionId ?? "");
  // The steer turns this page has asked for and not yet seen on record, so they are not queued a second time meanwhile.
  const steersGoing = useRef(new Set<string>());
  const parkRef = useRef<(outgoing: Outgoing) => void>(() => undefined);
  const returnedRef = useRef(returnedMessages());
  /** Sessions with a turn asked for and no answer yet; what is written meanwhile waits behind it. */
  const startingRef = useRef(new Set<string>());
  const [released, setReleased] = useState(0);
  const beginTurn = useCallback(
    async (outgoing: Outgoing, on?: Page<ReturnType<typeof composerText>>) => {
      const { text: message, writtenFor, steerId, version } = outgoing;
      // J-SESSION-draft / J-RUN-task-attribution: submit into the *session's own* workspace (its
      // durable row), never the asynchronously-updated global "current" pointer, so a workspace
      // switch can never land a turn in the wrong workspace.
      const sendWorkspaceId = on?.workspaceId ?? sessions.find((s) => s.id === outgoing.sessionId)?.workspaceId ?? forkedIn.current.get(outgoing.sessionId ?? "") ?? currentSession?.workspaceId ?? currentWorkspaceId;
      if (!sendWorkspaceId) return false;
      // Nothing goes to an agent while something holds it: it waits, or without a conversation goes back to its box.
      if (heldRef.current(outgoing.sessionId)) {
        if (outgoing.sessionId) parkRef.current(outgoing);
        else {
          returnedRef.current.keep(outgoing);
          const draft = on?.draft ?? pages.shown().draft;
          draft.set([message, draft.get()].filter(Boolean).join("\n"));
        }
        return false;
      }
      let sessionId = activeSessionId ?? "";
      // The operator may open another session while this one is made and bound. The turn still runs, and the view stays
      // where they went.
      let shown = activeSessionId;
      // A page without a session is here only while it is the one on screen.
      const stillHere = () => (sessionId !== "" && activeSessionIdRef.current === sessionId) || (activeSessionIdRef.current === shown && (!on || pages.shown() === on));
      // The task this turn serves: the active session's durable binding, or — on the session-
      // creating first send — the parked choice, bound durably below before the run freezes it.
      let runTaskId = activeTaskId;
      const runHarnessId = writtenFor === NATIVE ? null : writtenFor;
      // The draft it was written in: this may run late, when the person is in another session.
      const ownDraft = on?.draft ?? draftFor(outgoing.sessionId);
      const putBack = () => {
        returnedRef.current.keep(outgoing);
        ownDraft.set([message, ownDraft.get()].filter(Boolean).join("\n"));
      };
      if (!sessionId) {
        // The hero composer's first send creates the conversation's durable identity first
        // (idempotent `session.create`), binds the parked task choice if any, and only then
        // starts the run — the same session.create the + button uses, so every conversation has
        // exactly one durable row and never a duplicate.
        // Sending again after the chosen CLI could not be bound asks for the same session, not a second one.
        // The page takes this as its one making, before anything is awaited: what is sent meanwhile waits for it.
        const arrive = on!.begin("message")!;
        try {
          const created = (await client.invoke("session.create", { workspaceId: sendWorkspaceId, requestId: on!.id } as never)) as { sessionId: string };
          sessionId = created.sessionId;
        } catch (e) {
          // The turn still runs (the run itself records the session row); the visible draft-
          // creation failure surfaces through the sidebar's error path on the next + click.
          console.error("session.create (first send) failed", e);
          sessionId = crypto.randomUUID();
        }
        if (pendingHarness.harnessId) {
          const choice = pendingHarness;
          try {
            await client.invoke("session.harness.bind", { sessionId, harnessId: choice.harnessId, ...(choice.permissionMode ? { permissionMode: choice.permissionMode } : {}), ...(choice.model ? { model: choice.model } : {}) } as never);
            setAgentBindError(undefined);
            setPendingHarness(undefined);
          } catch (e) {
            setAgentBindError(capabilityErrorMessage(e));
            putBack(); // nothing was sent, so the words go back
            arrive.fail();
            // Never fall through to a native model when CLI binding failed. The session is not opened either, so the
            // chosen CLI, access mode and task are still there for the next send.
            return false;
          }
        }
        usedAgents.current.set(sendWorkspaceId, { sessionId, choice: pendingHarness.harnessId ? pendingHarness : { harnessId: null } });
        startingRef.current.add(sessionId); // nothing written for it from here on passes this one
        const still = stillHere();
        arrive.arrive(draftFor(sessionId), { sessionId, agent: runHarnessId });
        if (still) {
          setActiveSessionId(sessionId);
          activeSessionIdRef.current = shown = sessionId;
          rememberSession(sendWorkspaceId, sessionId);
        }
        if (pendingTaskId) {
          const taskId = pendingTaskId;
          if (on) chooseOn(on.id, { taskId: undefined });
          setOptimisticBind({ sessionId, taskId });
          runTaskId = taskId;
          try {
            await client.invoke("session.task.bind", { sessionId, taskId } as never);
          } catch (e) {
            setOptimisticBind(undefined);
            console.error("session.task.bind (first send) failed", e);
          }
        }
      }
      const preset = activeSessionId ? (presetOverrides[sessionId] ?? settings.preset) : settings.preset;
      if (!activeSessionId) {
        const pending = on ? chosenOnRef.current[on.id]?.mode : undefined;
        if (pending !== undefined) {
          setAccessModeOverrides((prev) => ({ ...prev, [sessionId]: pending }));
          chooseAccess(sessionId, pending);
          chooseOn(on!.id, { mode: undefined });
        }
      }
      const at = clockTime();
      // J-E-plan: a leading "/plan " prefix (composer literal-insertion, reference-behavior-
      // matrix.md §6.3) enters plan mode server-side (`agent.coding`'s `plan.mode.changed` event) —
      // mirror the reference's inline notice optimistically here so it appears with this turn
      // rather than waiting a round trip for the `plans` projection to catch up.
      const enteringPlan = /^\/plan\s+\S/i.test(message) && !planState?.on;
      const rows: ChatMessage[] = [
        ...(enteringPlan ? [{ role: "system" as const, content: "plan · Plan mode on. Use /plan off to leave." }] : []),
        { sessionId, role: "user", content: message, at },
      ];
      if (stillHere()) setTranscript((prev) => [...prev, ...rows]);
      if (stillHere()) runStartedAtRef.current = Date.now();
      // A turn is submitted under the session's recorded choice, named by id. Where nothing is recorded the
      // mode shown is sent instead; the server only ever narrows it by what it has recorded.
      let access: { readonly accessChoice: string } | { readonly mode: PermissionMode };
      startingRef.current.add(sessionId); // before anything is awaited: the next message waits behind this one
      // Given up without a run, whose end would have let the queue go on.
      const unreserve = () => { startingRef.current.delete(sessionId); setReleased((n) => n + 1); };
      {
        const own = accessWrite.current[sessionId];
        if (own) {
          try {
            await own.done.catch(() => recordAccess(client, sessionId, own.mode));
          } catch (e) {
            console.error("recording the access choice failed", e);
            unreserve();
            putBack(); // never run under an access they did not choose
            return false;
          }
        }
        const latest = recordedChoices(accessState(client, sessionId)).at(-1);
        access = latest ? { accessChoice: latest.id } : { mode: activeSessionId ? effectiveAccessMode : settings.permission };
      }
      // A session bound to an external agent CLI runs `agent.harness` (same input shape); every other
      // session runs the native `agent.coding`.
      // One steer may be tried as a turn more than once: its record sees to it that it is given once. Each try has its own id.
      const messageId = steerId ? crypto.randomUUID() : outgoing.id;
      const turn = { sessionId, workspaceId: sendWorkspaceId, message: messageWithFocus(message), writtenFor, messageId, ...(steerId ? { steerId } : {}) };
      sentTo.current.add(sessionId);
      if (usedAgents.current.get(sendWorkspaceId)?.sessionId !== sessionId) {
        const { permissionMode, model } = harnessBindings.get(sessionId) ?? {};
        usedAgents.current.set(sendWorkspaceId, { sessionId, choice: { harnessId: runHarnessId, ...(permissionMode ? { permissionMode } : {}), ...(model ? { model } : {}) } });
      }
      let runId: string;
      if (!steerId) unsent.keepGoing({ id: messageId, sessionId, text: message, workspaceId: sendWorkspaceId, asked: true });
      try {
        runId = (await client.startRun(
          runHarnessId ? "agent.harness" : "agent.coding",
          runHarnessId
            ? ({ ...turn, ...access } as unknown as Json)
            : { ...turn, ...access, preset, ...(activeCaseId ? { caseId: activeCaseId } : {}), ...(runTaskId ? { taskId: runTaskId } : {}) } as unknown as Json,
          // Tabs that send the same steer on get one run; whether it is given at all is decided by its record.
          { idempotencyKey: steerId ? `steer:${sessionId}:${steerId}:${version}` : outgoing.id, correlationId: `session:${sessionId}` },
        )).runId;
      } catch (e) {
        if (steerId && (e as { code?: string }).code === "already_exists") {
          // Another tab already sent it, worded for what that tab had in front of it. The words are on its record.
          unreserve();
          setTranscript((prev) => prev.filter((m) => !rows.includes(m)));
          return true;
        }
        let found: string | null = null;
        if (!isRefusal(e)) {
          // The answer may only have been lost: nothing is said to be unsent until the server says so.
          setAgentBindError("It is not known yet whether your message was sent. Asking the server…");
          found = await runOfMessage((capability, input) => client.invoke(capability as never, input as never) as unknown as Promise<unknown>, { id: messageId, sessionId }, () =>
            setAgentBindError("It is not known whether your message was sent: the server does not answer. Asking again…"));
          setAgentBindError(undefined);
        }
        if (found === null) {
          unreserve();
          // No run, so nothing was sent: the row goes and the words go back to their session's box.
          setTranscript((prev) => prev.filter((m) => !rows.includes(m)));
          const why = capabilityErrorMessage(e);
          setAgentBindError(why.includes("Your message was not sent") ? why : `Your message was not sent: ${why}`);
          if (steerId) {
            // Its record still has the words, so it goes back to the queue. It is not tried again by itself.
            steersGoing.current.delete(`${steerId}:${version}`);
            setQueuedMessages([...queuedRef.current]);
            return true;
          }
          // After a lost answer the server was told to forget that id, so the words go again under a new one.
          returnedRef.current.keep({ ...outgoing, sessionId, ...(isRefusal(e) ? {} : { id: crypto.randomUUID() }) });
          const draft = draftFor(sessionId);
          draft.set([message, draft.get()].filter(Boolean).join("\n"));
          return false;
        }
        runId = found;
      }
      startingRef.current.delete(sessionId);
      if (stillHere()) setActiveRunId(runId);
      return true;
    },
    [client, harnessBindings, pendingHarness, currentWorkspaceId, currentSession, activeSessionId, activeTaskId, rememberSession, pendingTaskId, planState?.on, effectiveAccessMode, chooseAccess, settings.permission, presetOverrides, settings.preset, activeCaseId, messageWithFocus],
  );
  const send = useCallback(
    async (outgoing: Outgoing, on?: Page<ReturnType<typeof composerText>>) => {
      const { id, sessionId, text, steerId } = outgoing;
      if (!steerId) unsent.keepGoing({ id, sessionId, text, workspaceId: on?.workspaceId ?? "", asked: false });
      try {
        return await beginTurn(outgoing, on);
      } finally {
        if (!steerId) unsent.settled(id);
      }
    },
    [beginTurn],
  );
  // What was on its way when the page went: the server says whether it started a turn, and after "none" it never
  // will under that id. Then the words go back to their box. Until it answers, nothing passes them.
  const recovered = useRef(false);
  useEffect(() => {
    if (recovered.current) return;
    recovered.current = true;
    const open = new Map<string, number>(); // messages of each conversation still to be settled: the last one opens it
    for (const { id, sessionId, text, workspaceId, asked } of unsent.going()) {
      open.set(sessionId, (open.get(sessionId) ?? 0) + 1);
      if (sessionId) startingRef.current.add(sessionId);
      void (asked ? runOfMessage((capability, input) => client.invoke(capability as never, input as never) as unknown as Promise<unknown>, { id, sessionId }, () => {}) : Promise.resolve(null)).then((runId) => {
        if (runId === null) {
          const draft = sessionId ? draftFor(sessionId) : pages.of(workspaceId).draft;
          draft.set([text, draft.get()].filter(Boolean).join("\n"));
        }
        unsent.settled(id);
        open.set(sessionId, open.get(sessionId)! - 1);
        if (open.get(sessionId) === 0) startingRef.current.delete(sessionId);
        setReleased((n) => n + 1);
      });
    }
  }, [client]);

  const stop = useCallback(async () => {
    if (!activeRunId) return;
    await client.cancelRun(activeRunId, "user-cancelled");
  }, [client, activeRunId]);

  // "Plan mode on, press to turn off" (composer toggle) — equivalent to typing "/plan off" and
  // sending it: a new turn that `agent.coding` handles as a pure control command (no model call).
  /**
   * The message as the person has just written it, with the agent it is for. A page that does not know the
   * session's agent asks now, before it takes the message: nothing decides it later.
   */
  const writingRef = useRef<Promise<unknown>>(Promise.resolve());
  const write = useCallback(
    (text: string, sessionId: string): Promise<Outgoing | undefined> => {
      const changing = agentChangeRef.current?.sessionId === sessionId ? agentChangeRef.current : undefined;
      const settling = settlingRef.current.get(sessionId);
      const row = settling ? undefined : harnessBindings.get(sessionId);
      const agent = async (): Promise<string | null | undefined> => {
        if (!sessionId) return pendingHarness.harnessId;
        if (changing) return (await changing.done) ? changing.choice.harnessId : undefined; // never the agent they moved away from
        if (row) return row.harnessId;
        await settling;
        return ((await client.invoke("session.harness.resolve", { sessionId })) as unknown as { harnessId: string | null }).harnessId;
      };
      const asked = agent().then((id) => (id === undefined ? undefined : { writtenFor: id ?? NATIVE }));
      // In the order written, however long each takes to ask.
      const written = writingRef.current.then(() => asked).then(
        (known) => (known ? returnedRef.current.identify({ sessionId, text, ...known }) : undefined),
        (e: unknown) => {
          setAgentBindError(`Your message was not sent: ${capabilityErrorMessage(e)}`);
          return undefined;
        },
      );
      writingRef.current = written;
      const writing = crypto.randomUUID();
      unsent.keepGoing({ id: writing, sessionId, text, workspaceId: currentWorkspaceId ?? "", asked: false });
      return written.then((outgoing) => {
        unsent.settled(writing);
        if (!outgoing) {
          const draft = sessionId ? draftFor(sessionId) : pages.shown().draft;
          draft.set([text, draft.get()].filter(Boolean).join("\n"));
        }
        return outgoing;
      });
    },
    [client, harnessBindings, pendingHarness, currentWorkspaceId],
  );
  const park = useCallback((outgoing: Outgoing) => {
    if (outgoing.steerId) steersGoing.current.delete(`${outgoing.steerId}:${outgoing.version}`);
    queuedRef.current = enqueue(queuedRef.current, { ...outgoing, createdAt: Date.now() });
    setQueuedMessages(queuedRef.current);
  }, []);
  parkRef.current = park;
  /** Start a turn with it, or park it behind the one that is being started. `on` is the page it was written on. */
  const startTurn = useCallback(
    (outgoing: Outgoing, on?: Page<ReturnType<typeof composerText>>) => {
      if (!outgoing.sessionId) {
        const made = on!.draft.destination;
        if (!made) return void send(outgoing, on);
        void made.then((to) => {
          if (to) return park({ ...outgoing, sessionId: to.sessionId });
          returnedRef.current.keep(outgoing);
          on!.draft.set([on!.draft.get(), outgoing.text].filter(Boolean).join("\n"));
        });
      } else if (startingRef.current.has(outgoing.sessionId)) park(outgoing);
      else void send(outgoing);
    },
    [send, park],
  );
  /** Send from the draft of a session still being made: it waits for that session, and goes nowhere else. */
  const sendWhenOpen = useCallback((draft: ReturnType<typeof composerText>, message: string, choice: HarnessChoice | undefined) => {
    const id = crypto.randomUUID();
    const handedOver = draft.handOver(message);
    void draft.destination?.then((to) => {
      // No session came of it, or which agent it was to have is unknown: back in the box, unsent.
      if (to?.agent === undefined) draft.set([message, draft.get()].filter(Boolean).join("\n"));
      else park({ id, text: message, sessionId: to.sessionId, writtenFor: (choice ? choice.harnessId : to.agent) ?? NATIVE });
      handedOver();
    });
  }, [park]);
  // The agent shown while such a session is being made, which is what a message written then is for.
  const awaitedChoice = page?.sending ? pendingHarness : page?.choice;
  /** A message not written in the composer: a button, the browser panel. */
  const sendNow = useCallback(
    (text: string) => {
      if (page?.draft.destination) return sendWhenOpen(page.draft, text, awaitedChoice);
      void write(text, activeSessionId ?? "").then((outgoing) => outgoing && startTurn(outgoing, page));
    },
    [write, activeSessionId, startTurn, sendWhenOpen, page, awaitedChoice],
  );

  // "Plan mode on, press to turn off" (composer toggle) — equivalent to typing "/plan off" and
  // sending it: a new turn that `agent.coding` handles as a pure control command (no model call).
  const togglePlanMode = useCallback(() => sendNow("/plan off"), [sendNow]);

  // Send behavior while busy (usage pass U2, §11): Queue parks the message until the active run
  // settles; Steer cancels the run and sends immediately (the interrupted turn renders as the
  // usual "Stopped" partial).
  const deliverBusy = useCallback(
    (outgoing: Outgoing, behavior: SendBehavior, on?: Page<ReturnType<typeof composerText>>) => {
      // Words that resolve after a move go back to their box: the run they were meant for is out of view.
      if (activeSessionIdRef.current !== activeSessionId && activeSessionId) {
        if (outgoing.steerId) return park(outgoing);
        returnedRef.current.keep(outgoing);
        const draft = draftFor(activeSessionId);
        draft.set([outgoing.text, draft.get()].filter(Boolean).join("\n"));
        return;
      }
      if (behavior !== "steer" || heldRef.current(outgoing.sessionId)) return outgoing.sessionId ? park(outgoing) : startTurn(outgoing, on);
      if (!activeRunId || !activeSessionId) return startTurn(outgoing, on);
      // Steer now (V-004): the message joins the ACTIVE trajectory at the agent's next step boundary. It does not
      // cancel and restart the run. The words go to the instruction's record; the run claims it from there, and the
      // transcript says only what the record confirms.
      const { id, text, sessionId, writtenFor } = outgoing;
      const at = clockTime();
      setTranscript((prev) => [...prev.filter((m) => m.steerId !== id), { sessionId, role: "user", content: text, at }, { role: "system" as const, content: STEER_SENDING, steerId: id }]);
      if (outgoing.steerId) resendSteer(id, activeRunId);
      else putSteer({ id, sessionId, text, framed: messageWithFocus(text), writtenFor, into: activeRunId });
    },
    [activeRunId, activeSessionId, putSteer, resendSteer, messageWithFocus, park, startTurn],
  );
  const busySubmit = useCallback(
    (text: string, behavior: SendBehavior) => void write(text, activeSessionId ?? "").then((outgoing) => outgoing && deliverBusy(outgoing, behavior, page)),
    [write, activeSessionId, deliverBusy, page],
  );
  const cancelQueued = useCallback((id: string) => {
    const entry = queuedRef.current.find((m) => m.id === id);
    if (entry?.steerId) withdrawSteer(entry.steerId, entry.text);
    queuedRef.current = remove(queuedRef.current, id);
    setQueuedMessages(queuedRef.current);
  }, [withdrawSteer]);

  // T04: steer one parked message into the running turn. It leaves the queue first, so a successful
  // steer cannot also be sent again when the run settles — the text is in exactly one place.
  const steerQueued = useCallback(
    (message: QueuedMessage) => {
      if (message.sessionId !== activeSessionId || heldRef.current(message.sessionId)) return;
      if (message.steerId) steersGoing.current.add(`${message.steerId}:${message.version}`);
      queuedRef.current = remove(queuedRef.current, message.id);
      setQueuedMessages(queuedRef.current);
      const { createdAt: _, ...outgoing } = message;
      deliverBusy(outgoing, "steer");
    },
    [activeSessionId, deliverBusy],
  );

  useEffect(() => {
    if (streaming.status === "completed" && streaming.text) {
      const at = clockTime();
      const tookMs = Date.now() - runStartedAtRef.current;
      const editSummaries = editsOf<EditSummary>(toolEntries);
      const editSummary = editSummaries.at(-1);
      setTranscript((prev) => [...prev, { role: "assistant", content: streaming.text, at, ...(activeRunId ? { runId: activeRunId } : {}), tookMs, editSummary, ...(editSummaries.length > 0 ? { editSummaries } : {}), stepCount: toolEntries.length + 1, steps: toolEntries }]);
      setActiveRunId(undefined);
    } else if (streaming.status === "cancelled") {
      // T11 (J-H-cancellation): the partial streamed text is kept, not discarded, with a "Stopped"
      // status pill and no duration badge (reference-behavior-matrix.md §7).
      const at = clockTime();
      setTranscript((prev) => [...prev, { role: "assistant", content: streaming.text, at, cancelled: true, stepCount: toolEntries.length + 1, steps: settledSteps(toolEntries) }]);
      setActiveRunId(undefined);
    } else if (streaming.status === "failed") {
      // T11 (J-H-provider-error): "This turn failed" / message / CODE, plus the settled retry
      // disclosure (reference-behavior-matrix.md §8).
      const tookMs = Date.now() - runStartedAtRef.current;
      const retryCount = streaming.retries.length > 0 ? streaming.retries[streaming.retries.length - 1]!.attempt : undefined;
      setTranscript((prev) => [
        ...prev,
        {
          role: "assistant",
          content: "",
          failed: true,
          tookMs,
          retryCount,
          failureCode: streaming.failure?.code,
          failureMessage: streaming.failure?.message,
          stepCount: toolEntries.length + 1,
          steps: settledSteps(toolEntries),
        },
      ]);
      setActiveRunId(undefined);
    }
  }, [streaming.status, streaming.text, streaming.retries, streaming.failure, toolEntries]);

  const modelLabel = modelConfig ? `${modelConfig.model}` : undefined;
  const sessionTitle = currentSession?.title || "New Session";
  const breadcrumbTitle = sessionTitle.length > 64 ? `${sessionTitle.slice(0, 63)}…` : sessionTitle;
  // 04/05 hero landing (see HeroLanding's doc comment above): a workspace is chosen but no turn has
  // ever started in the active session — no transcript, nothing streaming, no run in flight.
  const unknownHistory = history !== undefined && history.sessionId === activeSessionId ? history : undefined;
  const showHero =
    Boolean(currentWorkspaceId) && transcript.length === 0 && streaming.status === "idle" && !activeRunId && !unknownHistory;
  const sessionTurns = transcript.filter((m) => m.role === "assistant").length;
  // D-25: one turn counter. The diff header's "Review · turn N" used the raw transcript index
  // (user messages counted), so it read "turn 2" while the composer said "1 turn". Both now
  // count assistant turns.
  const turnOrdinals = new Map<number, number>();
  let assistantTurnCounter = 0;
  transcript.forEach((m, i) => {
    if (m.role === "assistant") turnOrdinals.set(i, ++assistantTurnCounter);
  });
  const sessionSteps = transcript.reduce((sum, m) => sum + (m.stepCount ?? 0), 0);

  // ---- One source of truth for the center view -------------------------------------------------
  // The header's view switch and the sidebar entries both read `currentView` and write through
  // `setView`; the underlying booleans stay private to this block.
  const inSession = Boolean(currentWorkspaceId) && !showHero;
  const currentView: CenterView = expertsPanelOpen
    ? "experts"
    : pluginsPanelOpen
      ? "plugins"
      : workbenchOpen && currentWorkspaceId
        ? "workbench"
        : sessionTab === "trajectory" && inSession && !expertsPanelOpen
          ? "trajectory"
          : "conversation";
  const [compose, composing] = useState(false)
  // A page stands beside the canvas, where sources are read. Asking for the pane that was there brings that pane back.
  const beside = compose && surface === "browser" && !surfaceMaximized && roomy && Boolean(currentWorkspaceId);
  const askedFor = useRef(inspector.asked);
  useEffect(() => {
    if (askedFor.current === inspector.asked) return;
    askedFor.current = inspector.asked;
    if (beside) setSurface("none");
  }, [inspector.asked, beside]);
  // What a person keeps from a page waits here until the composition that is open for it takes it.
  const [kept, keep] = useState<readonly { workspaceId: string; clip: import("@godspeedai/cognate-ui-astryx/composition").Clip }[]>([]);
  const [pageToShow, showPage] = useState<{ url: string }>();
  const semantics = useMemo(() => semanticsAt(prefixedPath("/model"), bootToken()), []);
  const [excerpt,showExcerpt] = useState<import("./inspector/FilesTab.tsx").FileSelection & {workspaceId:string;consume:()=>void}>();
  const [fileRequest, requestFile] = useState<{workspaceId:string,path:string,resource?:import("@godspeedai/cognate-ui-astryx/composition").ViewerRequest["resource"],passage?:import("@godspeedai/cognate-ui-astryx/composition").Passage|undefined}>()
  // One per session, kept while the page is open: unsent words wait there when the person looks at another session.
  const textDrafts = useRef(new Map<string, ReturnType<typeof composerText>>());
  const draftFor = (key: string) => {
    let draft = textDrafts.current.get(key);
    if (!draft) textDrafts.current.set(key, (draft = composerText(key)));
    return draft;
  };

  /** The words of the message it leaves out go back in the box, to be put differently. */
  const forkSession = async (from: { readonly sessionId: string; readonly beforeRunId?: string }, workspaceId: string, words?: string) => {
    let sessionId: string;
    try {
      ({ sessionId } = (await client.invoke("session.create", { workspaceId, requestId: crypto.randomUUID(), from } as never)) as { sessionId: string });
    } catch (e) {
      return toast.show(`Could not fork: ${capabilityErrorMessage(e)}`);
    }
    forkedIn.current.set(sessionId, workspaceId);
    if (words) draftFor(sessionId).set(words);
    rememberSession(workspaceId, sessionId); // its row may not be here yet, and a reload is to open it
    toast.show("Forked. The conversation is copied; files stay as they are now.");
    await openSession(sessionId).catch(() => {}); // the page says so itself, and offers to load it again
  };

  /** A message can be left out only with its whole turn, so it is offered on the one that started the turn. */
  const forkBefore = (message: ChatMessage, index: number): { readonly onFork?: () => void } => {
    const next = transcript[index + 1];
    const runId = message.runId ?? (next?.role === "assistant" && transcript[index - 1]?.role !== "user" ? next.runId : undefined);
    const workspaceId = sessions.find((s) => s.id === activeSessionId)?.workspaceId;
    if (message.role !== "user" || !runId || !workspaceId) return {};
    return { onFork: () => void forkSession({ sessionId: message.sessionId, beforeRunId: runId }, workspaceId, message.content) };
  };
  const textDraft = activeSessionId ? draftFor(activeSessionId) : page!.draft;
  // Bound at the time of sending, so a message that takes a moment to prepare keeps the same destination.
  // The composer passes more than the text, which `send` would take for the agent the message was written for.
  // A conversation that could not be loaded takes nothing: the words stay in the box, under the error that says why.
  const held = (message: string) => textDraft.set([message, textDraft.get()].filter(Boolean).join("\n"));
  // While it is still loading, what is sent joins the queue, which waits for the conversation to be on screen.
  const queueNow = (message: string) => void write(message, activeSessionId!).then((outgoing) => outgoing && park(outgoing));
  const composerSend = textDraft.destination ? (message: string) => sendWhenOpen(textDraft, message, awaitedChoice) : unknownHistory ? (unknownHistory.failed === undefined ? queueNow : held) : sendNow;
  const composerBusySubmit = textDraft.destination ? (message: string) => sendWhenOpen(textDraft, message, awaitedChoice) : unknownHistory ? (unknownHistory.failed === undefined ? queueNow : held) : busySubmit;
  const discussSource = (text: string) => {
    textDraft.set([textDraft.get(), text].filter(Boolean).join("\n"));
    setComposerFocusToken(n => n + 1);
  };
  // Surfaces are read again when a capability is turned on or off: the address changes with what is on.
  const capabilitiesOn = (useProjection("workbench") ?? []).flatMap((row) => (row.key.startsWith("activation/") && (row.value as { state?: string }).state === "active" ? [`${row.key}@${(row.value as { version?: string }).version ?? ""}`] : [])).sort().join();
  const surfaces = usePersonalSurfaces({
    endpoint: { url: prefixedPath("/surfaces") + "?on=" + encodeURIComponent(capabilitiesOn), token: bootToken() },
    host: {
      parts: surfaceParts,
      actions: Object.fromEntries(Object.entries(surfaceActions).map(([id, { label }]) => [id, { label, run: () => paletteItems.find((item) => item.id === id)?.run() }])),
      lists: Object.fromEntries(Object.entries(surfaceLists).map(([id, { label }]) => [id, { label, items: paletteItems.filter((item) => item.id.startsWith(id === "sessions" ? "session-" : "ws-"))
        .map((item) => ({ id: item.id, label: item.label, ...(item.detail ? { detail: item.detail } : {}), open: item.run })) }])),
    },
    replies: useMemo(() => transcript.flatMap((m) => {
      const source = m.eventIds?.join(", ") || m.runId || "";
      return [
        ...(m.steps ?? []).flatMap((step) => { const raw = step.tool === "propose_surface" && (step.result as { surface?: string } | undefined)?.surface; return raw ? [{ source: step.toolCallId, text: "```surface\n" + raw + "\n```" }] : []; }),
        ...(m.role === "assistant" && !m.failed ? [{ source, text: m.content }] : []),
      ];
    }), [transcript]),
    onAsk: (text) => { setView("conversation"); discussSource(text); },
    reading: ".messages",
    starters: surfaceStarters,
    taught: true,
  });
  const setView = useCallback(
    (view: Exclude<CenterView, "plugins">) => {
      composing(view === "compose");
      if (pluginsPanelOpen) closePluginsPanel();
      setExpertsPanelOpen(view === "experts");
      setWorkbenchOpen(view === "workbench");
      if (view === "conversation" || view === "compose") setSessionTab("chat");
      if (view === "trajectory") setSessionTab("trajectory");
    },
    [pluginsPanelOpen, closePluginsPanel],
  );
  const viewLabel: Record<CenterView, string> = { conversation: "", compose: "", trajectory: "Trajectory", workbench: "Workbench", experts: "Experts & Teams", plugins: "Plugins" };
  const crumbs: string[] = [];
  const boundHarnessId = activeSessionId ? harnessBindings.get(activeSessionId)?.harnessId : null;
  const boundHarnessLabel = boundHarnessId ? agentLabel(harnessList.harnesses, boundHarnessId) : undefined;
  const workspaceCrumb = currentWorkspace?.title || currentWorkspace?.id;
  if (workspaceCrumb) crumbs.push(workspaceCrumb);
  if (currentView === "conversation" || currentView === "trajectory") {
    crumbs.push(inSession ? breadcrumbTitle : currentWorkspaceId ? "Start a session" : "Get started");
    if (inSession && boundHarnessLabel) crumbs.push(boundHarnessLabel);
  } else {
    crumbs.push(viewLabel[currentView]);
  }
  const appInvoke = useWorkspaceInvoke();
  const connection = useConnectionCount();
  const { inspection: containment, error: containmentError, refresh: refreshContainment } = useContainmentInspection(appInvoke, connection);
  const containmentFailed = containmentError !== undefined;
  useEffect(() => { refreshContainment(); }, [currentWorkspaceId, currentWorkspace?.executionWorldId, addWorkspaceOpen, refreshContainment]);
  const readOnly = currentWorkspace
    ? readOnlyState({ inspection: containment, failed: containmentFailed, external: Boolean(selectedCli), worldId: currentWorkspace.executionWorldId, folder: currentWorkspace.root })
    : undefined;
  // Read-only is said once, where the access mode would be.
  const postureOfCurrent = workspacePosture(currentWorkspace?.executionWorldId, currentWorkspace?.executionWorldId ? worlds.get(currentWorkspace.executionWorldId) : undefined, currentWorkspace?.root);

  if (activeSessionId && readOnly?.kind === "read-only") readOnlySessions.current.add(activeSessionId);
  heldRef.current = (writtenIn) => {
    if (readOnly?.kind === "unknown") return "Held: checking what agents may do here.";
    const wasReadOnly = [activeSessionId, writtenIn].some((id) => id !== undefined && readOnlySessions.current.has(id));
    return wasReadOnly && containment?.executionPosture === "uncontained-local"
      ? "Held: this conversation was read only, and the server now runs agents without a sandbox. Remove it, or copy it into a new conversation."
      : undefined;
  };
  // The rows of this conversation's steers say what is known about each. They are added back after a reload or a
  // look elsewhere, once this conversation's own messages are on screen; a taken-up one only once.
  const sentShown = useRef(new Set<string>());
  useEffect(() => {
    const here = steers.filter((a) => a.sessionId === activeSessionId);
    if (here.length === 0 || transcript.some((m) => m.role === "user" && m.sessionId !== activeSessionId) || !transcript.some((m) => m.role === "user")) return;
    let next = transcript;
    for (const steer of here) {
      const line = steer.status === "sending" ? STEER_SENDING : steerStatusLine(steer.status === "returned" ? "not-applied" : steer.status);
      const row = next.find((m) => m.steerId === steer.id);
      if (row && row.content !== line) next = next.map((m) => (m === row ? { ...m, content: line } : m));
      else if (!row && steer.mine && (steer.status === "sending" || steer.status === "pending" || steer.status === "unknown" || (steer.status === "applied" && !sentShown.current.has(steer.id)))) {
        next = [...next, { sessionId: steer.sessionId, role: "user", content: steer.text }, { role: "system", content: line, steerId: steer.id }];
      }
      if (steer.status === "applied") sentShown.current.add(steer.id);
    }
    if (next !== transcript) setTranscript(next);
  }, [steers, transcript, activeSessionId]);

  // What a run ended without waits in its conversation's queue; the queue follows the records.
  useEffect(() => {
    const returned = new Map(steers.filter((s) => s.status === "returned" && s.mine).map((s) => [s.id, s]));
    let next: readonly QueuedMessage[] = queuedRef.current.filter((m) => !m.steerId || m.sessionId !== activeSessionId || returned.has(m.steerId));
    for (const { id, sessionId, text, version, writtenFor } of returned.values()) {
      if (!steersGoing.current.has(`${id}:${version}`)) next = enqueue(next, { id, steerId: id, version, text, sessionId, writtenFor, createdAt: Date.now() });
    }
    if (next.length === queuedRef.current.length && next.every((m, i) => m === queuedRef.current[i])) return;
    queuedRef.current = next;
    setQueuedMessages(next);
  }, [steers, activeSessionId, queuedMessages]);

  const queuedHere = queuedMessages.filter((m) => m.sessionId === (activeSessionId ?? ""));
  const queueHeld = queuedHere[0] ? heldRef.current(queuedHere[0].sessionId) : undefined;

  // Dispatch one Queue-parked message once the run settles (status returns to idle after the settle
  // effect above has appended the finished turn and cleared activeRunId). Exactly one per idle
  // transition: the next dispatch happens on the next settle, so messages go out in order and never
  // two at a time.
  //
  // The guard is a ref, not just the status check: this effect also depends on `send`, whose identity
  // changes when its own dependencies do. Without the guard, a `send` identity change arriving while
  // still idle would dispatch a second message into the same idle window — two concurrent turns from
  // a queue that promises one at a time.
  const dispatchedForIdleRef = useRef(new Set<string>());
  useEffect(() => {
    if (streaming.status !== "idle") {
      dispatchedForIdleRef.current.clear();
      return;
    }
    const sessionId = activeSessionId ?? "";
    // Not into a conversation that is not on screen yet, nor past a turn whose answer is still out.
    if (activeRunId !== undefined || dispatchedForIdleRef.current.has(sessionId) || startingRef.current.has(sessionId) || history?.sessionId === sessionId) return;
    const { next, rest } = shift(queuedRef.current, sessionId);
    if (next === undefined || heldRef.current(next.sessionId)) return;
    dispatchedForIdleRef.current.add(sessionId);
    if (next.steerId) steersGoing.current.add(`${next.steerId}:${next.version}`);
    queuedRef.current = rest;
    setQueuedMessages(rest);
    let started = false;
    const { createdAt: _, ...outgoing } = next;
    void send(outgoing)
      .then((ran) => { started = ran; })
      .finally(() => {
        // No run came of it, so no settle will free the next one: free it here.
        if (started) return;
        dispatchedForIdleRef.current.delete(sessionId);
        setReleased((n) => n + 1);
      });
    // `queuedMessages.length` is a dependency so text *returned* to the queue by the steering settle
    // effect below is picked up: that can happen while already idle (the run it was steered into has
    // ended), so a status transition alone would never fire again and the text would sit parked with
    // no way to send it. The ref guard keeps this to one dispatch per idle window, so the remaining
    // entries still wait for the next settle.
  }, [streaming.status, send, queuedMessages.length, queueHeld, activeRunId, activeSessionId, released, history]);

  // Selecting something to inspect opens the inspector on the matching tab instead of replacing it.
  const { openInspector } = inspector;
  // #220: promote the pinned chip only when its lookup record folds into the chronology (steer
  // pattern), then open the inspector detail keyed by that lookupId (basis-id fallback under lag).
  useEffect(() => {
    if (!pinnedEvidence || pinnedEvidence.status !== "pending") return;
    if (!whyCompletionApplies(pinnedEvidence.lookupId, pinnedEvidence.lookupId, pinnedEvidence.sessionId, activeSessionId)) return;
    const rec = mergedConversationRecords.find((r) => r.lookupId === pinnedEvidence.lookupId);
    if (!rec) return;
    setPinnedEvidence((prev) => (prev?.lookupId === pinnedEvidence.lookupId ? { ...prev, status: "recorded" } : prev));
    setWhyDetail((prev) => (prev?.lookupId === pinnedEvidence.lookupId ? prev : {
      lookupId: pinnedEvidence.lookupId,
      ...((pinnedEvidence.sessionId ?? rec.sessionId) ? { sessionId: (pinnedEvidence.sessionId ?? rec.sessionId)! } : {}),
      ...(rec.taskId ? { taskId: rec.taskId } : {}),
      ...(rec.criterionId ? { criterionId: rec.criterionId } : {}),
      ...(rec.attemptId ? { attemptId: rec.attemptId } : {}),
      ...(rec.invocationId ? { invocationId: rec.invocationId } : {}),
      ...(rec.observationId ? { observationId: rec.observationId } : {}),
      ...(rec.operationId ? { operationId: rec.operationId } : {}),
    }));
    openInspector("details");
  }, [mergedConversationRecords, pinnedEvidence, openInspector, activeSessionId]);
  // PR69: lookup state renders only in its originating session (cleared on openSession too).
  const scopedPinnedEvidence = pinnedEvidence && (pinnedEvidence.sessionId === undefined || pinnedEvidence.sessionId === activeSessionId) ? pinnedEvidence : undefined;
  const scopedWhyDetail = whyDetail && (whyDetail.sessionId === undefined || whyDetail.sessionId === activeSessionId) ? whyDetail : undefined;
  const whyDetailRecord = scopedWhyDetail ? mergedConversationRecords.find((r) => r.lookupId === scopedWhyDetail.lookupId) : undefined;
  const whyDetailFact = scopedWhyDetail && outcomeTaskRow
    ? pickBasisDetail(outcomeTaskRow.facts, {
        attempt: scopedWhyDetail.attemptId ?? whyDetailRecord?.attemptId,
        invocation: scopedWhyDetail.invocationId ?? whyDetailRecord?.invocationId,
        observation: scopedWhyDetail.observationId ?? whyDetailRecord?.observationId,
        operation: scopedWhyDetail.operationId ?? whyDetailRecord?.operationId,
        criterion: scopedWhyDetail.criterionId ?? whyDetailRecord?.criterionId,
      })
    : undefined;
  const selectTrace = useCallback(
    (detail: typeof traceDetail) => {
      setOpenChildToolCallId(undefined);
      setWhyDetail(undefined);
      setTraceDetail(detail);
      if (detail) openInspector("details");
    },
    [openInspector],
  );
  const openSubagent = useCallback(
    (toolCallId: string) => {
      setTraceDetail(undefined);
      setWhyDetail(undefined);
      setOpenChildToolCallId(toolCallId);
      openInspector("details");
    },
    [openInspector],
  );

  // The mobile drawer: Esc/scrim close it (see the key handler), focus moves in on open and back to
  // the header's menu button on close, and picking where to go closes it.
  const drawerWasOpen = useRef(false);
  useEffect(() => {
    const open = isMobile && !collapsed;
    if (open && !drawerWasOpen.current) document.getElementById("sidebar-collapse-btn")?.focus();
    if (!open && drawerWasOpen.current) requestAnimationFrame(() => document.querySelector<HTMLElement>(".main-header-toggle")?.focus());
    drawerWasOpen.current = open;
  }, [isMobile, collapsed]);
  useEffect(() => {
    if (isMobile) setCollapsed(true);
  }, [isMobile, activeSessionId, currentView, settingsSection]);

  const boundRow = activeSessionId ? harnessBindings.get(activeSessionId) : undefined;
  const sessionContext = useSessionContext(activeSessionId ?? undefined);
  const agentChoice: HarnessChoice = activeSessionId
    ? agentChange?.sessionId === activeSessionId ? agentChange.choice : { harnessId: boundRow?.harnessId ?? null, ...(boundRow?.permissionMode ? { permissionMode: boundRow.permissionMode } : {}), ...(boundRow?.model ? { model: boundRow.model } : {}) }
    : newPage?.choice ?? pendingHarness;
  const changeAgent = useCallback(
    (next: HarnessChoice) => {
      setAgentBindError(undefined);
      if (!activeSessionId) {
        if (newPage) pages.choose(newPage, next);
        else setPendingHarness(next);
        return;
      }
      const before = agentChangeRef.current?.done;
      const done = (async () => {
        await before; // changes land in the order they were made
        try {
          await client.invoke("session.harness.bind", { sessionId: activeSessionId, harnessId: next.harnessId, ...(next.permissionMode ? { permissionMode: next.permissionMode } : {}), ...(next.model ? { model: next.model } : {}) } as never);
          return true;
        } catch (e) {
          setAgentBindError(capabilityErrorMessage(e));
          return false;
        }
      })();
      const change = { sessionId: activeSessionId, choice: next, done };
      agentChangeRef.current = change;
      setAgentChange(change);
      // Stored, it stands until the server's list shows it (below), or for a while if something else was chosen elsewhere since.
      void done.then((ok) => setTimeout(() => setAgentChange((c) => (c === change ? undefined : c)), ok ? 15_000 : 0));
    },
    [client, activeSessionId, newPage],
  );
  useEffect(() => {
    if (!agentChange) return;
    const { sessionId, choice, done } = agentChange;
    const row = harnessBindings.get(sessionId);
    const listed = row && row.harnessId === choice.harnessId
      && (!choice.permissionMode || row.permissionMode === choice.permissionMode) && (!choice.model || row.model === choice.model);
    if (listed) void done.then(() => setAgentChange((c) => (c === agentChange ? undefined : c)));
  }, [agentChange, harnessBindings]);
  const agentLocked = Boolean(activeRunId) || streaming.status === "streaming" || Boolean(pendingApproval);
  const nativePicker = (
    <ModelPicker
      config={modelConfig}
      agents={agentLocked ? [] : (harnessList.harnesses ?? []).filter(h=>h.installed).map(h=>({
        label:h.label, select:()=>{
          const mode=defaultModeFor(h);
          changeAgent({harnessId:h.id,...(mode ? {permissionMode:mode}:{})});
          setPickerRequest({ agent: h.id });
        }
      }))}
      openRequest={pickerRequest === true}
      onOpened={clearPickerRequest}
      onManage={() => openSettings("models")}
    />
  );
  const modelPicker = cliInfo
    ? <CliModelPicker requested={pickerRequest === true || pickerRequest?.agent === cliInfo.id} ack={clearPickerRequest} manage={()=>openSettings("models")} key={cliInfo.id} choice={agentChoice} info={cliInfo} change={changeAgent} locked={agentLocked} />
    : nativePicker;
  useNotices(sessions, activeSessionId, (id) => { showConversation(); void openSession(id).catch(() => {}); });
  const waitingElsewhere = sessions.filter((s) => s.lastStatus === "waiting" && s.archived !== true && s.id !== activeSessionId).length;
  // The window title is the shell's one sanctioned web→shell cue (desktop-native-completion
  // B3): states and counts only, never session content. Precedence (approval →
  // reconciliation → waiting → running) is titleStatus's documented contract, and the format
  // is a two-sided, test-pinned grammar the shell parses strictly.
  useEffect(() => {
    const states: TitleState[] = showHero
      ? [waitingElsewhere > 0 ? { kind: "approval", count: waitingElsewhere } : { kind: "idle" }]
      : [
          streaming.status === "streaming" ? { kind: "running" } : { kind: "idle" },
          ...(pendingApproval || waitingElsewhere > 0 ? [{ kind: "approval", count: waitingElsewhere + (pendingApproval ? 1 : 0) } satisfies TitleState] : []),
          ...(planReviewContinuation || governanceContinuation ? [{ kind: "waiting" } satisfies TitleState] : []),
          ...(ambiguousContinuation ? [{ kind: "reconciliation" } satisfies TitleState] : []),
        ];
    document.title = composeTitle(highestTitleState(states));
    // The Chromium --app fallback's beforeunload guard (B4) consults this flag; the entry
    // template installs that listener only when the boot's shell kind is "chromium-app".
    (window as unknown as { __wbInFlight?: boolean }).__wbInFlight = !showHero && states.some((s) => s.kind !== "idle");
  }, [waitingElsewhere, showHero, pendingApproval, planReviewContinuation, governanceContinuation, ambiguousContinuation, streaming.status]);
  // WP-23 (J-CASE-ASSIGNMENT-handoff): a handed-off assignment opens this conversation's run
  // through the capability, so the conversation follows it like any sent turn; its message is the
  // approved Brief's instruction.
  // The hand-off resolves later than the click: the operator may have opened another session meanwhile, so the
  // conversation follows the run only while its originating session is still the active one. Otherwise the
  // active session is left alone; the binding shows when the operator returns to the originating session.
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const handOffAssignment = useCallback(({ sessionId, runId, instruction }: { readonly sessionId: string; readonly runId: string; readonly instruction: string }) => {
    if (activeSessionIdRef.current !== sessionId) return;
    setTranscript((prev) => [...prev, { sessionId, role: "user", content: instruction, at: clockTime() }]);
    runStartedAtRef.current = Date.now();
    setActiveRunId(runId);
  }, []);
  const conversationState = showHero ? "idle" : pendingApproval || planReviewContinuation || ambiguousContinuation || governanceContinuation ? "waiting" : streaming.status === "streaming" ? "running" : "idle";
  const contextBar = currentWorkspaceId ? (
    <ComposerBar
      agentChip={<AgentChip harnesses={harnessList.harnesses} choice={agentChoice} locked={agentLocked} error={agentBindError} onChange={changeAgent} onOpenSettings={() => openSettings("agents")} />}
      agentNotice={<AgentNotice harnesses={harnessList.harnesses} choice={agentChoice} />}
      {...(activeSessionId ? { assignmentChip: <AssignmentChip key={activeSessionId} sessionId={activeSessionId} mode={effectiveAccessMode} preset={presetOverrides[activeSessionId] ?? settings.preset} state={conversationState} onHandedOff={handOffAssignment} held={() => heldRef.current(activeSessionId)} /> } : {})}
      workspaceId={currentWorkspaceId}
      {...(activeSessionId ? { sessionId: activeSessionId } : {})}
      {...(activeTaskId ? { taskId: activeTaskId } : {})}
      onTaskChange={(taskId) => void bindTask(taskId ?? null)}
      bindError={taskBindError}
      onOpenWorkbench={() => setView("workbench")}
      state={conversationState}
      steps={showHero ? 0 : toolEntries.length + 1}
      elapsedSeconds={showHero ? 0 : elapsedSeconds}
      approvalsPending={!showHero && pendingApproval ? 1 : 0}
      {...(!showHero && (boundRow?.harnessId ? boundRow.context : sessionContext?.context) ? { context: (boundRow?.harnessId ? boundRow.context : sessionContext?.context)! } : {})}
      {...(showHero ? {} : { workspaceTitle: currentWorkspace?.title || currentWorkspace?.id || "" })}
      {...(!showHero && currentWorkspace?.root ? { workspaceRoot: currentWorkspace.root } : {})}
      {...(readOnly ? {} : { posture: postureOfCurrent })}
      {...(resolvedAttention.referent ? { referent: { ref: resolvedAttention.referent, level: resolvedAttention.level } } : {})}
      onClearFocus={() => setFocusSelection(undefined)}
    />
  ) : undefined;

  const assistInvoke = useCallback((capability: string, input: unknown) => client.invoke(capability as never, input as never) as unknown as Promise<unknown>, [client]);
  const composerAssist: ComposerAssistValue = {
    invoke: assistInvoke,
    workspaceId: currentSession?.workspaceId ?? currentWorkspaceId,
    sessions: sessions
      .filter((s) => s.workspaceId === (currentSession?.workspaceId ?? currentWorkspaceId) && s.id !== activeSessionId && !s.archived)
      .map((s) => ({ id: s.id, title: s.title })),
    actions: {
      newSession: () => actionHandlers.current["new-session"]?.(),
      pickModel: () => {
        closeCenterPanels();
        if (currentWorkspaceId) setPickerRequest(true);
        else openSettings("models", modelConfig ? { edit: true } : { edit: false });
      },
      goToFile: () => openFileSearch("name"),
      searchFiles: () => openFileSearch("content"),
      showTerminal: () => setSurface("terminal"),
      showChanges: () => inspector.openInspector("changes"),
    },
    shortcuts: SHORTCUT_ACTIONS.map((a) => ({ label: a.label, chord: chordFor(a.id) })),
  };

  /** One composer for a conversation, below its transcript or below the canvas. */
  const conversationComposer = (
    <Composer
      textDraft={textDraft}
      disabled={composerDisabled || readOnly?.kind === "unknown"}
      sending={streaming.status === "streaming"}
      modelLabel={modelLabel}
      {...(modelPicker ? { modelControl: modelPicker } : {})}
      planMode={Boolean(planState?.on)}
      onSend={composerSend}
      onStop={stop}
      onTogglePlanMode={togglePlanMode}
      turns={sessionTurns}
      steps={sessionSteps}
      accessMode={effectiveAccessMode}
      onAccessModeChange={changeAccessMode}
      sendBehavior={settings.sendBehavior}
      onBusySubmit={composerBusySubmit}
      queued={queuedHere}
      doubtful={steers.filter((a) => a.sessionId === activeSessionId && (a.status === "unknown" || (a.status === "returned" && !a.mine)))}
      // While a run is going it goes to that run; otherwise it becomes a turn. The same instruction either way.
      onSendAgain={(steer) => !heldRef.current(steer.sessionId) && resendSteer(steer.id, activeRunId && streaming.status !== "idle" ? activeRunId : "")}
      onDiscard={(steer) => withdrawSteer(steer.id, steer.text)}
      {...(queueHeld ? { held: queueHeld } : {})}
      {...(readOnly?.kind === "unknown" ? { disabledReason: readOnly.reason } : {})}
      onCancelQueued={cancelQueued}
      onSteerQueued={steerQueued}
      focusToken={composerFocusToken}
      {...(contextBar ? { contextBar } : {})}
      {...(scopedPinnedEvidence ? { pinnedEvidence: scopedPinnedEvidence } : {})}
      onRemovePinnedEvidence={() => { pinnedLookupRef.current = undefined; setPinnedEvidence(undefined); setWhyAlert(undefined); }}
      {...(whyAlert ? { whyAlert } : {})}
    />
  );

  const browserPanel = surface === "browser" && currentWorkspaceId ? (
    <Suspense fallback={<div className="term-empty" role="status"><p>Loading the browser panel…</p></div>}>
      <BrowserPanel
        workspaceId={currentWorkspaceId}
        workspaceLabel={currentWorkspace?.title || currentWorkspaceId}
        maximized={surfaceMaximized}
        onToggleMaximize={() => setSurfaceMaximized((value) => !value)}
        onClose={() => setSurface("none")}
        onSendToConversation={sendNow}
        go={pageToShow}
        onKeep={({text,image,...web})=>{
          setView("compose");
          // Queued: the canvas may be waiting behind an approval, and each capture leaves only once it is taken.
          const clip = {text,web,...(image?{image}:{}),consume:()=>keep(queue=>queue.filter(k=>k.clip!==clip))};
          keep(queue=>[...queue,{workspaceId:currentWorkspaceId,clip}]);
        }}
      />
    </Suspense>
  ) : null;

  return (
    <AccessProvider state={readOnly} connection={connection} invoke={appInvoke} onProtect={(folder) => appInvoke("workspace.contained.select", { path: folder }).then(() => undefined)} onChanged={refreshContainment}>
    <ComposerAssistContext.Provider value={composerAssist}>
    <div className="app-shell" data-theme={theme}>
      {isMobile && !collapsed && <div className="drawer-scrim" onClick={() => setCollapsed(true)} aria-hidden="true" />}
      <aside
        id="app-sidebar"
        aria-label="Sidebar"
        className={`${collapsed ? "sidebar collapsed" : "sidebar"}${isMobile ? " sidebar-drawer" : ""}${showSettings && !isMobile ? " shell-hidden" : ""}`}
        style={isMobile ? undefined : { width: collapsed ? 0 : sidebarWidth }}
      >
        <div className="sidebar-top">
          <div className="brand">
            <LogoIcon />
            {!collapsed && (
              <span className="brand-text">
                Cognate
                <span className="brand-chip">Local Build</span>
              </span>
            )}
          </div>
          <button type="button" id="sidebar-collapse-btn" className="icon-btn" aria-controls="app-sidebar" aria-expanded={!collapsed} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} title={`${collapsed ? "Expand" : "Collapse"} sidebar (${chordLabel(chordFor("toggle-sidebar"))})`} aria-keyshortcuts={chordLabel(chordFor("toggle-sidebar"))} onClick={() => setCollapsed((c) => !c)}>
            <CollapseIcon />
          </button>
        </div>

        <button
          type="button"
          className="new-session-btn"
          aria-label="New session"
          title={`New session (${chordLabel(chordFor("new-session"))})`}
          aria-keyshortcuts={chordLabel(chordFor("new-session"))}
          onClick={newSession}
          disabled={!currentWorkspaceId || newSessionPending}
          aria-busy={newSessionPending}
        >
          <PlusIcon />
          {!collapsed && (newSessionPending ? "Creating…" : "New Session")}
          {!collapsed && !newSessionPending && <Kbd chord={chordFor("new-session")} className="kbd-right" />}
        </button>
        {newSessionError && (
          <p role="alert" className="new-session-error">
            {newSessionError}{" "}
            <button type="button" className="link-btn" onClick={newSession} disabled={!currentWorkspaceId || newSessionPending}>
              Try again
            </button>
          </p>
        )}

        {!collapsed && (
          <nav className="global-panels" aria-label="Global panels">
            <button
              type="button"
              className={currentView === "experts" ? "global-panel-btn active" : "global-panel-btn"}
              aria-label="Go to Experts & Teams"
              aria-current={currentView === "experts" ? "page" : undefined}
              onClick={() => {
                setView("experts");
                if (window.matchMedia("(max-width: 1023px)").matches) setCollapsed(true);
              }}
            >
              <BotIcon />
              Experts &amp; Teams
            </button>
            <button
              type="button"
              className={pluginsPanelOpen ? "global-panel-btn active" : "global-panel-btn"}
              aria-label="Plugins"
              aria-pressed={pluginsPanelOpen}
              onClick={() => {
                if (pluginsPanelOpen) closePluginsPanel();
                else { setPluginsPanelOpen(true); setExpertsPanelOpen(false); setWorkbenchOpen(false); }
              }}
            >
              <PluginIcon />
              Plugins
            </button>
            <button
              type="button"
              className={currentView === "workbench" ? "global-panel-btn active" : "global-panel-btn"}
              aria-label="Go to Workbench"
              aria-current={currentView === "workbench" ? "page" : undefined}
              disabled={!currentWorkspaceId}
              onClick={() => setView("workbench")}
            >
              <WorkbenchIcon />
              Workbench
            </button>
          </nav>
        )}

        {!collapsed && (
          <div className="workspaces-section">
            <div className="workspaces-header">
              <span>Workspaces</span>
              <div className="workspaces-header-actions">
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Search sessions"
                  aria-expanded={searchOpen}
                  title="Search sessions"
                  onClick={() => {
                    setSearchOpen((v) => !v);
                    if (searchOpen) setSessionSearch("");
                  }}
                >
                  <SearchIcon />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="View options"
                  aria-haspopup="menu"
                  aria-expanded={viewOptionsOpen}
                  title="View options"
                  onClick={() => setViewOptionsOpen((v) => !v)}
                >
                  <SlidersIcon />
                </button>
                {viewOptionsOpen && (
                  <div role="menu" className="workspaces-view-options" ref={viewOptionsRef}>
                    <span className="view-options-group-label">Group by</span>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={groupBy === "workspace-sections"}
                      onClick={() => {
                        setGroupBy("workspace-sections");
                        setViewOptionsOpen(false);
                      }}
                    >
                      {GROUP_BY_LABELS["workspace-sections"]}
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={groupBy === "workspace-tree"}
                      onClick={() => {
                        setGroupBy("workspace-tree");
                        setViewOptionsOpen(false);
                      }}
                    >
                      {GROUP_BY_LABELS["workspace-tree"]}
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={groupBy === "in-one-list"}
                      onClick={() => {
                        setGroupBy("in-one-list");
                        setViewOptionsOpen(false);
                      }}
                    >
                      {GROUP_BY_LABELS["in-one-list"]}
                    </button>
                    <span className="view-options-group-label">Order by</span>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={orderBy === "manual"}
                      onClick={() => {
                        setOrderBy("manual");
                        setViewOptionsOpen(false);
                      }}
                    >
                      Manual
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={orderBy === "last-updated"}
                      onClick={() => {
                        setOrderBy("last-updated");
                        setViewOptionsOpen(false);
                      }}
                    >
                      Last updated
                    </button>
                    <span className="view-options-group-label">Filter sessions</span>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={archiveFilter === "hide-archived"}
                      onClick={() => {
                        setArchiveFilter("hide-archived");
                        setViewOptionsOpen(false);
                      }}
                    >
                      {ARCHIVE_FILTER_LABELS["hide-archived"]}
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={archiveFilter === "show-archived"}
                      onClick={() => {
                        setArchiveFilter("show-archived");
                        setViewOptionsOpen(false);
                      }}
                    >
                      {ARCHIVE_FILTER_LABELS["show-archived"]}
                    </button>
                  </div>
                )}
                <button type="button" className="icon-btn" aria-label="Add workspace" title="Add workspace" onClick={() => setAddWorkspaceOpen(true)}>
                  <PlusIcon />
                </button>
              </div>
            </div>
            {searchOpen && (
              <div className="workspaces-search-row" role="search" aria-label="Search sessions">
                <input
                  aria-label="Search session names"
                  placeholder="Search session names"
                  value={sessionSearch}
                  onChange={(e) => setSessionSearch(e.currentTarget.value)}
                  autoFocus
                />
                <button type="button" className="icon-btn" aria-label="Clear search" onClick={() => setSessionSearch("")}>
                  ×
                </button>
              </div>
            )}
            <HandoffList onOpen={openHandoffConversation} />
            <div role="tree" aria-label="Sessions" className="session-tree">
              {workspaces.length === 0 ? (
                <p className="empty-state small">No workspace selected</p>
              ) : (() => {
                // Sessions of a deleted workspace stay in the event history but leave the list (no raw-id rows).
                const knownWorkspaceIds = new Set(workspaces.map((w) => w.id));
                const visibleSessions = sessions.filter((s) => knownWorkspaceIds.has(s.workspaceId));
                const grouped = groupSessions({ workspaces, sessions: visibleSessions, groupBy, orderBy, archiveFilter, search: sessionSearch });
                const hiddenCount = hiddenArchiveCount(visibleSessions, archiveFilter);
                const renderRow = (session: SessionRow) => (
                  <SessionRowButton
                    key={session.id}
                    session={session}
                    active={session.id === activeSessionId}
                    planPending={planReviewPendingSessions.has(session.id)}
                    {...(harnessBindings.get(session.id)?.harnessId ? { harnessLabel: agentLabel(harnessList.harnesses, harnessBindings.get(session.id)!.harnessId) } : {})}
                    onOpen={() => openSession(session.id).catch(() => {})}
                    onRename={() => setRenameSessionFor({ id: session.id, title: session.title })}
                    {...(session.lastStatus === "draft" ? {} : { onFork: () => void forkSession({ sessionId: session.id }, session.workspaceId) })}
                    onTogglePin={() => {
                      const pinned = session.pinned === true;
                      void client
                        .invoke("session.setPinned", { sessionId: session.id, pinned: !pinned } as never)
                        .then(() => toast.show(pinned ? "Session unpinned" : "Session pinned to the top"))
                        .catch((e) => console.error("session.setPinned failed", e));
                    }}
                    {...(workspaces.find((w) => w.id === session.workspaceId)?.root
                      ? {
                          onCopyPath: () => {
                            const root = workspaces.find((w) => w.id === session.workspaceId)?.root ?? "";
                            void navigator.clipboard?.writeText(root).then(() => toast.show("Workspace path copied"), () => toast.show("Could not copy the path"));
                          },
                        }
                      : {})}
                    onToggleArchive={() => {
                      const archived = session.archived !== true;
                      void client
                        .invoke("session.setArchived", { sessionId: session.id, archived } as never)
                        .then(() =>
                          toast.show(archived ? "Session archived" : "Session restored", {
                            action: {
                              label: "Undo",
                              onAction: () => void client.invoke("session.setArchived", { sessionId: session.id, archived: !archived } as never).catch((e) => console.error("session.setArchived failed", e)),
                            },
                          }),
                        )
                        .catch((e) => console.error("session.setArchived failed", e));
                    }}
                  />
                );
                const notice =
                  hiddenCount > 0 ? (
                    <p className="empty-state small archive-hidden-notice">
                      {hiddenCount} archived conversation{hiddenCount === 1 ? "" : "s"} hidden.{" "}
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => setArchiveFilter("show-archived")}
                      >
                        Show archived
                      </button>
                    </p>
                  ) : null;
                if (grouped.flat) {
                  const hasAnySession = sessions.length > 0;
                  return (
                    <>
                      {grouped.flat.length === 0 ? (
                        hasAnySession && hiddenCount > 0 ? (
                          notice
                        ) : (
                          <p className="empty-state small">No sessions yet</p>
                        )
                      ) : (
                        grouped.flat.map(renderRow)
                      )}
                      {grouped.flat.length > 0 && notice}
                    </>
                  );
                }
                const groups = grouped.groups ?? [];
                if (groups.length === 0 && hiddenCount > 0) return notice;
                return groups.map((group) => {
                  const collapsedWs = collapsedWorkspaces.has(group.workspaceId);
                  return (
                    <div key={group.workspaceId} role="treeitem" aria-expanded={!collapsedWs} className="workspace-row">
                      <span
                        className="workspace-row-label"
                        title={
                          group.executionWorldId && group.executionWorldId !== "local"
                            ? `${worlds.get(group.executionWorldId)?.label ?? group.executionWorldId}: ${group.root}`
                            : group.root
                        }
                      >
                        <FolderIcon aria-hidden="true" />
                        {group.title}
                        {(() => {
                          const posture = workspacePosture(group.executionWorldId, group.executionWorldId ? worlds.get(group.executionWorldId) : undefined, group.root, folderState(containment, containmentFailed, group.executionWorldId));
                          return (
                            <span className="workspace-world-badge" title={posture.detail}>
                              {posture.short}
                            </span>
                          );
                        })()}
                        <button
                          type="button"
                          className="icon-btn workspace-new-session-btn"
                          aria-label={`New session in ${group.title}`}
                          title={`New session in ${group.title}`}
                          onClick={() =>
                            void newSessionIn({ id: group.workspaceId, title: group.title, root: group.root, ...(group.executionWorldId ? { executionWorldId: group.executionWorldId } : {}) })
                          }
                        >
                          <PlusIcon />
                        </button>
                        <button
                          type="button"
                          className="icon-btn workspace-actions-btn"
                          aria-label={`Workspace actions for ${group.title}`}
                          aria-haspopup="menu"
                          aria-expanded={wsMenuFor === group.workspaceId}
                          title={`Workspace actions for ${group.title}`}
                          onClick={() => setWsMenuFor(wsMenuFor === group.workspaceId ? undefined : group.workspaceId)}
                        >
                          <MoreIcon />
                        </button>
                        {wsMenuFor === group.workspaceId && (
                          <div role="menu" className="workspace-actions-menu">
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setWsMenuFor(undefined);
                                setRenameFor({ id: group.workspaceId, title: group.title });
                              }}
                            >
                              Rename
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setWsMenuFor(undefined);
                                setDeleteFor({ id: group.workspaceId, title: group.title, root: group.root, sessionCount: visibleSessions.filter((x) => x.workspaceId === group.workspaceId).length });
                              }}
                            >
                              Delete workspace
                            </button>
                          </div>
                        )}
                      </span>
                      {!collapsedWs && (
                        <div className="session-rows" role={group.sessions.length ? "group" : undefined}>
                          {group.sessions.length === 0 ? (
                            <p className="empty-state small">No sessions yet</p>
                          ) : (
                            group.sessions.map(renderRow)
                          )}
                        </div>
                      )}
                    </div>
                  );
                });
              })()}
            </div>
          </div>
        )}

        <div className="sidebar-bottom">
          <button type="button" className="icon-btn" aria-label="Command palette" title={`Command palette (${chordLabel(chordFor("open-command-palette"))})`} aria-keyshortcuts={chordLabel(chordFor("open-command-palette"))} onClick={() => setPaletteOpen(true)}>
            <CommandIcon />
            {!collapsed && <span>Search &amp; commands</span>}
            {!collapsed && <Kbd chord={chordFor("open-command-palette")} className="kbd-right" />}
          </button>
          <button type="button" className="icon-btn" aria-label="Settings" onClick={() => openSettings()} title={`Settings (${chordLabel(chordFor("open-settings"))})`} aria-keyshortcuts={chordLabel(chordFor("open-settings"))}>
            <GearIcon />
            {!collapsed && <span>Settings</span>}
            {!collapsed && <Kbd chord={chordFor("open-settings")} className="kbd-right" />}
          </button>
        </div>
        {!collapsed && !isMobile && (
          <ResizeHandle
            edge="right"
            label="Resize sidebar"
            controls="app-sidebar"
            value={sidebarWidth}
            min={SIDEBAR_MIN}
            max={SIDEBAR_MAX}
            defaultValue={SIDEBAR_DEFAULT}
            onChange={setSidebarWidth}
          />
        )}
      </aside>

      {showSettings && (
        <SettingsPage
          onClose={closeSettings}
          section={settingsSection}
          startWizard={settingsWizard}
          onSectionChange={setSettingsSection}
          settings={settings}
          workspaceId={currentWorkspaceId}
          onChangeShortcuts={(shortcuts) => client.invoke("settings.changeShortcuts", { shortcuts } as never) as unknown as Promise<void>}
        />
      )}
      <main id="main-content" className={showSettings ? "center-column shell-hidden" : "center-column"}>
        <MainHeader
          sidebarHidden={collapsed}
          onShowSidebar={() => setCollapsed(false)}
          sidebarChord={chordFor("toggle-sidebar")}
          crumbs={crumbs}
          view={currentView==="conversation"&&compose&&currentWorkspaceId?"compose":currentView}
          views={[
            { id: "conversation", label: "Conversation" },
            { id: "compose", label: "Canvas", short: "Canvas", disabled: !currentWorkspaceId },
            { id: "trajectory", label: "Trajectory", hidden: !settings.codingTools, disabled: !inSession },
            { id: "workbench", label: "Workbench", disabled: !currentWorkspaceId },
            { id: "experts", label: "Experts & Teams", short: "Experts", ariaLabel: "Experts and Teams" },
          ]}
          onViewChange={setView}
          mode={
            <PresetMenu
              current={currentSession?.mode === "ptc" ? "ptc" : currentSession?.mode === "minimal" ? "minimal" : currentSession?.mode === "standard" ? "standard" : undefined}
              fallback={settings.preset}
              onPick={(preset) => {
                if (activeSessionId) setPresetOverrides((prev) => ({ ...prev, [activeSessionId]: preset }));
                else void client.invoke("settings.changePreset", { preset } as never).catch((e) => console.error("settings.changePreset failed", e));
              }}
            />
          }
          trailing={
            <>
              {currentWorkspaceId && (
                <button
                  type="button"
                  className={`icon-btn surface-toggle${surface === "terminal" ? " active" : ""}`}
                  aria-pressed={surface === "terminal"}
                  aria-label={surface === "terminal" ? "Hide terminal" : "Show terminal"}
                  title={surface === "terminal" ? "Hide terminal" : "Show terminal"}
                  onClick={() => toggleSurface("terminal")}
                >
                  <TerminalIcon />
                </button>
              )}
              {currentWorkspaceId && (
                <button
                  type="button"
                  className={`icon-btn surface-toggle${surface === "browser" ? " active" : ""}`}
                  aria-pressed={surface === "browser"}
                  aria-label={surface === "browser" ? "Hide browser" : "Show browser"}
                  title={surface === "browser" ? "Hide browser" : "Show browser"}
                  onClick={() => toggleSurface("browser")}
                >
                  <GlobeIcon />
                </button>
              )}
              {inSession && subagentRows.length > 0 ? (
              <div className="subagent-count-wrap">
                <button type="button" className="subagent-count-btn" aria-expanded={subagentsExpanded} onClick={() => setSubagentsExpanded((v) => !v)}>
                  {subagentRows.length} subagent{subagentRows.length === 1 ? "" : "s"}
                </button>
                {subagentsExpanded && <SubagentTree rows={subagentRows} onOpen={(row) => openSubagent(row.toolCallId)} />}
              </div>
            ) : undefined}
            </>
          }
          inspectorOpen={inspector.open}
          onToggleInspector={inspector.toggleInspector}
          inspectorChord={chordFor("toggle-inspector")}
        />
        {surfaces.bar}
        {surfaces.top}
        {handoffMissing && <p className="handoff-origin" role="alert">{handoffMissing}</p>}
        {currentView==="conversation" && <SessionHandoffOrigin sessionId={activeSessionId} />}
        {expertsPanelOpen ? (
          <ExpertsTeamsPanel workspaceId={currentWorkspaceId} openConversationId={handoffConversation} onConversationOpened={() => setHandoffConversation(undefined)} onOpenSettings={() => openSettings("models")} />
        ) : pluginsPanelOpen ? (
          <PluginsPanel
            detailId={detailPluginId}
            onClose={closePluginsPanel}
            onOpenDetail={openPluginDetail}
            onCloseDetail={closePluginDetail}
            onOpenModelSettings={() => openSettings("models", modelConfig ? { edit: true } : { edit: false })}
          />
        ) : workbenchOpen && currentWorkspaceId ? (
          <WorkbenchView
            workspaceId={currentWorkspaceId}
            workspaceLabel={workspaces.find((w) => w.id === currentWorkspaceId)?.title || currentWorkspaceId}
            {...(activeSessionId ? { sessionId: activeSessionId } : {})}
            {...(activeTaskId ? { activeTaskId } : {})}
            onWorkOnTask={(taskId) => {
              // J-TASK-scope: "Work on this task" is an explicit binding decision — durable when a
              // conversation is open, a parked choice when the Workbench was opened from the
              // session-less hero (consumed and made durable by the first send).
              void bindTask(taskId);
              setWorkbenchOpen(false);
            }}
            onTaskCreatedInSession={(taskId) => {
              void bindTask(taskId);
            }}
            onFocus={setFocusSelection}
            onClose={() => setWorkbenchOpen(false)}
          />
        ) : !currentWorkspaceId && !workspacesKnown ? (
          // Until the list is here, nobody can say that there is no workspace.
          <div className="term-empty" role="status"><p>Loading workspaces…</p></div>
        ) : !currentWorkspaceId ? (
          <WorkspaceChooser {...(modelConfig ? {} : { onConnectModel: () => openSettings("models", { edit: false }) })} />
        ) : compose && currentView==="conversation" && !pendingApproval && !planReviewContinuation && !governanceContinuation && !ambiguousContinuation ? (
          <>
            <CompositionWorkspace reveal={passage=>{
              const path=passage?.source.path??"";
              if(path && (!passage?.source.rootId || passage.source.rootId===currentWorkspaceId))setFocusSelection({kind:"file",id:path,label:path,workspaceId:currentWorkspaceId});
              inspector.openInspector("files");requestFile({workspaceId:currentWorkspaceId,path,passage});
            }} fileSelection={excerpt?.workspaceId===currentWorkspaceId?excerpt:undefined} endpoint={{url:prefixedPath("/notebooks")+"?workspace="+encodeURIComponent(currentWorkspaceId),token:bootToken()}} scope={"workbench:"+currentWorkspaceId}
              semantics={semantics} artifacts={{url:prefixedPath("/artifacts"),token:bootToken()}} checks={{url:prefixedPath("/claims"),token:bootToken()}}
              clip={kept.find(k=>k.workspaceId===currentWorkspaceId)?.clip}
              openWeb={web=>{setSurface("browser");showPage({url:web.url})}}
              saveMarkdown={(name,text)=>saveUnderFreeName(name,path=>client.invoke("workspace.file.create",{workspaceId:currentWorkspaceId,path,text} as never).catch(e=>{throw new Error(capabilityErrorMessage(e))}))}
              proposals={transcript.flatMap(m=>{const source=m.eventIds?.join(", ") || m.runId;return m.role==="assistant"&&!m.failed&&source?[{source,text:m.content}]:[]}).reverse()}
              sources={governedItems.flatMap(item=>item.kind==="record"?[]:[{
                id:"surface:"+item.envelope.surfaceId,label:item.kind+" "+item.envelope.surfaceId,
                view:<SharedSurface surface={item.envelope} projection={item.projection} loadDetail={loadSurfaceDetail} onWhy={askWhy}/>
              }])}
              openFile={(path,resource)=>{if(!resource || resource.rootId===currentWorkspaceId)setFocusSelection({kind:"file",id:path,label:path,workspaceId:currentWorkspaceId});inspector.openInspector("files");requestFile({workspaceId:currentWorkspaceId,path,resource})}}
              onDiscuss={discussSource} />
            {conversationComposer}
          </>
        ) : showHero ? (
          <>
          <HeroLanding
            textDraft={textDraft}
            workspaceLabel={currentWorkspace?.title || currentWorkspace?.id || ""}
            modeLabel={AGENT_PRESET_LABELS[settings.preset]}
            composerDisabled={composerDisabled || readOnly?.kind === "unknown"}
            modelLabel={modelLabel}
            {...(modelPicker ? { modelControl: modelPicker } : {})}
            noModelNotice={modelConfig || selectedCli ? undefined : hasCli ? <p className="cli-hint">Choose a model below to browse installed agents or connect a provider.</p> : <ConnectModelNotice onConnect={() => openSettings("models", { edit: false })} />}
            onSend={composerSend}
            accessMode={effectiveAccessMode}
            onAccessModeChange={changeAccessMode}
            sendBehavior={settings.sendBehavior}
            workspaces={workspaces}
            onSwitchWorkspace={(ws) => void newSessionIn(ws)}
            onAddWorkspace={() => setAddWorkspaceOpen(true)}
            composerFocusToken={composerFocusToken}
            {...(contextBar ? { contextBar } : {})}
          />
          </>
        ) : (
          <>
            {sessionTab === "trajectory" ? (
              <TrajectoryView trace={trace} onSelect={selectTrace} />
            ) : (
            <MessagesPane sessionId={activeSessionId} sent={transcript.reduce((n, m) => n + (m.role === "user" ? 1 : 0), 0)} fontSize={settings.fontSize}>
              {unknownHistory?.failed !== undefined && (
                <p className="wb-error" role="alert">
                  This conversation could not be loaded: {unknownHistory.failed}{" "}
                  <button type="button" className="composer-queue-action" onClick={() => void openSession(unknownHistory.sessionId).catch(() => {})}>Try again</button>
                </p>
              )}
              {transcript.length === 0 && streaming.status === "idle" && !unknownHistory && <p className="empty-state">Start the conversation below.</p>}
              <ContextSummaryLine sessionId={activeSessionId ?? undefined} />
              {transcript.map((message, index) => (
                <Fragment key={index}>
                  {(governedSegments.before[index]?.length ?? 0) > 0 && <ConversationTimeline items={governedSegments.before[index]} loadDetail={loadSurfaceDetail} onAskWhy={askWhy} onOpenWhyDetail={openWhyDetail} />}
                  <MessageBubble
                    message={message}
                    turnNumber={turnOrdinals.get(index) ?? 1}
                    onOpenReview={openReviewPanel}
                    workDetails={workDetails}
                    {...forkBefore(message, index)}
                    {...(message.failed && index === transcript.length - 1 && streaming.status !== "streaming"
                      ? { onRetry: () => { const prior = transcript.slice(0, index).reverse().find((m) => m.role === "user"); if (message.failureCode === "SESSION_LOST") sendNow(CONTINUE_AFTER_LOSS); else if (prior?.role === "user" && prior.sessionId === activeSessionId) sendNow(prior.content); } }
                      : {})}
                  />
                </Fragment>
              ))}
              {governedSegments.after.length > 0 && <ConversationTimeline items={governedSegments.after} loadDetail={loadSurfaceDetail} onAskWhy={askWhy} onOpenWhyDetail={openWhyDetail} />}
              <ContinueTurn sessionId={activeSessionId ?? undefined} busy={streaming.status === "streaming"} onContinue={() => sendNow("Continue")} />
              {streaming.status === "streaming" && (
                <>
                  <MessageBubble
                    message={{ role: "assistant", content: streaming.text, streaming: true }}
                    elapsedSeconds={elapsedSeconds}
                    currentAction={(() => {
                      const last = toolEntries[toolEntries.length - 1];
                      return last && last.status === "running" ? toolActionLabel(last, workDetails) : undefined;
                    })()}
                  />
                  {streaming.retries.length > 0 && (
                    <RetryCard
                      retries={streaming.retries}
                      provider={modelConfig ? (modelConfig.baseURL ? `${modelConfig.providerId} (${modelConfig.baseURL})` : modelConfig.providerId) : "the model provider"}
                      onStop={() => void stop()}
                      onOpenSettings={() => openSettings("models", modelConfig ? { edit: true } : { edit: false })}
                    />
                  )}
                  <ToolActivity entries={toolEntries} elapsedSeconds={elapsedSeconds} workDetails={workDetails} />
                </>
              )}
            </MessagesPane>
            )}
            {(() => {
              const current = workspaces.find((w) => w.id === currentWorkspaceId);
              return current?.executionWorldId && current.executionWorldId !== "local" ? (
                <WorldBanner worldId={current.executionWorldId} label={worlds.get(current.executionWorldId)?.label ?? current.executionWorldId} />
              ) : null;
            })()}
            {planState && planState.todos.length > 0 && <TodoWidget todos={planState.todos} />}
            {otherContinuation && (
              <p role="status" className="continuation-waiting">Waiting on {otherContinuation.type} ({otherContinuation.status.toLowerCase()})</p>
            )}
            {(pendingApproval || governanceApproval || ambiguousContinuation || planReviewContinuation) && contextBar && <div className="context-bar-standalone">{contextBar}</div>}
            {pendingApproval ? (
              <ApprovalBar key={`${activeRunId} ${pendingApproval.toolCallId}`} entry={pendingApproval} send={answerTo(openContinuations.find((c) => c.type === "tool-approval" && (c.payload as { toolCallId?: string }).toolCallId === pendingApproval.toolCallId))} />
            ) : governanceApproval ? (
              <GovernanceApprovalCard
                approvalId={governanceApproval.approvalId}
                capability={governanceApproval.capability}
                calls={heldCalls(toolEntries, governanceApproval.capability)}
                sessionId={activeSessionId}
                busy={governanceBusy}
                error={governanceError}
                onDecide={(resolution) => void decideGovernance(resolution)}
                onStop={() => void stop().catch((e: unknown) => setGovernanceError(`The turn was not stopped: ${capabilityErrorMessage(e)}`))}
              />
            ) : ambiguousContinuation ? (
              <AmbiguousStepCard
                capability={interruptedCapability(ambiguousContinuation) ?? "step"}
                modelCall={isModelGeneration(interruptedCapability(ambiguousContinuation))}
                busy={reconcileBusy}
                error={reconcileError}
                onReconcile={(outcome, reason) => void decideAmbiguous(outcome, reason)}
              />
            ) : planReviewContinuation ? (
              <PlanReviewCard
                key={planReviewContinuation.id}
                heading={String((planReviewContinuation.payload as { readonly heading?: string }).heading ?? "")}
                markdown={String((planReviewContinuation.payload as { readonly markdown?: string }).markdown ?? "")}
                send={answerTo(planReviewContinuation)}
              />
            ) : (
              conversationComposer
            )}
          </>
        )}
        {browserPanel && !beside && (
          <section
            className={`surface-dock${surfaceMaximized ? " maximized" : ""}`}
            style={surfaceMaximized ? undefined : { height: `${surfaceHeight}px` }}
            aria-label="Browser dock"
          >
            {!surfaceMaximized && (
              <div className="surface-dock-resize" role="separator" aria-orientation="horizontal" aria-label="Resize browser dock" onPointerDown={startSurfaceResize} />
            )}
            {browserPanel}
          </section>
        )}
        {surface === "terminal" && currentWorkspaceId && (
          <section
            className={`surface-dock${surfaceMaximized ? " maximized" : ""}`}
            style={surfaceMaximized ? undefined : { height: `${surfaceHeight}px` }}
            aria-label="Terminal dock"
          >
            {!surfaceMaximized && (
              <div className="surface-dock-resize" role="separator" aria-orientation="horizontal" aria-label="Resize terminal dock" onPointerDown={startSurfaceResize} />
            )}
            <Suspense
              fallback={<div className="term-empty" role="status"><p>Loading the terminal…</p></div>}
            >
              <TerminalPanel
                workspaceId={currentWorkspaceId}
                workspaceLabel={currentWorkspace?.title || currentWorkspaceId}
                worldId={currentWorkspace?.executionWorldId ?? "local"}
                worldLabel={currentWorkspace?.executionWorldId ? worlds.get(currentWorkspace.executionWorldId)?.label ?? currentWorkspace.executionWorldId : "Local"}
                maximized={surfaceMaximized}
                onToggleMaximize={() => setSurfaceMaximized((value) => !value)}
                onClose={() => setSurface("none")}
              />
            </Suspense>
          </section>
        )}
      </main>
      {beside ? (
        <aside id="browser-beside" className="inspector" aria-label="Browser" style={{ width: `min(${besideWidth}px, 100vw - ${collapsed ? 420 : sidebarWidth + 420}px)` }}>
          <ResizeHandle edge="left" label="Resize browser" controls="browser-beside" value={besideWidth} min={340} max={1400} defaultValue={560} onChange={setBesideWidth} />
          {browserPanel}
        </aside>
      ) : <Inspector sidebarWidth={isMobile || collapsed ? 0 : sidebarWidth} />}
      <InspectorTab id="context" label="Context" icon={<InfoIcon />} order={10}>
        {surfaces.side}
        <CognitiveFrame awaitingDecision={Boolean(pendingApproval)} />
        <InstructionsInUse sessionId={activeSessionId ?? undefined} />
        <CompactNow sessionId={activeSessionId ?? undefined} busy={streaming.status === "streaming"} />
      </InspectorTab>
      <ChangesTab
        invoke={invokeChanges}
        workspaceId={currentSession?.workspaceId ?? (currentWorkspace ? currentWorkspaceId : undefined)}
        taskId={activeTaskId}
        runSignal={activeRunId ?? ""}
        agentEdits={transcript.flatMap((message, index) =>
          (message.editSummaries ?? (message.editSummary ? [message.editSummary] : [])).map((summary) => ({ summary, turn: turnOrdinals.get(index) ?? 1 })))}
        openRequest={openReview}
        onCloseAgentEdit={closeReview}
        onSelectEdit={({ summary, turn }) => setOpenReview({ summary, turnNumber: turn })}
        onAsk={(text) => { setView("conversation"); discussSource(text); }}
        renderAgentEdit={() => openReview && (
          <ReviewPanel
            initialTab={reviewTabKey(openReview.summary, openReview.turnNumber)}
            availableTabs={availableReviewTabs}
            workspaceRoot={currentWorkspace?.root}
            onClose={closeReview}
          />
        )}
      />
      <InspectorTab id="details" label="Details" icon={<ListViewIcon />} order={30}>
        {scopedWhyDetail ? (
          <WhyDetailPanel detail={scopedWhyDetail} record={whyDetailRecord} fact={whyDetailFact} onClose={() => setWhyDetail(undefined)} />
        ) : traceDetail ? (
          <TraceDetailsPanel trace={trace} detail={traceDetail} onClose={() => setTraceDetail(undefined)} />
        ) : openChildRow ? (
          <RightPanel row={openChildRow} onClose={() => setOpenChildToolCallId(undefined)} />
        ) : (
          <InspectorEmpty title="Nothing selected" hint="Select a step in the Trajectory view or open a subagent to see its details here." />
        )}
      </InspectorTab>
      <InspectorExtraTabs
        surfaces={surfaces.manager}
        writable={(currentWorkspace?.executionWorldId??"local")==="local"||worlds.get(currentWorkspace?.executionWorldId??"")?.kind==="linux-bubblewrap"}
        executionWorldId={currentWorkspace?.executionWorldId}
        workspaceRoot={currentWorkspace?.root}
        discuss={compose && currentWorkspaceId ? discussSource:undefined}
        onHighlight={currentWorkspaceId ? input=>{ if (!compose) setView("compose"); showExcerpt({...input,workspaceId:currentWorkspaceId,consume:()=>showExcerpt(undefined)}); } : undefined}
        fileRequest={fileRequest}
        workspaceId={currentWorkspace ? currentWorkspaceId : undefined}
        workspaceName={currentWorkspace?.title}
      />
      {paletteOpen && <CommandPalette items={[...paletteItems, ...surfaces.commands.map((c, i) => ({ id: `surface-${i}`, group: "Surfaces" as const, label: c.label, detail: c.from, icon: <WorkbenchIcon />, ...(c.keys ? { chord: c.keys } : {}), run: () => { setPaletteOpen(false); c.run(); } }))]} onClose={() => setPaletteOpen(false)} />}
      {fileSearch && currentWorkspaceId && <FileSearch key={fileSearch} mode={fileSearch} invoke={assistInvoke} workspaceId={currentWorkspaceId} onOpen={openFoundFile} onClose={() => setFileSearch(undefined)} />}
      {addWorkspaceOpen && <AddWorkspaceDialog onClose={() => setAddWorkspaceOpen(false)} />}
      {deleteFor && <DeleteWorkspaceDialog workspace={deleteFor} onClose={() => setDeleteFor(undefined)} />}
      {renameFor && <RenameWorkspaceDialog workspace={renameFor} onClose={() => setRenameFor(undefined)} />}
      {renameSessionFor && <RenameSessionDialog session={renameSessionFor} onClose={() => setRenameSessionFor(undefined)} />}
    </div>
    </ComposerAssistContext.Provider>
    </AccessProvider>
  );
}

export function App() {
  return (
    <ToastProvider>
      <InspectorProvider>
        <AppShell />
      </InspectorProvider>
    </ToastProvider>
  );
}
