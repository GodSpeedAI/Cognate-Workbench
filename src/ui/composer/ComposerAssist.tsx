// `@` mentions and `/` commands for the composer: the suggestion list, its keyboard model, and what
// a message becomes when it is sent.
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { CloseButton } from "../shell/DialogHeader.tsx";
import { Kbd } from "../shell/Kbd.tsx";
import { useModalFocus } from "../shell/useModalFocus.ts";
import { SLASH_COMMANDS, type AppActions, type SlashCommand } from "./commands.ts";
import {
  PROJECT_COMMAND_DIRS,
  applyChoice,
  expandProjectCommand,
  fileMention,
  mentionedSessions,
  parseProjectCommand,
  quoteSession,
  sessionMention,
  triggerAt,
  type ProjectCommand,
  type SessionRef,
  type Trigger,
} from "./text.ts";

export interface ComposerAssistValue {
  readonly invoke: (capability: string, input: unknown) => Promise<unknown>;
  readonly workspaceId: string | undefined;
  /** Other sessions of this workspace. */
  readonly sessions: readonly SessionRef[];
  readonly actions: AppActions;
  readonly shortcuts: readonly { readonly label: string; readonly chord: string | undefined }[];
}

export const ComposerAssistContext = createContext<ComposerAssistValue | undefined>(undefined);

export type Prepared =
  | { readonly type: "send"; readonly text: string }
  | { readonly type: "steer"; readonly text: string }
  /** The composer handled it: a command ran, or an expansion is waiting to be read. */
  | { readonly type: "handled" };

interface Suggestion {
  readonly key: string;
  readonly group: string;
  readonly label: string;
  readonly detail?: string;
  readonly choose: () => void;
}

const LIST_ID = "composer-suggestions";

