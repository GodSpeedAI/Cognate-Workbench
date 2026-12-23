// Governed chronology rendering for the chat (#219): classified records from the `conversation`
// projection in server position order, with criterion/operation surfaces in-stream at their
// deciding facts. Communication bubbles stay transcript-rendered by `App` (live streaming, edit
// summaries); this component renders the governed classes (operation groups, observations,
// verifications, decisions and surfaces). Routine operations fold reversibly — open state is
// ephemeral React state keyed by the stable group id (R3) — and a salient record (refused /
// failed / inconclusive / pending-approval / unsettled-required / override) forces its group
// open regardless of the stored collapsed choice.
import { useState } from "react";
import type { SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { TaskOutcomeRow } from "../workbench/outcomeProjection.ts";
import {
  conversationSurfaceItems,
  type ConversationItem,
  type ConversationRecord,
} from "../workbench/conversationProjection.ts";
import { SharedSurface } from "./SharedSurface.tsx";

/** A pending-approval request whose decision has been recorded (same run + tool call) is no
 *  longer pending: salience-until-resolved (R3) ends at the decision, while a denial keeps its
 *  own refused salience on the decided record. */
export function effectiveSalience(record: ConversationRecord, resolvedApprovals: ReadonlySet<string>): readonly string[] {
  if (record.salience.includes("pending-approval") && record.toolCallId && resolvedApprovals.has(`${record.runId ?? ""}::${record.toolCallId}`)) {
    return record.salience.filter((s) => s !== "pending-approval");
  }
  return record.salience;
}

export function resolvedApprovalKeys(records: readonly ConversationRecord[]): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const r of records) {
    if (r.eventType === "tool.approval.decided" && typeof r.approved === "boolean" && r.toolCallId) keys.add(`${r.runId ?? ""}::${r.toolCallId}`);
  }
  return keys;
}

/** The anchor position for one transcript message: its own preserved position first; the
 *  legacy fallback derives per-role positions from shared run-wide event ids (user message at
 *  the run's earliest position, assistant reply at its latest) — never one shared anchor. */
export function messageAnchorPosition(
  message: { readonly role: string; readonly position?: number; readonly eventIds?: readonly string[] },
  posByEvent: ReadonlyMap<string, number>,
): number | undefined {
  if (message.position !== undefined) return message.position;
  const positions = (message.eventIds ?? []).map((id) => posByEvent.get(id)).filter((v): v is number => v !== undefined);
  if (positions.length === 0) return undefined;
  return message.role === "assistant" ? Math.max(...positions) : Math.min(...positions);
}

/** Bucket governed items into per-message insertion segments by anchor position. An
 *  unanchored (live or retention-dropped) message drains nothing before it: its effective
 *  anchor is the previous message's anchor, so later items stay after it in order. */
export function segmentConversationItems(
  anchors: readonly (number | undefined)[],
  items: readonly ConversationItem[],
): { readonly before: readonly (readonly ConversationItem[])[]; readonly after: readonly ConversationItem[] } {
  const before: ConversationItem[][] = anchors.map(() => []);
  const after: ConversationItem[] = [];
  const posOf = (item: ConversationItem): number => item.position ?? item.record?.position ?? Number.POSITIVE_INFINITY;
  let cursor = 0;
  let lastAnchor = -Infinity;
  anchors.forEach((anchor, index) => {
    const effective = anchor ?? lastAnchor;
    if (anchor !== undefined) lastAnchor = anchor;
    while (cursor < items.length && posOf(items[cursor]!) < effective) { before[index]!.push(items[cursor]!); cursor += 1; }
  });
  while (cursor < items.length) { after.push(items[cursor]!); cursor += 1; }
  return { before, after };
}

