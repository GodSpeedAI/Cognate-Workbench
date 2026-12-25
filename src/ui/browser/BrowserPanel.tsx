// J-BROWSER-session, surface half: the shared browser panel. The canvas renders the managed
// browser's live viewport (JPEG frames from the backend's authenticated proxy — never the
// daemon's own port); pointer and keyboard events go back as stream input and are refused
// server-side while the agent holds control. The address bar navigates through the
// capability, so every navigation is attributed and recorded. What this panel is NOT: a
// general iframe. Untrusted page content never enters the Workbench's own document.
import { pickQueue, type PickQueue } from "./pickQueue.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { useCognate, useProjection } from "@godspeedai/cognate-react";
import { bootToken } from "../bootToken.ts";
import { wsStreamUrl } from "../publicBasePath.ts";
import { ExternalLinkIcon, XIcon } from "../icons.tsx";
import type { BrowserRow } from "../../workbench/state.ts";
import { AreaCapture } from "./AreaCapture.tsx";
import { mapViewportPoint } from "./viewportMath.ts";
import type { InspectStep } from "../../browser/inspectScript.ts";
import { errorText } from "../workbench/data.ts";
import { KeepParagraph, type SeenParagraph } from "./KeepParagraph.tsx";
import { annotationMessage } from "../../browser/annotationMessage.ts";

export interface BrowserPanelProps {
  readonly workspaceId: string;
  readonly workspaceLabel: string;
  readonly onClose?: () => void;
  readonly maximized?: boolean;
  readonly onToggleMaximize?: () => void;
  /** J-BROWSER-inspect: submit an annotation as a structured message into the conversation. */
  readonly onSendToConversation?: (message: string) => void;
  /** Keep part of a page in the composition, with where and when it was seen. */
  readonly onKeep?: (kept: KeptFromPage) => void;
  /** A page to show, for example the source of an excerpt. A new object asks again. */
  readonly go?: { readonly url: string } | undefined;
}

interface BrowserSessionView {
  readonly sessionId: string;
  readonly url?: string;
  readonly title?: string;
  readonly controller: "human" | "agent";
  readonly status: "running" | "closed";
  readonly workspaceId?: string;
  readonly inspecting: boolean;
}

/** Part of a page a person chose to keep. The text and picture are page data, never instructions. */
export interface KeptFromPage {
  readonly text: string;
  readonly url: string;
  readonly title: string;
  readonly captured: string;
  readonly selector?: string;
  readonly image?: string;
}

/** One captured element, as the injected inspector reports it. All fields are page data. */
interface InspectSelection {
  readonly tag: string;
  readonly role: string;
  readonly name?: string;
  readonly text?: string;
  readonly url: string;
  readonly capturedAt: string;
  readonly candidates: readonly { readonly kind: string; readonly value: string }[];
}

interface InspectCapture {
  readonly selection: InspectSelection | null;
  readonly inspecting: boolean;
  readonly navigations: number;
  readonly url?: string;
  readonly evidencePath?: string;
  readonly paragraph?: SeenParagraph;
}

const PAGE_CHANGED = "Inspecting ended, because the page or who controls it changed. Nothing was selected. Press Inspect again.";
const NOTHING_SELECTED = "Nothing was selected there. Click the text again.";

const CONTROLLER_HINT: Record<"human" | "agent", string> = {
  human: "You are driving. The agent can still read the page, but its input is refused.",
  agent: "The agent is driving. Your input on the page is refused until you take control back.",
};

/** Requests to show a page that were followed. The panel may move beside the canvas, and moving is not a new request. */
const shown = new WeakSet<object>();
/** Addresses given before a browser was ready, by workspace. Kept here because moving the panel remounts it. */
const waiting = new Map<string, string>();

