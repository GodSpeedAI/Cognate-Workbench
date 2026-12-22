// Keeping a long conversation inside the model's window. Pure functions over messages, so a replayed run
// takes the same decisions. An assistant message with tool calls and its results always stay together.
import type { ModelMessage } from "@godspeedai/cognate-capabilities";

/** `person` marks what the person typed, which is kept in full as long as it fits. */
/** `subagentRun` names the child whose result a message reports. */
export type ContextMessage = ModelMessage & { readonly person?: boolean; readonly subagentRun?: string };
export type CountTokens = (text: string) => number;

export const COMPACT_AT = 0.8;
export const DEFAULT_CONTEXT_WINDOW = 32_000;
const LARGE_RESULT_CHARS = 2_000;
const KEEP_RECENT_UNITS = 3;
export const SUMMARY_MARKER = "[workbench:context-summary]";
export const SUMMARY_PREFIX = "Summary of the earlier part of this conversation (the full transcript is kept, but you no longer see it):";

const SUMMARY_SYSTEM = `${SUMMARY_MARKER} You summarise a coding session so that work can continue without its transcript. Write plain text with these headings: Goal; Decisions; Files changed; State of tests; Open points; Next step. Keep exact file paths, commands, error messages and anything the person asked for or ruled out. Do not invent: if something was not verified, say so. Do not answer the person and do not call tools.`;

export const stripMarks = (messages: readonly ContextMessage[]): ModelMessage[] => messages.map(({ person: _person, subagentRun: _run, ...m }) => m);

const counted = new WeakMap<object, number>();
export function messageTokens(count: CountTokens, message: ContextMessage): number {
  let n = counted.get(message);
  if (n === undefined) {
    n = 4 + count(message.content) + (message.toolCalls?.length ? count(JSON.stringify(message.toolCalls)) : 0);
    counted.set(message, n);
  }
  return n;
}
export const tokens = (count: CountTokens, messages: readonly ContextMessage[]) => messages.reduce((sum, m) => sum + messageTokens(count, m), 0);

/** An assistant message with calls plus the results that answer it, or one other message. */
export function units(messages: readonly ContextMessage[]): ContextMessage[][] {
  const out: ContextMessage[][] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (m.role === "tool" && last?.[0]?.toolCalls?.length) last.push(m);
    else out.push([m]);
  }
  return out;
}

function describeCall(messages: readonly ContextMessage[], id: string | undefined): string {
  const call = messages.flatMap((m) => m.toolCalls ?? []).find((c) => c.id === id);
  if (!call) return "a tool call";
  const args = (call.arguments ?? {}) as Record<string, unknown>;
  const what = args.file_path ?? args.command ?? args.pattern ?? args.path ?? "";
  return `${call.name} ${String(what).slice(0, 120)}`.trim();
}

/** Replaces large results outside the most recent exchanges with one line saying what they were. */
export function trimToolResults(messages: readonly ContextMessage[], keepRecent = KEEP_RECENT_UNITS): { readonly messages: ContextMessage[]; readonly trimmed: number } {
  const groups = units(messages);
  let trimmed = 0;
  const out = groups.flatMap((group, i) =>
    i >= groups.length - keepRecent
      ? group
      : group.map((m) => {
          if (m.role !== "tool" || m.content.length <= LARGE_RESULT_CHARS) return m;
          trimmed++;
          return { ...m, content: `[Earlier result of ${describeCall(group, m.toolCallId)} (${m.content.length} characters) removed to save context. Run it again if you need it.]` };
        }),
  );
  return { messages: out, trimmed };
}

