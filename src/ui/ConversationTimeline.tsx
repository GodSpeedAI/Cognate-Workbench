// Governed chronology rendering for the chat (#219): classified records from the `conversation`
// projection in server position order, with criterion/operation surfaces in-stream at their
// deciding facts. Communication bubbles stay transcript-rendered by `App` (live streaming, edit
// summaries); this component renders the governed classes (operation groups, observations,
// verifications, decisions and surfaces). Routine operations fold reversibly — open state is
// ephemeral React state keyed by the stable group id (R3) — and a salient record (refused /
// failed / inconclusive / pending-approval / unsettled-required / override) forces its group
// open regardless of the stored collapsed choice.
import { useState } from "react";
import type { TaskOutcomeRow } from "../workbench/outcomeProjection.ts";
import {
  conversationSurfaceItems,
  type ConversationItem,
  type ConversationRecord,
} from "../workbench/conversationProjection.ts";
import { SharedSurface } from "./SharedSurface.tsx";

export interface ConversationTimelineProps {
  readonly records?: readonly ConversationRecord[];
  /** Pre-built items (App interleaves governed segments between transcript bubbles). */
  readonly items?: readonly ConversationItem[];
  readonly taskRow?: TaskOutcomeRow;
  readonly boundTaskId?: string;
  /** On-demand evidence detail by surface ids (R5/R6); omit to render ids without a loader. */
  readonly loadDetail?: (ids: Readonly<Record<string, string>>) => Promise<string>;
  /** Render communication-class records too (default false: App renders them as bubbles). */
  readonly includeCommunication?: boolean;
}

function OperationGroup({
  groupId,
  records,
  open,
  onToggle,
}: {
  readonly groupId: string;
  readonly records: readonly ConversationRecord[];
  readonly open: boolean;
  readonly onToggle: (groupId: string) => void;
}) {
  const salient = records.some((r) => r.salience.length > 0);
  const effectiveOpen = salient || open;
  const summary = records.map((r) => r.summary).filter(Boolean);
  const label = summary[0] ?? "operations";
  const extra = summary.length > 1 ? ` (+${summary.length - 1} more)` : "";
  const failed = records.filter((r) => r.salience.includes("failed") || r.salience.includes("refused")).length;
  return (
    <div className={`conversation-group${salient ? " conversation-group-salient" : ""}`} data-conversation-group={groupId}>
      <button type="button" className="conversation-group-header" aria-expanded={effectiveOpen} onClick={() => onToggle(groupId)}>
        <span className="conversation-group-summary">{label}{extra}</span>
        {failed > 0 && <span className="conversation-group-failed-mark" aria-hidden="true">!</span>}
      </button>
      {effectiveOpen && (
        <ul className="conversation-group-steps" aria-label="Operation steps">
          {records.map((r) => (
            <li key={r.eventId} className={r.salience.length > 0 ? "conversation-step-salient" : undefined} data-cls={r.cls} data-salience={r.salience.join(" ")}>
              {r.summary || r.eventType}
              {r.salience.length > 0 && <strong> · {r.salience.join(", ")}</strong>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RecordLine({ record }: { readonly record: ConversationRecord }) {
  return (
    <div className="conversation-record" role="status" data-cls={record.cls} data-event-id={record.eventId} data-salience={record.salience.join(" ")}>
      <span className="conversation-record-summary">{record.summary || record.eventType}</span>
      {record.salience.length > 0 && <strong> · {record.salience.join(", ")}</strong>}
      {record.historical === true && <span className="conversation-record-historical"> · historical</span>}
    </div>
  );
}

export function ConversationTimeline({ records, items: presetItems, taskRow, boundTaskId, loadDetail, includeCommunication = false }: ConversationTimelineProps) {
  const [openByGroup, setOpenByGroup] = useState<Readonly<Record<string, boolean>>>({});
  const items = presetItems ?? conversationSurfaceItems(records ?? [], { ...(taskRow ? { taskRow } : {}), ...(boundTaskId ? { boundTaskId } : {}) });
  const visible = items.filter((item) => item.kind !== "record" || includeCommunication || item.record.cls !== "communication");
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
      nodes.push(<OperationGroup key={`group:${groupId}:${item.record.eventId}`} groupId={groupId} records={group} open={openByGroup[groupId] ?? false} onToggle={toggle} />);
      i = j;
    } else if (item.kind === "criterion-surface" || item.kind === "operation-surface") {
      nodes.push(
        <div key={`surface:${item.envelope.surfaceId}:${item.record?.eventId ?? "appended"}`} className="conversation-surface-entry">
          <SharedSurface surface={item.envelope} projection={item.projection} {...(loadDetail ? { loadDetail } : {})} />
        </div>,
      );
      i += 1;
    } else if (item.kind === "record") {
      nodes.push(<RecordLine key={item.record.eventId} record={item.record} />);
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