export interface ConversationTimelineProps {
  readonly records?: readonly ConversationRecord[];
  /** Pre-built items (App interleaves governed segments between transcript bubbles). */
  readonly items?: readonly ConversationItem[];
  readonly taskRow?: TaskOutcomeRow;
  readonly boundTaskId?: string;
  /** On-demand evidence detail by surface ids (R5/R6); omit to render ids without a loader. */
  readonly loadDetail?: (ids: Readonly<Record<string, string>>) => Promise<string>;
  /** #220: ask "why?" about a criterion surface (ids from its keyValues + its pinned refs). */
  readonly onAskWhy?: (ids: Readonly<Record<string, string>>, refs: readonly SemanticRef[]) => void;
  /** #220: open the inspector detail for a recorded why lookup. */
  readonly onOpenWhyDetail?: (record: ConversationRecord) => void;
  /** Render communication-class records too (default false: App renders them as bubbles). */
  readonly includeCommunication?: boolean;
}

function OperationGroup({
  groupId,
  records,
  open,
  onToggle,
  resolvedApprovals,
  onOpenWhyDetail,
}: {
  readonly groupId: string;
  readonly records: readonly ConversationRecord[];
  readonly open: boolean;
  readonly onToggle: (groupId: string) => void;
  readonly resolvedApprovals: ReadonlySet<string>;
  readonly onOpenWhyDetail?: (record: ConversationRecord) => void;
}) {
  const salientOf = (r: ConversationRecord): readonly string[] => effectiveSalience(r, resolvedApprovals);
  const salient = records.some((r) => salientOf(r).length > 0);
  const effectiveOpen = salient || open;
  const summary = records.map((r) => r.summary).filter(Boolean);
  const label = summary[0] ?? "operations";
  const extra = summary.length > 1 ? ` (+${summary.length - 1} more)` : "";
  const failed = records.filter((r) => salientOf(r).includes("failed") || salientOf(r).includes("refused")).length;
  return (
    <div className={`conversation-group${salient ? " conversation-group-salient" : ""}`} data-conversation-group={groupId}>
      <button type="button" className="conversation-group-header" aria-expanded={effectiveOpen} onClick={() => onToggle(groupId)}>
        <span className="conversation-group-summary">{label}{extra}</span>
        {failed > 0 && <span className="conversation-group-failed-mark" aria-hidden="true">!</span>}
      </button>
      {effectiveOpen && (
        <ul className="conversation-group-steps" aria-label="Operation steps">
          {records.map((r) => (
            <li key={r.eventId} className={salientOf(r).length > 0 ? "conversation-step-salient" : undefined} data-cls={r.cls} data-salience={salientOf(r).join(" ")}>
              {r.summary || r.eventType}
              {salientOf(r).length > 0 && <strong> · {salientOf(r).join(", ")}</strong>}
              {onOpenWhyDetail && r.eventType === "workbench.evidence.lookup.recorded" ? (
                <button type="button" className="conversation-why-detail" onClick={() => onOpenWhyDetail(r)} aria-label={`Open why detail ${r.lookupId ?? r.eventId}`}>
                  Why detail
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RecordLine({ record, resolvedApprovals }: { readonly record: ConversationRecord; readonly resolvedApprovals: ReadonlySet<string> }) {
  const salience = effectiveSalience(record, resolvedApprovals);
  return (
    <div className="conversation-record" role="status" data-cls={record.cls} data-event-id={record.eventId} data-salience={salience.join(" ")}>
      <span className="conversation-record-summary">{record.summary || record.eventType}</span>
      {salience.length > 0 && <strong> · {salience.join(", ")}</strong>}
      {record.historical === true && <span className="conversation-record-historical"> · historical</span>}
    </div>
  );
}

/** Why nothing was measured for an action. Such records say the same thing once per action, so they share one line;
 *  whatever was measured, refused or failed, or may still be tried again, keeps its own panel. */
function uncheckedReason(item: ConversationItem): string | undefined {
  const record = item.kind === "operation-surface" ? item.record : undefined;
  return record?.status === "not-attempted" && record.final === true && record.exitCode === undefined ? record.reason || "no reason was recorded" : undefined;
}

export function ConversationTimeline({ records, items: presetItems, taskRow, boundTaskId, loadDetail, onAskWhy, onOpenWhyDetail, includeCommunication = false }: ConversationTimelineProps) {
  const [openByGroup, setOpenByGroup] = useState<Readonly<Record<string, boolean>>>({});
  const items = presetItems ?? conversationSurfaceItems(records ?? [], { ...(taskRow ? { taskRow } : {}), ...(boundTaskId ? { boundTaskId } : {}) });
  const visible = items.filter((item) => item.kind !== "record" || includeCommunication || item.record.cls !== "communication");
  const resolvedApprovals = resolvedApprovalKeys([
    ...(records ?? []),
    ...items.flatMap((item) => (item.record ? [item.record] : [])),
  ]);
  if (visible.length === 0) return null;
  const toggle = (groupId: string) => setOpenByGroup((prev) => ({ ...prev, [groupId]: !(prev[groupId] ?? false) }));

  const nodes: React.ReactNode[] = [];
  let i = 0;
  while (i < visible.length) {
    const item = visible[i]!;
    if (item.kind === "record" && item.record.cls === "operation") {
      const group: ConversationRecord[] = [item.record];
      const groupId = item.record.runId ?? item.record.eventId;
      let j = i + 1;
      while (j < visible.length) {
        const next = visible[j]!;
        if (next.kind !== "record" || next.record.cls !== "operation" || (next.record.runId ?? next.record.eventId) !== groupId) break;
        group.push(next.record);
        j += 1;
      }
      nodes.push(<OperationGroup key={`group:${groupId}:${item.record.eventId}`} groupId={groupId} records={group} open={openByGroup[groupId] ?? false} onToggle={toggle} resolvedApprovals={resolvedApprovals} {...(onOpenWhyDetail ? { onOpenWhyDetail } : {})} />);
      i = j;
    } else if (item.kind === "criterion-surface" || item.kind === "operation-surface") {
      const unchecked = uncheckedReason(item);
      let j = i + 1;
      while (unchecked !== undefined && j < visible.length && uncheckedReason(visible[j]!) === unchecked) j += 1;
      const group = visible.slice(i, j) as (typeof item)[];
      const surfaces = group.map((entry) => (
        <div key={`surface:${entry.envelope.surfaceId}:${entry.record?.eventId ?? "appended"}`} className="conversation-surface-entry">
          <SharedSurface surface={entry.envelope} projection={entry.projection} {...(loadDetail ? { loadDetail } : {})} {...(onAskWhy ? { onWhy: onAskWhy } : {})} />
        </div>
      ));
      nodes.push(...(unchecked === undefined ? surfaces : [
        <details key={`unchecked:${item.record!.eventId}`} className="conversation-unchecked">
          <summary>{group.length === 1 ? "1 action was" : `${group.length} actions were`} not checked against a proof: {unchecked}</summary>
          {surfaces}
        </details>,
      ]));
      i = j;
    } else if (item.kind === "record") {
      nodes.push(<RecordLine key={item.record.eventId} record={item.record} resolvedApprovals={resolvedApprovals} />);
      i += 1;
    } else {
      i += 1;
    }
  }
  return <div className="conversation-timeline">{nodes}</div>;
}

/** The governed items for one insertion segment (App interleaves these between bubbles). */
export function conversationGovernedItems(records: readonly ConversationRecord[], options: { readonly taskRow?: TaskOutcomeRow; readonly boundTaskId?: string } = {}): readonly ConversationItem[] {
  return conversationSurfaceItems(records ?? [], options).filter((item) => item.kind !== "record" || item.record.cls !== "communication");
}

/** What the chat shows of the governed record. Routine operations are already told by the turn
 *  itself (its steps, times and changed files), and Trajectory keeps every record, so a group
 *  appears only for what needs attention: something refused, failed or left open. A waiting
 *  approval is docked at the composer. */
export function conversationHighlights(items: readonly ConversationItem[], resolvedApprovals: ReadonlySet<string>): readonly ConversationItem[] {
  // A failed step shows inside its turn, and a failed turn has its own block.
  const told = (r: ConversationRecord, s: string): boolean => s === "pending-approval" || (s === "failed" && ["tool.call.failed", "turn.failed", "run.failed"].includes(r.eventType));
  const matters = (r: ConversationRecord): boolean => effectiveSalience(r, resolvedApprovals).some((s) => !told(r, s));
  return items.flatMap((item): readonly ConversationItem[] => {
    if (item.kind !== "record" || item.record.cls !== "operation") return [item];
    return matters(item.record) ? [item] : [];
  });
}