function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.floor(max / 2))}\n[…${text.length - max} characters left out…]\n${text.slice(-Math.floor(max / 2))}`;
}

/** The most recent whole units that fit in `budget`, at least the last one (shortened if it alone does not fit). */
export function recentTail(count: CountTokens, messages: readonly ContextMessage[], budget: number): ContextMessage[] {
  const groups = units(messages);
  const tail: ContextMessage[][] = [];
  let used = 0;
  for (let i = groups.length - 1; i >= 0; i--) {
    const size = tokens(count, groups[i]!);
    if (tail.length > 0 && used + size > budget) break;
    used += size;
    tail.unshift(groups[i]!);
  }
  if (used > budget && tail.length === 1) {
    const perResult = Math.max(400, Math.floor((budget * 3) / tail[0]!.length));
    return tail[0]!.map((m) => (m.role === "tool" ? { ...m, content: shorten(m.content, perResult) } : m));
  }
  return tail.flat();
}

/** The person's messages from the older part, the first request first in line, then the newest. */
function personMessages(count: CountTokens, older: readonly ContextMessage[], budget: number): ContextMessage[] {
  const mine = older.filter((m) => m.person);
  const kept = new Set<ContextMessage>();
  let used = 0;
  for (const m of [...mine.slice(0, 1), ...mine.slice(1).reverse()]) {
    const size = messageTokens(count, m);
    if (kept.size > 0 && used + size > budget) continue;
    used += size;
    kept.add(m);
  }
  return mine.filter((m) => kept.has(m));
}

export interface Split {
  readonly older: ContextMessage[];
  readonly tail: ContextMessage[];
}

export function split(count: CountTokens, messages: readonly ContextMessage[], tailBudget: number): Split {
  const tail = recentTail(count, messages, tailBudget);
  return { older: messages.slice(0, messages.length - tail.length), tail };
}

export function summaryRequest(older: readonly ContextMessage[], focus: string | undefined, maxChars: number): ModelMessage[] {
  const transcript = older
    .map((m) => {
      if (m.role === "tool") return `RESULT of ${describeCall(older, m.toolCallId)}:\n${shorten(m.content, 1_500)}`;
      const calls = (m.toolCalls ?? []).map((c) => `CALLED ${c.name} ${shorten(JSON.stringify(c.arguments ?? {}), 600)}`);
      return [`${m.person ? "PERSON" : m.role.toUpperCase()}: ${shorten(m.content, 4_000)}`, ...calls].join("\n");
    })
    .join("\n\n");
  return [
    { role: "system", content: SUMMARY_SYSTEM },
    { role: "user", content: `${focus ? `Pay particular attention to: ${focus}\n\n` : ""}Transcript:\n\n${shorten(transcript, maxChars)}` },
  ];
}

export function withSummary(count: CountTokens, parts: Split, summary: string, window: number): ContextMessage[] {
  return [...personMessages(count, parts.older, window * 0.25), { role: "user", content: `${SUMMARY_PREFIX}\n${summary}` }, ...parts.tail];
}

/** Without a summary: drop the oldest exchanges, keeping the person's messages. */
export function dropOldest(count: CountTokens, messages: readonly ContextMessage[], budget: number): ContextMessage[] {
  if (tokens(count, messages) <= budget) return [...messages];
  const { older, tail } = split(count, messages, budget * 0.6);
  if (older.length === 0) return tail;
  return [
    ...personMessages(count, older, budget * 0.3),
    { role: "user", content: `[Earlier steps were removed to save context (${older.filter((m) => m.role === "tool").length} tool results). Read files or run commands again if you need what they showed.]` },
    ...tail,
  ];
}

const OVERFLOW = /context[ _-]?(length|window|size)|maximum context|context_length_exceeded|prompt is too long|input is too long|too many (input )?tokens|request (entity )?too large|reduce the length/i;

/** A provider refusing a request because the conversation does not fit. */
export function isContextOverflow(failure: unknown): boolean {
  const f = failure as { readonly message?: unknown; readonly details?: { readonly status?: unknown; readonly kind?: unknown } } | null | undefined;
  const status = f?.details?.status;
  if (status === 413) return true;
  if (typeof status === "number" && status !== 400 && status !== 422) return false;
  return typeof f?.message === "string" && OVERFLOW.test(f.message);
}
