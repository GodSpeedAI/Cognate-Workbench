// Tells the person when a session needs them or has finished while they look elsewhere.
import { useEffect, useRef } from "react";
import { useToast } from "./shell/Toast.tsx";

export interface NoticeSession { readonly id: string; readonly title?: string; readonly lastStatus?: string; readonly waitId?: string; readonly archived?: boolean }
export interface Notice { readonly sessionId: string; readonly kind: "needs-you" | "finished" | "failed"; readonly text: string }

const busy = (status: string | undefined): boolean => status === "running" || status === "waiting";

/** The notices for one change of the session list. A session seen for the first time tells nothing:
 *  its past is not news. A stop the person asked for is not news either. */
export function noticesFor(before: ReadonlyMap<string, NoticeSession>, now: readonly NoticeSession[]): readonly Notice[] {
  return now.flatMap((s): readonly Notice[] => {
    const last = before.get(s.id);
    if (s.archived || !last) return [];
    const was = last.lastStatus;
    // The list is a snapshot: one question may be answered and the next asked between two looks.
    if (was === s.lastStatus && (was !== "waiting" || last.waitId === s.waitId)) return [];
    const title = s.title?.trim() || "New session";
    if (s.lastStatus === "waiting") return [{ sessionId: s.id, kind: "needs-you", text: `${title} needs your answer` }];
    if (!busy(was)) return [];
    if (s.lastStatus === "completed") return [{ sessionId: s.id, kind: "finished", text: `${title} finished` }];
    if (s.lastStatus === "failed") return [{ sessionId: s.id, kind: "failed", text: `${title} failed` }];
    return [];
  });
}

const KEY = "cognate.desktopNotices";
/** The choice when the browser keeps nothing for this page. */
let unsaved: string | undefined;
export const NOTICE_NOTES = {
  on: "Tells you when a session needs your answer or ends while this window is hidden",
  off: "Tells you when a session needs your answer or ends while this window is hidden",
  blocked: "This browser blocks notifications for Workbench; allow them in its site settings first",
  unsupported: "This browser has no desktop notifications",
} as const;
export type DesktopNotices = "on" | "off" | "blocked" | "unsupported";

export function desktopNotices(): DesktopNotices {
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
  let saved: string | null = null;
  try { saved = localStorage.getItem(KEY); } catch { /* use the choice made on this page */ }
  return (unsaved ?? saved) === "on" ? "on" : "off";
}

/** Kept per browser, because the permission is. */
export async function setDesktopNotices(on: boolean): Promise<DesktopNotices> {
  if (typeof Notification === "undefined") return "unsupported";
  if (on && Notification.permission === "default") await Notification.requestPermission();
  const choice = on ? "on" : "off";
  try { localStorage.setItem(KEY, choice); unsaved = undefined; } catch { unsaved = choice; }
  return desktopNotices();
}

/** A toast for sessions not on screen, and a desktop notification when the page is hidden. The
 *  session list keeps the lasting "needs approval" mark, so nothing is lost when a toast goes. */
export function useNotices(sessions: readonly NoticeSession[], activeSessionId: string | undefined, open: (sessionId: string) => void): void {
  const toast = useToast();
  const before = useRef<ReadonlyMap<string, NoticeSession>>(new Map());
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    const fresh = noticesFor(before.current, sessions);
    before.current = new Map(sessions.map((s) => [s.id, s]));
    for (const n of fresh) {
      if (n.sessionId !== activeSessionId) toast.show(n.text, { action: { label: "Open", onAction: () => openRef.current(n.sessionId) }, durationMs: 8000 });
      if (document.hidden && desktopNotices() === "on") {
        const shown = new Notification(n.text, { tag: n.sessionId, renotify: true } as NotificationOptions);
        shown.onclick = () => { window.focus(); openRef.current(n.sessionId); shown.close(); };
      }
    }
  }, [sessions, activeSessionId, toast]);
}