async function loadProjectCommands(assist: ComposerAssistValue): Promise<readonly ProjectCommand[]> {
  const workspaceId = assist.workspaceId;
  if (!workspaceId) return [];
  const found = new Map<string, ProjectCommand>();
  for (const dir of PROJECT_COMMAND_DIRS) {
    let entries: { name: string; path: string; kind: string }[];
    try {
      entries = ((await assist.invoke("workspace.files.list", { workspaceId, path: dir })) as { entries: typeof entries }).entries;
    } catch {
      continue; // The folder is not there.
    }
    for (const entry of entries.slice(0, 100)) {
      if (entry.kind !== "file" || !entry.name.endsWith(".md")) continue;
      const name = entry.name.slice(0, -3);
      if (found.has(name) || SLASH_COMMANDS.some((c) => c.name === name)) continue;
      try {
        const file = (await assist.invoke("workspace.file.read", { workspaceId, path: entry.path })) as { text?: string };
        if (file.text !== undefined) found.set(name, parseProjectCommand(name, file.text));
      } catch {
        // An unreadable command file is left out.
      }
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function useComposerAssist({
  draft,
  value,
  setValue,
  textarea,
  notify,
}: {
  /** The store behind `value`: what a result that arrives late is written to. */
  readonly draft: { readonly get: () => string; readonly set: (next: string) => void };
  readonly value: string;
  readonly setValue: (next: string) => void;
  readonly textarea: RefObject<HTMLTextAreaElement | null>;
  readonly notify: (message: string | undefined) => void;
}) {
  const assist = useContext(ComposerAssistContext);
  // The caret belongs to the draft it was read from; in one just shown it is at the end.
  const [caretAt, setCaretAt] = useState<{ readonly draft: typeof draft; readonly at: number }>();
  const caret = caretAt?.draft === draft ? caretAt.at : value.length;
  const setCaret = useCallback((at: number) => setCaretAt({ draft, at }), [draft]);
  const [dismissed, setDismissed] = useState<number | undefined>(undefined);
  const [help, setHelp] = useState(false);
  // Results carry what they were asked for, and are offered only while that is still what is being asked.
  const [fileHits, setFiles] = useState<{ readonly workspaceId: string; readonly query: string; readonly paths: readonly string[] }>();
  const [loaded, setCommands] = useState<{ readonly workspaceId: string; readonly list: readonly ProjectCommand[] }>();
  const [active, setActive] = useState(0);
  const expanded = useRef<string | undefined>(undefined);

  const found = assist ? triggerAt(value, Math.min(caret, value.length)) : undefined;
  const [away, setAway] = useState(false);
  const trigger = found && found.start !== dismissed && !away ? found : undefined;
  const kind = trigger?.kind;
  const query = trigger?.query ?? "";
  const workspaceId = assist?.workspaceId;
  const files = fileHits && fileHits.workspaceId === workspaceId && fileHits.query === query ? fileHits : undefined;
  const commands = loaded && loaded.workspaceId === workspaceId ? loaded.list : [];

  useEffect(() => {
    if (!found && dismissed !== undefined) setDismissed(undefined);
  }, [found, dismissed]);
  useEffect(() => setActive(0), [kind, query]);

  // The first search of a mention rebuilds the file list, so files an agent just wrote are offered.
  const fresh = useRef(true);
  const latest = useRef(assist);
  latest.current = assist;
  useEffect(() => {
    if (kind !== "@" || !workspaceId) {
      fresh.current = true;
      setFiles(undefined);
      return;
    }
    let stale = false;
    const refresh = fresh.current;
    fresh.current = false;
    void latest.current!.invoke("workspace.files.search", { workspaceId, mode: "name", query, limit: 8, refresh }).then(
      (result) => { if (!stale) setFiles({ workspaceId, query, paths: (result as { files: { path: string }[] }).files.map((f) => f.path) }); },
      () => { if (!stale) setFiles({ workspaceId, query, paths: [] }); },
    );
    return () => { stale = true; };
  }, [kind, query, workspaceId]);

  useEffect(() => {
    if (kind !== "/" || !workspaceId) return;
    let stale = false;
    void loadProjectCommands(latest.current!).then((list) => { if (!stale) setCommands({ workspaceId, list }); });
    return () => { stale = true; };
  }, [kind, workspaceId]);

  // Put the caret back before the next keystroke can arrive.
  const wantedCaret = useRef<number>(undefined);
  useLayoutEffect(() => {
    const at = wantedCaret.current;
    if (at === undefined) return;
    wantedCaret.current = undefined;
    textarea.current?.focus();
    textarea.current?.setSelectionRange(at, at);
  });
  const place = useCallback((next: string, at: number) => {
    wantedCaret.current = at;
    setValue(next);
    setCaret(at);
  }, [setValue, setCaret]);

  const insert = (current: Trigger, text: string) => {
    const next = applyChoice(value, current, Math.min(caret, value.length), text);
    place(next.value, next.caret);
  };

  const runCommand = (command: SlashCommand) => command.run?.(assist!.actions, () => setHelp(true));

  const shown = useRef(draft);
  shown.current = draft;
  const fill = (command: ProjectCommand, text: string) => {
    expanded.current = text.trim();
    place(text, text.length);
    notify(`/${command.name} was filled in. Read it, then press Enter to send.`);
  };
  /** Fill `draft` with a command's text, above anything typed into it since the command was given. */
  const expandInto = (command: ProjectCommand, args: string) => {
    const text = [expandProjectCommand(command, args), draft.get()].filter(Boolean).join("\n");
    if (shown.current === draft) return fill(command, text);
    expanded.current = text.trim();
    draft.set(text);
  };

  const suggestions: Suggestion[] = [];
  if (trigger?.kind === "/") {
    const q = trigger.query.toLowerCase();
    const matching = <T extends { name: string }>(list: readonly T[]) => [
      ...list.filter((c) => c.name.toLowerCase().startsWith(q)),
      ...list.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q)),
    ];
    for (const command of matching(SLASH_COMMANDS)) {
      suggestions.push({
        key: `app:${command.name}`, group: "Commands", label: `/${command.name}`, detail: command.description,
        choose: () => {
          if (command.insert) insert(trigger, command.insert);
          else {
            const rest = value.slice(Math.min(caret, value.length)).trimStart();
            place(rest, rest.length);
            runCommand(command);
          }
        },
      });
    }
    for (const command of matching(commands)) {
      suggestions.push({
        key: `project:${command.name}`, group: "Project commands", label: `/${command.name}`, detail: command.description,
        choose: () => {
          if (command.body.includes("$ARGUMENTS")) return insert(trigger, `/${command.name} `);
          // Words already after the command stay, as its arguments.
          fill(command, expandProjectCommand(command, value.slice(Math.min(caret, value.length))));
        },
      });
    }
  } else if (trigger?.kind === "@") {
    for (const path of files?.paths ?? []) {
      suggestions.push({ key: `file:${path}`, group: "Files", label: path, choose: () => insert(trigger, fileMention(path)) });
    }
    const q = trigger.query.toLowerCase();
    for (const session of assist!.sessions.filter((s) => s.title.toLowerCase().includes(q)).slice(0, 5)) {
      suggestions.push({ key: `session:${session.id}`, group: "Sessions", label: session.title, detail: "Quote its last answer", choose: () => insert(trigger, sessionMention(session)) });
    }
  }
  const open = trigger !== undefined;
  // Still looking: Enter must not send a half-typed mention.
  const pending = trigger?.kind === "@" && files === undefined;
  const index = Math.min(active, Math.max(suggestions.length - 1, 0));

  /** True when the key belonged to the list. */
  const onKeyDown = (e: KeyboardEvent): boolean => {
    if (!open) return false;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setDismissed(trigger.start);
      return true;
    }
    if (suggestions.length === 0) {
      if (e.key === "Enter" && pending) {
        e.preventDefault();
        return true;
      }
      return false;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((index + (e.key === "ArrowDown" ? 1 : suggestions.length - 1)) % suggestions.length);
      return true;
    }
    if ((e.key === "Enter" && !e.shiftKey) || (e.key === "Tab" && !e.shiftKey)) {
      e.preventDefault();
      suggestions[index]!.choose();
      return true;
    }
    return false;
  };

  /** What sending `text` means. Synchronous unless something has to be fetched first. */
  const prepare = (text: string): Prepared | Promise<Prepared> => {
    if (!assist) return { type: "send", text };
    if (text === expanded.current) {
      expanded.current = undefined;
      return quoted(text, "send");
    }
    const slash = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
    if (!slash) return quoted(text, "send");
    const [, name, args = ""] = slash;
    if (name === "steer" && args.trim()) return quoted(args.trim(), "steer");
    const builtin = SLASH_COMMANDS.find((c) => c.name === name);
    if (builtin?.run && !args.trim()) {
      runCommand(builtin);
      return { type: "handled" };
    }
    if (builtin) return quoted(text, "send");
    return loadProjectCommands(assist).then((list) => {
      const command = list.find((c) => c.name === name);
      if (!command) return quoted(text, "send");
      expandInto(command, args);
      return { type: "handled" } as const;
    });
  };

  const quoted = (text: string, type: "send" | "steer"): Prepared | Promise<Prepared> => {
    const referenced = mentionedSessions(text, assist!.sessions);
    if (referenced.length === 0) return { type, text };
    return Promise.all(referenced.map(async (session) => {
      const history = (await assist!.invoke("session.history", { sessionId: session.id })) as { role: string; content: unknown }[];
      const last = history.findLast((m) => m.role === "assistant" && typeof m.content === "string");
      return quoteSession(session.title, last?.content as string | undefined);
    })).then((quotes) => ({ type, text: [text, ...quotes].join("\n\n") }));
  };

  return {
    onKeyDown,
    prepare,
    onCaret: (at: number) => setCaret(at),
    inputProps: assist
      ? {
          onFocus: () => setAway(false),
          // Choosing with the pointer keeps focus, so losing it means the person moved on.
          onBlur: () => setAway(true),
          "aria-haspopup": "listbox" as const,
          "aria-autocomplete": "list" as const,
          ...(open ? { "aria-controls": LIST_ID } : {}),
          ...(open && suggestions.length > 0 ? { "aria-activedescendant": `${LIST_ID}-${index}` } : {}),
        }
      : {},
    popup: (
      <>
        {open && (
          <div className="composer-suggest">
            <div role="listbox" id={LIST_ID} aria-label={trigger.kind === "/" ? "Commands" : "Files and sessions"}>
              {suggestions.map((item, i) => (
                <div key={item.key}>
                  {suggestions[i - 1]?.group !== item.group && <div className="composer-suggest-group" role="presentation">{item.group}</div>}
                  <div
                    id={`${LIST_ID}-${i}`}
                    role="option"
                    aria-selected={i === index}
                    className="composer-suggest-item"
                    ref={i === index ? (node) => node?.scrollIntoView({ block: "nearest" }) : undefined}
                    onMouseMove={() => i !== index && setActive(i)}
                    // Keep the caret where it is.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={item.choose}
                  >
                    <span className="composer-suggest-label">{item.label}</span>
                    {item.detail && <span className="composer-suggest-detail">{item.detail}</span>}
                  </div>
                </div>
              ))}
            </div>
            {suggestions.length === 0 && <p className="composer-suggest-empty" role="status">{pending ? "Searching…" : "No matches. Enter sends your text as it is."}</p>}
          </div>
        )}
        {help && assist && <HelpDialog assist={assist} commands={commands} onClose={() => setHelp(false)} />}
      </>
    ),
  };
}

function HelpDialog({ assist, commands, onClose }: { readonly assist: ComposerAssistValue; readonly commands: readonly ProjectCommand[]; readonly onClose: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useModalFocus(dialog, onClose);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal composer-help" role="dialog" aria-modal="true" aria-label="Commands and shortcuts" tabIndex={-1} ref={dialog}>
        <div className="dialog-banner modal-header">
          <div className="modal-header-text">
            <h2>Commands and shortcuts</h2>
          </div>
          <CloseButton label="help" onClick={onClose} />
        </div>
        <div className="composer-help-body">
          <h3>Commands</h3>
          <dl>
            {[...SLASH_COMMANDS, ...commands].map((c) => (
              <div key={c.name}>
                <dt>/{c.name}</dt>
                <dd>{c.description}</dd>
              </div>
            ))}
          </dl>
          <p>Type @ to mention a file or another session.</p>
          <h3>Shortcuts</h3>
          <dl>
            {assist.shortcuts.map((s) => (
              <div key={s.label}>
                <dt>{s.label}</dt>
                <dd><Kbd chord={s.chord} /></dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    </div>
  );
}
