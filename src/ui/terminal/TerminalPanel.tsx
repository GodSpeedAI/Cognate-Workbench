// J-TERMINAL-session, surface half: the docked terminal. One panel, many sessions — each tab is
// one PTY-backed session of the current workspace's execution world, attached over the
// authenticated websocket (`/terminal/stream`). The xterm.js renderer owns presentation only:
// all state lives server-side, so switching tabs or closing the dock detaches the view without
// touching the process, and reattaching replays the server's bounded scrollback. Sessions that
// ended — here or before this server run — render as what they are.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { useCognate, useProjection } from "@godspeedai/cognate-react";
import { bootToken } from "../bootToken.ts";
import { wsStreamUrl } from "../publicBasePath.ts";
import { PlusIcon, XIcon } from "../icons.tsx";
import type { TerminalRow } from "../../workbench/state.ts";
import type { TerminalSessionView } from "../../terminal/service.ts";
import type { TerminalCommand } from "../../capabilities/terminal.ts";
import type { ExpertState } from "../../experts/types.ts";
import { MenuSelect } from "../shell/MenuSelect.tsx";
import { capabilityErrorMessage } from "../models/providerCatalog.ts";

interface TerminalTabProps {
  readonly workspaceId: string;
  readonly workspaceLabel: string;
  readonly worldId: string;
  readonly worldLabel: string;
  readonly onClose?: () => void;
  readonly maximized?: boolean;
  readonly onToggleMaximize?: () => void;
}

interface AttachedSession {
  term: Terminal;
  fit: FitAddon;
  ws: WebSocket;
}

/** Colors read from the app's own tokens so the terminal follows the theme. */
function themeFromTokens(): { background: string; foreground: string; cursor: string; selectionBackground: string } {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string): string => styles.getPropertyValue(name).trim() || fallback;
  return {
    background: token("--cg-surface", "#101418"),
    foreground: token("--cg-text", "#e8eaed"),
    cursor: token("--cg-accent", "#4d9fff"),
    selectionBackground: token("--cg-accent", "#4d9fff") + "55",
  };
}