export function BrowserPanel({ workspaceId, workspaceLabel, onClose, maximized, onToggleMaximize, onSendToConversation, onKeep, go }: BrowserPanelProps) {
  const client = useCognate();
  const workbench = useProjection("workbench");
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [address, setAddress] = useState(() => waiting.get(workspaceId) ?? "");
  // What the box held when the page or the person last settled it. Words typed since stay.
  const settled = useRef(address);
  // The page the live session shows. The record only knows the addresses asked for, not the links followed.
  const [live, setLive] = useState<{ url: string; title?: string | undefined }>();
  const showAddress = useCallback((url: string): void => {
    const was = settled.current;
    settled.current = url;
    setAddress((now) => (now === was ? url : now));
  }, []);
  const [pageErrors, setPageErrors] = useState<readonly string[]>([]);
  const [errorsOpen, setErrorsOpen] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [framing, setFraming] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const [streamLive, setStreamLive] = useState(false);
  // J-BROWSER-inspect: the human's selection gesture. Inspecting is a session flag server-side;
  // the card holds the latest capture until submitted or dismissed.
  const [inspecting, setInspecting] = useState(false);
  // From pressing Inspect until the server's answer. What the person does to the page meanwhile is a step already, never input.
  const arming = useRef(false);
  const inspectingNow = useRef(false);
  // Inspecting ended, and not by the person. The next press may still be meant to select, so it is not given to the page.
  const ended = useRef(false);
  const serverSays = useCallback((on: boolean): void => {
    if (inspectingNow.current && !on) {
      ended.current = true;
      setNotice(PAGE_CHANGED);
    }
    inspectingNow.current = on;
    setInspecting(on);
  }, []);
  const personSays = useCallback((on: boolean): void => {
    ended.current = false;
    inspectingNow.current = on;
    setInspecting(on);
  }, []);
  const shownSession = useRef<string | null>(null);
  shownSession.current = activeId ?? null;
  const [capture, setCapture] = useState<InspectCapture | undefined>(undefined);
  const [note, setNote] = useState("");
  const picks = useRef<PickQueue | null>(null);

  const rows = (workbench ?? [])
    .map((row) => row.value as unknown as BrowserRow)
    .filter((row) => row.workspaceId === workspaceId);
  const [gone, setGone] = useState<readonly string[]>([]);
  /** The record says it runs, but it ended with an earlier start of this app. A new one takes its place. */
  const lost = useCallback((sessionId: string) => {
    setGone((all) => [...all, sessionId]);
    setActiveId((now) => (now === sessionId ? undefined : now));
  }, []);
  const running = rows.filter((row) => row.status === "running" && !gone.includes(row.sessionId));
  const active = rows.find((row) => row.sessionId === activeId);
  const rowNavigations = active?.navigations ?? 0;

  // Attach (or open) the workspace's session — one per workspace keeps the mental model simple.
  useEffect(() => {
    if (opening || activeId) return;
    const firstRunning = running.find((row) => row.status === "running");
    if (firstRunning) {
      setActiveId(firstRunning.sessionId);
      return;
    }
    setOpening(true);
    client.invoke("browser.open", { workspaceId } as never)
      .then((view) => setActiveId((view as unknown as { sessionId: string }).sessionId))
      .catch((error: Error) => setNotice(errorText(error)))
      .finally(() => setOpening(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, running.length, opening, activeId]);

  // Stream lifecycle: exactly one websocket per active session; frames paint the canvas.
  useEffect(() => {
    if (!activeId || !active || active.status !== "running") return;
    const canvas = canvasRef.current;
    const token = bootToken();
    if (!canvas || !token) return;
    const ws = new WebSocket(wsStreamUrl(`/browser/stream?session=${activeId}`));
    ws.binaryType = "arraybuffer";
    const context = canvas.getContext("2d");
    ws.addEventListener("open", () => {
      setStreamLive(true);
      ws.send(JSON.stringify({ type: "auth", token }));
    });
    ws.addEventListener("close", () => setStreamLive(false));
    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") {
        // A JPEG frame: the newest frame replaces whatever is on the canvas.
        const blob = new Blob([event.data as ArrayBuffer], { type: "image/jpeg" });
        createImageBitmap(blob).then((bitmap) => {
          if (context) {
            context.canvas.width = bitmap.width;
            context.canvas.height = bitmap.height;
            context.drawImage(bitmap, 0, 0);
          }
          bitmap.close();
        }).catch(() => {
          /* a torn frame: the next one replaces it */
        });
        return;
      }
      const message = JSON.parse(event.data) as { type: string; session?: BrowserSessionView; controller?: string; message?: string; url?: string; text?: string; level?: string };
      if (message.type === "state" && message.session) {
        showAddress(message.session.url ?? "");
        setLive(message.session.url ? { url: message.session.url, title: message.session.title } : undefined);
        // Only the server knows whether a click selects. While it is being turned on, its answer decides.
        if (!arming.current) serverSays(message.session.inspecting);
        if (message.session.status !== "running") markClosed();
      } else if (message.type === "url" && typeof message.url === "string") {
        // The daemon reports full-document navigations; keep the address bar honest.
        showAddress(message.url);
        const url = message.url;
        setLive((now) => (now?.url === url ? now : { url }));
      } else if (message.type === "console" && (message.level === "error" || message.level === "warning")) {
        setPageErrors((current) => [...current.slice(-40), message.text ?? String(message)]);
      } else if (message.type === "error") {
        setNotice(message.message ?? "the browser refused that");
      } else if (message.type === "stream-error") {
        setStreamLive(false);
      } else if (message.type === "dead") {
        lost(activeId);
      } else if (message.type === "closed") {
        markClosed();
      }
    });
    function markClosed(): void {
      setStreamLive(false);
    }
    wsRef.current = ws;
    return () => {
      arming.current = false;
      picks.current?.stop();
      picks.current = null;
      ws.close();
      wsRef.current = null;
      setStreamLive(false);
      setLive(undefined);
    };
    // `active` narrows attachability; the identity drives the lifecycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, active?.status]);

  const controller = active?.controller ?? "human";

  // A click in an inspected page is a question to its inspector, not a click: it cannot follow a link, whatever page it finds.
  const pick = useCallback((step: InspectStep): void => {
    if (!activeId) return;
    picks.current ??= pickQueue<InspectCapture>({
      ask: (steps) => client.invoke("browser.inspect", { sessionId: activeId, capture: { steps } } as never) as Promise<unknown> as Promise<InspectCapture>,
      show: (result) => {
        if (result.selection !== null) setCapture(result);
        if (!result.inspecting) serverSays(false);
        setNotice((now) => (result.selection !== null ? (now === NOTHING_SELECTED || now === PAGE_CHANGED ? undefined : now) : result.inspecting ? NOTHING_SELECTED : PAGE_CHANGED));
      },
      failed: (error) => setNotice(errorText(error)),
    });
    picks.current.add(step);
    if (!arming.current) picks.current.ready();
  }, [activeId, client]);

  const toggleInspect = useCallback(() => {
    if (!activeId || arming.current) return;
    const next = !inspecting;
    picks.current?.stop();
    picks.current = null;
    arming.current = next;
    const asked = activeId;
    client.invoke("browser.inspect", { sessionId: activeId, enable: next } as never)
      .then((view) => {
        if (shownSession.current !== asked) return;
        const on = (view as unknown as BrowserSessionView).inspecting;
        arming.current = false;
        personSays(on);
        if (!next) setCapture(undefined);
        else if (on) picks.current?.ready();
        else {
          picks.current?.stop();
          setNotice(PAGE_CHANGED);
        }
      })
      .catch((error: Error) => {
        if (shownSession.current !== asked) return;
        arming.current = false;
        picks.current?.stop();
        setNotice(errorText(error));
      });
  }, [activeId, client, inspecting]);

  const submitAnnotation = useCallback((alsoSend: boolean) => {
    if (!activeId || !capture?.selection) return;
    const selection = capture.selection;
    client.invoke("browser.annotate", {
      sessionId: activeId,
      note,
      url: selection.url ?? capture.url ?? "",
      capturedAt: selection.capturedAt,
      navigationsAtCapture: capture.navigations,
      element: { tag: selection.tag, role: selection.role, ...(selection.name ? { name: selection.name } : {}), ...(selection.text ? { text: selection.text } : {}) },
      candidates: selection.candidates,
      ...(capture.evidencePath ? { evidencePath: capture.evidencePath } : {}),
    } as never)
      .then(() => {
        if (alsoSend && onSendToConversation) {
          onSendToConversation(annotationMessage({
            note,
            url: selection.url ?? capture.url ?? "",
            element: { tag: selection.tag, role: selection.role, name: selection.name ?? "", text: selection.text ?? "" },
            candidates: selection.candidates,
            ...(capture.evidencePath ? { evidencePath: capture.evidencePath } : {}),
          }));
        }
        setCapture(undefined);
        setNote("");
      })
      .catch((error: Error) => setNotice(errorText(error)));
  }, [activeId, capture, note, onSendToConversation, client]);

  // Refreshed every render: the inspect-mode capture hook reads the latest mode state.
  const pointEvent = (kind: "mouse", event: React.PointerEvent): void => {
    const canvas = canvasRef.current;
    const ws = wsRef.current;
    if (!canvas || !ws || ws.readyState !== WebSocket.OPEN) return;
    const rect = canvas.getBoundingClientRect();
    // The bitmap is painted with object-fit: contain; map through the contained image rect
    // (shared geometry in viewportMath.ts, with the letterbox margin clamped).
    const point = mapViewportPoint(event.clientX, event.clientY, rect, canvas.width, canvas.height);
    const x = point.x;
    const y = point.y;
    if (ended.current && event.type !== "pointermove") {
      if (event.type === "pointerup") ended.current = false;
      setNotice(PAGE_CHANGED);
      return;
    }
    if ((inspecting || arming.current) && event.type !== "pointermove") {
      if (event.type === "pointerdown") pick({ x, y });
      return;
    }
    const eventType = event.type === "pointerdown" ? "mousePressed" : event.type === "pointerup" ? "mouseReleased" : "mouseMoved";
    ws.send(JSON.stringify({
      type: "input_mouse",
      eventType,
      x, y,
      ...(eventType !== "mouseMoved" ? { button: event.button === 2 ? "right" : "left", clickCount: event.type === "pointerdown" || event.type === "pointerup" ? 1 : undefined } : {}),
    }));
  };

  const keyEvent = useCallback((event: React.KeyboardEvent) => {
    // The page gets Tab like any page, so F6 is the way out of it by keyboard.
    if (event.key === "F6") {
      event.currentTarget.closest(".browser-panel")?.querySelector<HTMLElement>(".browser-panel-header button:not([disabled])")?.focus();
      event.preventDefault();
      return;
    }
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    // While inspecting, the arrow keys select a paragraph, Enter goes to what can be done with it, and Tab leaves the page.
    if (ended.current) {
      ended.current = false;
      setNotice(PAGE_CHANGED);
      event.preventDefault();
      return;
    }
    if (inspecting || arming.current) {
      if (event.key === "Enter") {
        const panel = event.currentTarget.closest(".browser-panel");
        (panel?.querySelector<HTMLElement>(".browser-keep button") ?? panel?.querySelector<HTMLElement>(".browser-annotate textarea, .browser-annotate input"))?.focus();
        event.preventDefault();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      pick({ by: event.key === "ArrowDown" ? 1 : -1 });
      return;
    }
    // Typed characters and control keys: text arrives via keyDown's text field, as CDP expects.
    const key = event.key;
    if (key.length === 1) {
      ws.send(JSON.stringify({ type: "input_keyboard", eventType: "keyDown", key, text: key }));
      ws.send(JSON.stringify({ type: "input_keyboard", eventType: "keyUp", key }));
    } else {
      const code = key === "Enter" ? "Enter" : key === "Backspace" ? "Backspace" : key === "Tab" ? "Tab" : key === "Escape" ? "Escape" : key;
      ws.send(JSON.stringify({ type: "input_keyboard", eventType: event.type === "keydown" ? "rawKeyDown" : "keyUp", key: code, ...(key === "Enter" ? { text: "\r" } : {}) }));
    }
    event.preventDefault();
  }, [inspecting, pick]);

  // A frame drawn over one page is not a choice about the next.
  useEffect(() => setFraming(false), [live?.url]);
  const navigate = useCallback(async (rawUrl: string) => {
    if (!activeId) { waiting.set(workspaceId, rawUrl); return; }
    const url = /^https?:\/\//.test(rawUrl) ? rawUrl : `http://${rawUrl}`;
    const before = settled.current;
    settled.current = rawUrl;
    setNotice(undefined);
    setPageErrors([]);
    try {
      const view = await client.invoke("browser.navigate", { sessionId: activeId, url } as never) as unknown as BrowserSessionView;
      showAddress(view.url ?? url);
      setLive({ url: view.url ?? url, title: view.title });
      personSays(false); // they left the page themselves
      setNotice((now) => (now === PAGE_CHANGED ? undefined : now));
    } catch (error) {
      if (/is not live on this server/.test(errorText(error))) { waiting.set(workspaceId, rawUrl); return lost(activeId); }
      if (settled.current === rawUrl) settled.current = before; // what they typed stays, to be corrected
      setNotice(errorText(error));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, client, workspaceId]);

  const takeControl = useCallback((next: "human" | "agent") => {
    if (!activeId) return;
    client.invoke("browser.control", { sessionId: activeId, controller: next } as never).catch((error: Error) => setNotice(errorText(error)));
  }, [activeId, client]);

  const closeSession = useCallback(() => {
    if (!activeId) return;
    client.invoke("browser.close", { sessionId: activeId } as never)
      .then(() => setActiveId(undefined))
      .catch((error: Error) => setNotice(errorText(error)));
  }, [activeId, client]);

  useEffect(() => {
    const url = waiting.get(workspaceId);
    if (!activeId || !url) return;
    waiting.delete(workspaceId);
    void navigate(url);
  }, [activeId, navigate, workspaceId]);

  // The page is laid out at the size it is seen, so its words are as large here as in any browser.
  useEffect(() => {
    const box = canvasRef.current?.parentElement;
    if (!box || !streamLive || controller !== "human") return;
    let timer: ReturnType<typeof setTimeout> | undefined, last = "";
    const watch = new ResizeObserver(([entry]) => {
      const width = Math.round(entry!.contentRect.width), height = Math.round(entry!.contentRect.height);
      clearTimeout(timer);
      if (width < 200 || height < 120 || last === `${width}x${height}`) return;
      timer = setTimeout(() => { last = `${width}x${height}`; wsRef.current?.send(JSON.stringify({ type: "fit", width, height })); }, 250);
    });
    watch.observe(box);
    return () => { clearTimeout(timer); watch.disconnect(); };
  }, [streamLive, controller]);

  useEffect(() => {
    if (!go || !activeId || shown.has(go)) return;
    shown.add(go);
    if (/^https?:$/.test(URL.parse(go.url)?.protocol ?? "")) void navigate(go.url);
  }, [go, activeId, navigate]);
  // Page data. Only a web address is a source, and only a source can be kept or returned to.
  const webAddress = (url: string | undefined): URL | undefined => { const at = url ? URL.parse(url) : null; return at && /^https?:$/.test(at.protocol) ? at : undefined; };
  const titleOf = (url: string): string => (live?.url === url && live.title) || (active?.url === url && active.title) || webAddress(url)?.host || url;
  const keepText = (seen: InspectSelection): void => {
    if (!webAddress(seen.url)) return setNotice("Open a web page first.");
    const selector = seen.candidates.find((c) => c.kind === "css")?.value ?? seen.candidates[0]?.value;
    onKeep?.({ text: seen.text!, url: seen.url, title: titleOf(seen.url), captured: seen.capturedAt, ...(selector ? { selector } : {}) });
    setNotice(undefined); // the canvas says what was added, and from where
  };
  const keepArea = (image: string): void => {
    setFraming(false);
    const url = live?.url;
    // Without a page there is no source to record, and a picture with no source is not evidence of anything.
    if (!url || !webAddress(url)) return setNotice("Open a web page first.");
    onKeep?.({ text: titleOf(url), url, title: titleOf(url), captured: new Date().toISOString(), image });
    setNotice(undefined); // the canvas says what was added, and from where
  };

  return (
    <div className="browser-panel">
      <div className="browser-panel-header">
        <span className="term-panel-title">Browser</span>
        <span className="term-panel-context" title={workspaceLabel}>{workspaceLabel}</span>
        <span
          className={`browser-controller browser-controller-${controller}`}
          role="status"
          aria-live="polite"
          title={CONTROLLER_HINT[controller]}
        >
          {controller === "human" ? "Your control" : "Agent control"}
        </span>
        {controller === "agent" && (
          <button type="button" className="term-tab-btn" onClick={() => takeControl("human")}>Take control</button>
        )}
        {controller === "human" && running.length > 0 && (
          <button type="button" className="term-tab-btn" onClick={() => takeControl("agent")} title="Hand control to the agent">Give to agent</button>
        )}
        {running.length > 0 && (
          <button
            type="button"
            className={`term-tab-btn${inspecting ? " active" : ""}`}
            aria-pressed={inspecting}
            disabled={controller !== "human"}
            title={controller !== "human" ? "Take control first, then pick a part of the page" : "Pick a part of the page. A click selects it and activates nothing."}
            onClick={toggleInspect}
          >
            {inspecting ? "Inspecting…" : "Inspect"}
          </button>
        )}
        {onKeep && running.length > 0 && (
          <button type="button" className={`term-tab-btn${framing ? " active" : ""}`} aria-pressed={framing} disabled={!streamLive} title="Drag over the page to keep a picture of that part" onClick={() => setFraming((on) => !on)}>
            {framing ? "Drag an area…" : "Capture area"}
          </button>
        )}
        <span className="term-panel-spring" />
        <span className={`browser-stream${streamLive ? " live" : ""}`} role="status">{streamLive ? "live" : "offline"}</span>
        {onToggleMaximize && (
          <button type="button" className="term-tab-btn" aria-pressed={maximized === true} aria-label={maximized ? "Restore" : "Maximize"} title={maximized ? "Restore" : "Maximize"} onClick={onToggleMaximize}>
            <span aria-hidden="true">{maximized ? "⤡" : "⤢"}</span>
          </button>
        )}
        {onClose && (
          <button type="button" className="term-tab-btn" aria-label="Close browser panel" onClick={onClose}><XIcon /></button>
        )}
      </div>
      <div className="browser-panel-bar">
        <button type="button" className="term-tab-btn" aria-label="Reload" onClick={() => address && void navigate(address)}><span aria-hidden="true">⟳</span></button>
        <form
          className="browser-address"
          onSubmit={(event) => {
            event.preventDefault();
            void navigate(address);
          }}
        >
          <input
            type="text"
            value={address}
            placeholder="Page address, such as http://localhost:5173"
            aria-label="Browser address"
            onChange={(event) => setAddress(event.target.value)}
            onKeyDown={(event) => event.stopPropagation()}
          />
        </form>
        <button type="button" className="term-tab-btn" aria-label="Close this browser session" onClick={closeSession}><ExternalLinkIcon aria-hidden="true" /></button>
      </div>
      {notice && (
        <p role="alert" className="term-panel-error">
          {notice}{" "}
          <button type="button" className="term-tab-btn" onClick={() => setNotice(undefined)}>Dismiss</button>
        </p>
      )}
      {inspecting && !capture && (
        <p className="browser-inspect-hint" role="status">Click a part of the page to select it. Nothing on the page is activated.</p>
      )}
      {capture?.selection && (
        <section className="browser-annotate" aria-label="Element annotation">
          <header className="browser-annotate-head">
            <strong>{capture.selection.role}</strong>
            {capture.selection.name && <span className="browser-annotate-name">"{capture.selection.name}"</span>}
            <span className="browser-annotate-tag">&lt;{capture.selection.tag}&gt;</span>
            {(active?.url && active.url !== capture.selection.url) || (rowNavigations > capture.navigations) ? (
              <span className="browser-controller browser-controller-agent" title="The page navigated after this capture — reselect or verify the candidates">stale</span>
            ) : null}
            <span className="term-panel-spring" />
            <button type="button" className="term-tab-btn" aria-label="Dismiss selection" onClick={() => { picks.current?.stop(); setCapture(undefined); }}><XIcon /></button>
          </header>
          <textarea
            className="browser-annotate-note"
            aria-label="Annotation note"
            placeholder="What should change about this element?"
            value={note}
            rows={2}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => event.stopPropagation()}
          />
          <KeepParagraph key={capture.paragraph && "captureId" in capture.paragraph ? capture.paragraph.captureId : "none"} sessionId={activeId} paragraph={capture.paragraph} />
          <footer className="browser-annotate-actions">
            {onKeep && capture.selection.text?.trim() && (
              <button type="button" className="term-tab-btn" onClick={() => { keepText(capture.selection!); setCapture(undefined); }}>Add to canvas</button>
            )}
            <button type="button" className="term-tab-btn" disabled={note.length === 0} onClick={() => submitAnnotation(true)}>
              Send to conversation
            </button>
            <button type="button" className="term-tab-btn" disabled={note.length === 0} onClick={() => submitAnnotation(false)}>
              Record only
            </button>
          </footer>
        </section>
      )}
      <div className="browser-viewport">
        {active && active.status !== "running" ? (
          <div className="term-empty" role="status">
            <p>This browser session was closed ({active.reason ?? "operator"}).</p>
            <p className="term-empty-hint">Opening the panel again starts a new session.</p>
          </div>
        ) : (
          <canvas
            ref={canvasRef}
            className="browser-canvas"
            tabIndex={0}
            aria-label={inspecting ? "Live browser viewport: click an element, or use the up and down arrow keys to select a paragraph and Enter to use it" : "Live browser viewport — click and type to interact when you hold control, F6 leaves the page"}
            onPointerDown={(e) => pointEvent("mouse", e)}
            onPointerUp={(e) => pointEvent("mouse", e)}
            onPointerMove={(e) => pointEvent("mouse", e)}
            onKeyDown={keyEvent}
          />
        )}
        {framing && canvasRef.current && <AreaCapture canvas={canvasRef.current} done={keepArea} cancel={() => setFraming(false)} />}
        {errorsOpen && (
          <div className="browser-errors" role="log" aria-label="Page errors">
            {pageErrors.length === 0 ? <p>No page errors reported.</p> : pageErrors.map((line, index) => <p key={index}>{line}</p>)}
          </div>
        )}
      </div>
      <div className="browser-panel-footer">
        <span className="term-panel-context">Frames come from the managed browser; page content never runs inside this app.</span>
        <span className="term-panel-spring" />
        <button type="button" className="term-tab-btn" aria-expanded={errorsOpen} onClick={() => setErrorsOpen((open) => !open)}>Errors</button>
      </div>
    </div>
  );
}
