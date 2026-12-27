// One reading of what Workbench keeps about standing responsibilities, shared by the page and by the count in the sidebar, so
// that the two never say different things. Nothing is kept here that is not on record: after every act it is all read again.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useCognate } from "@godspeedai/cognate-react";
import { errorText } from "../../workbench/data.ts";
import type { ChangeRecord, Duty, Matter, Resource } from "./words.ts";

export interface Team { readonly institutionId: string; readonly title: string; readonly status: string }
export interface Reading {
  readonly matters?: readonly Matter[]; readonly duties?: readonly Duty[]; readonly resources: readonly Resource[]; readonly teams?: readonly Team[];
  /** Absent while this Workbench has no such list. */ readonly changes?: readonly ChangeRecord[];
  /** When everything shown was last read whole, and what went wrong since. */ readonly at?: number; readonly problem: string;
}
type Invoke = <T>(capability: string, input?: object) => Promise<T>;
const NEAR_MS = 4_000, FAR_MS = 20_000, PATIENCE_MS = 20_000;
/** The connection failed, not the request: nobody can say from this whether an act arrived. */
export const lostContact = (words: string): boolean => /fetch|network|connection|ECONN|did not answer|unavailable|aborted|terminated/i.test(words);

class Records {
  private now: Reading = { resources: [], problem: "" };
  private readonly hearing = new Set<() => void>();
  /** This Workbench keeps no list of proposed changes. Asked once, so that it is not refused every few seconds. */
  private noChanges = false;
  private pages = 0; private timer: ReturnType<typeof setTimeout> | undefined; private reading: Promise<void> | undefined; private took = 0; private more = false;
  constructor(readonly ask: Invoke) {}
  get = (): Reading => this.now;
  listen = (tell: () => void): (() => void) => {
    this.hearing.add(tell);
    if (this.hearing.size === 1) { document.addEventListener("visibilitychange", this.seen); void this.read(); }
    return () => { this.hearing.delete(tell); if (this.hearing.size === 0) { clearTimeout(this.timer); document.removeEventListener("visibilitychange", this.seen); } };
  };
  private seen = (): void => { if (!document.hidden) void this.read(); };
  /** While the page is open everything is read, and more often. Otherwise only what waits for a person. */
  open = (): (() => void) => { this.pages++; void this.read(); return () => { this.pages--; }; };
  private set(next: Reading): void {
    // The same records keep the same objects, so a page nobody changed is not drawn again.
    const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b), was = this.now;
    const kept = Object.fromEntries(Object.entries(next).map(([k, v]) => [k, same(v, was[k as keyof Reading]) ? was[k as keyof Reading] : v])) as unknown as Reading;
    this.now = kept;
    if (Object.keys(kept).some((k) => k !== "at" && kept[k as keyof Reading] !== was[k as keyof Reading])) for (const tell of this.hearing) tell();
  }
  read = (): Promise<void> => {
    if (this.reading) { this.more = true; return this.reading; }
    clearTimeout(this.timer);
    this.reading = (async () => {
      do { this.more = false; await this.once(); } while (this.more);
    })().finally(() => {
      this.reading = undefined;
      // A slow machine is asked less often, and a page nobody looks at not at all.
      if (this.hearing.size) this.timer = setTimeout(() => { if (!document.hidden) void this.read(); }, Math.max(this.pages ? NEAR_MS : FAR_MS, this.took * 8));
    });
    return this.reading;
  };
  private async once(): Promise<void> {
    const start = performance.now(), whole = this.pages > 0;
    try {
      const [attention, listed, teams, changes] = await patiently(Promise.all([
        this.ask<{ items: Matter[] }>("institution.attention"),
        whole ? this.ask<{ mandates: Duty[]; resources: Resource[] }>("mandate.list", { includeEnded: true }) : undefined,
        whole ? this.ask<{ institutions: Team[] }>("institution.list") : undefined,
        whole && !this.noChanges ? this.ask<{ changes: ChangeRecord[] }>("change.list").catch((e: unknown) => { if (!/no eligible provider/.test(errorText(e))) throw e; this.noChanges = true; return undefined; }) : undefined,
      ]));
      this.set({ ...this.now, matters: attention.items, ...(listed ? { duties: listed.mandates, resources: listed.resources, at: Date.now() } : {}), ...(teams ? { teams: teams.institutions } : {}), ...(changes ? { changes: changes.changes } : {}), problem: "" });
    } catch (e) { this.set({ ...this.now, problem: errorText(e) || "Workbench gave no reason" }); }
    this.took = performance.now() - start;
  }
}
const patiently = <T,>(work: Promise<T>): Promise<T> => { let t: ReturnType<typeof setTimeout>; return Promise.race([work, new Promise<never>((_, no) => { t = setTimeout(() => no(new Error(`Workbench did not answer within ${PATIENCE_MS / 1_000} seconds`)), PATIENCE_MS); })]).finally(() => clearTimeout(t)); };

const kept = new WeakMap<object, Records>();
export function useStanding(page = false): { readonly now: Reading; readonly ask: Invoke; readonly read: () => Promise<void> } {
  const client = useCognate();
  const records = useMemo(() => {
    const had = kept.get(client);
    if (had) return had;
    const made = new Records(async <T,>(capability: string, input: object = {}) => (await client.invoke(capability, input as never)) as unknown as T);
    kept.set(client, made);
    return made;
  }, [client]);
  const now = useSyncExternalStore(records.listen, records.get, records.get);
  useEffect(() => (page ? records.open() : undefined), [page, records]);
  return { now, ask: records.ask, read: useCallback(() => records.read(), [records]) };
}
/** How many matters wait, for the one quiet count outside the page. Nothing while it is not known. */
export const useWaiting = (): number => useStanding().now.matters?.length ?? 0;