export function TerminalPanel({ workspaceId, workspaceLabel, worldId, worldLabel, onClose, maximized, onToggleMaximize }: TerminalTabProps) {
  const client = useCognate();
  const workbench = useProjection("workbench");
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [live, setLive] = useState<TerminalSessionView>(), [seen, setSeen] = useState("");
  const experts = useProjection("experts"), sessions = useProjection("sessions");
  const hostRef = useRef<HTMLDivElement>(null);
  const attachedRef = useRef<AttachedSession | null>(null);
  const [themeEpoch, setThemeEpoch] = useState(0);

  const rows = (workbench ?? [])
    .filter((row) => row.key.startsWith("terminal/"))
    .map((row) => row.value as unknown as TerminalRow)
    .filter((row) => row.workspaceId === workspaceId);
  const running = rows.filter((row) => row.status === "running");

  // A shell needs a moment before it says that it reports, and a slow one longer. So it is asked again, less and less often.
  useEffect(() => {
    if (!activeId) { setLive(undefined); return; }
    let on = true, wait = 700, asked = 0, timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (): void => void client.invoke("terminal.state", {} as never).then((r) => {
      const view = (r as unknown as { terminals: readonly TerminalSessionView[] }).terminals.find((x) => x.sessionId === activeId);
      if (!on) return;
      setLive(view);
      if (view && !view.reports) { if (++asked > 12) wait = Math.min(wait * 2, 30_000); timer = setTimeout(ask, wait); }
    }, () => undefined);
    ask();
    return () => { on = false; clearTimeout(timer); };
  }, [client, activeId]);
  // An answer about a terminal that is no longer in front is not shown for the one that is.
  const front = useRef(activeId); front.current = activeId;
  const note = useCallback((change: object) => { client.invoke("terminal.note", { sessionId: activeId, ...change } as never).then((v) => { if (front.current === activeId) setLive(v as unknown as TerminalSessionView); }, (e: unknown) => setNotice(capabilityErrorMessage(e))); }, [client, activeId]);
  const uses = useMemo((): readonly { readonly value: string; readonly label: string; readonly group?: string }[] => {
    const state = experts?.find((r) => r.key === "current" || r.key.endsWith("/current"))?.value as unknown as ExpertState | undefined, short = (v: string) => (v.length > 60 ? `${v.slice(0, 59)}…` : v);
    const objectives = Object.values(state?.assignments ?? {}).filter((a) => !a.parentId && a.workspaceId === workspaceId && a.humanDecision?.decision !== "accepted").slice(-8).reverse().map((a) => ({ value: `assignment:${a.id}`, label: short(a.purpose), group: "Objectives" }));
    const tasks = (workbench ?? []).filter((r) => r.key.startsWith("task/")).map((r) => r.value as unknown as { id: string; title: string; status: string; workspaceId?: string }).filter((t) => t.workspaceId === workspaceId && !["ACCEPTED", "OPERATIONALIZED"].includes(t.status)).slice(-8).reverse().map((t) => ({ value: `task:${t.id}`, label: short(t.title), group: "Tasks" }));
    const talks = (sessions ?? []).map((r) => r.value as unknown as { id: string; title: string; workspaceId: string; updatedAt?: string; archived?: boolean }).filter((s) => s?.workspaceId === workspaceId && !s.archived && s.id).sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")).slice(0, 8).map((s) => ({ value: `session:${s.id}`, label: short(s.title || "Untitled conversation"), group: "Conversations" }));
    return [{ value: "", label: "Nothing in particular" }, ...objectives, ...tasks, ...talks];
  }, [experts, sessions, workbench, workspaceId]);
  // The person hears at once when a rule had something to say about what they typed. Nothing is held up.
  const noted = (workbench ?? []).filter((r) => activeId && r.key.startsWith(`terminal-command/${activeId}/`)).map((r) => r.value as unknown as TerminalCommand).filter((c) => c.rules?.noted).sort((a, b) => b.seq - a.seq)[0];

  // The dock opening is an explicit act: reattach to the session this workspace already has,
  // or open one without a click when there is none.
  useEffect(() => {
    if (opening || activeId) return;
    const firstRunning = running.find((row) => row.status === "running");
    if (firstRunning) {
      setActiveId(firstRunning.sessionId);
      return;
    }
    setOpening(true);
    client.invoke("terminal.open", { workspaceId } as never)
      .then((view) => setActiveId((view as unknown as { sessionId: string }).sessionId))
      .catch((error: unknown) => setNotice(capabilityErrorMessage(error)))
      .finally(() => setOpening(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, running.length, opening, activeId]);

  // Follow the theme: rebuild the renderer when the token epoch changes.
  useEffect(() => {
    const observer = new MutationObserver(() => setThemeEpoch((epoch) => epoch + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    observer.observe(document.querySelector(".app-shell") ?? document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  const openAnother = useCallback(() => {
    if (opening) return;
    setOpening(true);
    client.invoke("terminal.open", { workspaceId } as never)
      .then((view) => setActiveId((view as unknown as { sessionId: string }).sessionId))
      .catch((error: unknown) => setNotice(capabilityErrorMessage(error)))
      .finally(() => setOpening(false));
  }, [client, workspaceId, opening]);

  // Attach/detach: exactly one session renders at a time; teardown only closes the view
  // (server-side sessions keep running — reattach replays their scrollback).
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !activeId) return;
    const term = new Terminal({
      theme: themeFromTokens(),
      // The terminal measures its letters on a canvas, which does not know CSS variables.
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--cg-font-mono").trim() || "monospace",
      fontSize: 13,
      cursorBlink: true,
      scrollback: 2000,
      allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    try {
      fit.fit();
    } catch {
      /* the host may be measured only after the next layout pass */
    }
    const token = bootToken();
    const ws = new WebSocket(wsStreamUrl(`/terminal/stream?session=${activeId}`));
    ws.binaryType = "arraybuffer";
    ws.addEventListener("open", () => {
      if (token) ws.send(JSON.stringify({ type: "auth", token }));
    });
    let over = false;
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        const message = JSON.parse(event.data) as { type: string; reason?: string; message?: string };
        if (message.type === "closed") {
          over = true;
          term.write(`\r\n[session ended${message.reason ? ` (${message.reason})` : ""}]\x1b[0m\r\n`);
        } else if (message.type === "error") {
          term.write(`\r\n\x1b[31m${message.message ?? "error"}\x1b[0m\r\n`);
        } else if (message.type === "dead") {
          over = true;
          term.write("\r\nThis terminal ended when Workbench last stopped. Open another with +.\x1b[0m\r\n");
        }
        return;
      }
      term.write(new Uint8Array(event.data));
    });
    ws.addEventListener("close", () => {
      if (!over) term.write("\r\nThe connection was lost. The terminal keeps running.\x1b[0m\r\n");
    });
    const dataListener = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "input", data }));
    });
    const resizeListener = term.onResize(({ cols, rows }) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "resize", cols, rows }));
    });
    const resizeObserver = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        /* transient zero-size layouts */
      }
    });
    resizeObserver.observe(host);
    attachedRef.current = { term, fit, ws };
    return () => {
      resizeObserver.disconnect();
      dataListener.dispose();
      resizeListener.dispose();
      ws.close();
      term.dispose();
      attachedRef.current = null;
    };
    // `running` is read only to decide attachability; the session identity drives the lifecycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, themeEpoch, workspaceId]);

  const activeRow = rows.find((row) => row.sessionId === activeId);
  const closeSession = useCallback(async (sessionId: string) => {
    try {
      await client.invoke("terminal.close", { sessionId } as never);
      setActiveId((current) => (current === sessionId ? running.find((row) => row.sessionId !== sessionId && row.status === "running")?.sessionId : current));
    } catch (error) {
      setNotice(capabilityErrorMessage(error));
    }
  }, [client, running]);

  return (
    <div className="term-panel">
      <div className="term-panel-header">
        <span className="term-panel-title">Terminal</span>
        <span className="term-panel-context" title={`${workspaceLabel} — ${worldLabel}`}>
          {workspaceLabel} · {live?.worldKind === "local" && worldLabel.startsWith("Contained") ? "Your own shell, outside the sandbox. Agents can change this folder." : worldLabel}
        </span>
        <span className="term-panel-spring" />
        {live && live.sessionId === activeId && (live.reports ? <>
          <MenuSelect ariaLabel="What these commands are for" placement="up" value={live.serves ? `${live.serves.kind}:${live.serves.id}` : ""} options={live.serves && !uses.some((u) => u.value === `${live.serves!.kind}:${live.serves!.id}`) ? [...uses, { value: `${live.serves.kind}:${live.serves.id}`, label: "Earlier work" }] : uses} onPick={(v) => note({ serves: v ? { kind: v.slice(0, v.indexOf(":")), id: v.slice(v.indexOf(":") + 1) } : null })} />
          <button type="button" className="term-tab-btn term-record" aria-pressed={live.recording} title="Which commands you type is kept, with how they ended. What they print is not, and what looks like a secret is hidden. Start a command with a space to leave it out." onClick={() => note({ recording: !live.recording })}><i aria-hidden="true" />{live.recording ? "Commands are recorded" : "Recording is paused"}</button>
        </> : <span className="term-panel-context">Commands are not recorded in this shell</span>)}
        <button type="button" className="term-tab-add" aria-label="Open another terminal" onClick={openAnother} disabled={opening}>
          <PlusIcon />
        </button>
        {onToggleMaximize && (
          <button type="button" className="term-tab-btn" aria-pressed={maximized === true} onClick={onToggleMaximize}>
            {maximized ? "Restore" : "Maximize"}
          </button>
        )}
        {onClose && (
          <button type="button" className="term-tab-btn" aria-label="Close terminal panel" onClick={onClose}>
            <XIcon />
          </button>
        )}
      </div>
      <div className="term-tabs" role="tablist" aria-label="Terminal sessions">
        {rows.map((row) => (
          <button
            key={row.sessionId}
            type="button"
            role="tab"
            aria-selected={row.sessionId === activeId}
            className={`term-tab${row.sessionId === activeId ? " active" : ""}${row.status !== "running" ? " ended" : ""}`}
            onClick={() => setActiveId(row.sessionId)}
            title={`${row.worldLabel ?? row.worldId} · ${row.cwd}`}
          >
            <span className="term-tab-kind">{row.worldKind}</span>
            <span className="term-tab-name">{row.shell}</span>
            {row.status === "running" && running.length > 1 && (
              <span
                className="term-tab-close"
                role="button"
                aria-label={`End terminal session ${row.shell}`}
                onClick={(event) => {
                  event.stopPropagation();
                  void closeSession(row.sessionId);
                }}
              >
                ×
              </span>
            )}
          </button>
        ))}
      </div>
      {notice && (
        <p role="alert" className="term-panel-error">
          {notice}{" "}
          <button type="button" className="term-tab-btn" onClick={() => setNotice(undefined)}>Dismiss</button>
        </p>
      )}
      {noted && noted.id !== seen && <p role="status" className="term-noted"><span><b>{noted.text}</b> {noted.rules!.words.replace(/^Noted: /, "")}</span><button type="button" className="term-tab-btn" onClick={() => setSeen(noted.id)}>Dismiss</button></p>}
      <div className="term-hosts">
        {activeRow && activeRow.status !== "running" ? (
          <div className="term-empty" role="status">
            <p>This session ended ({activeRow.reason ?? "exit"}{activeRow.exitCode !== undefined ? `, code ${activeRow.exitCode}` : ""}).</p>
            <button type="button" className="wb-btn" onClick={openAnother}>Open a new terminal</button>
          </div>
        ) : (
          <div ref={hostRef} className="term-host" data-terminal-active={activeId ? "true" : "false"} />
        )}
      </div>
    </div>
  );
}
