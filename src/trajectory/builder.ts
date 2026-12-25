// What every reader of records shares: collecting things and links, and closing a trajectory.
import type { Actor, Basis, Gap, Link, LinkKind, Terms, Thing, ThingState, Trajectory } from "@godspeedai/cognate-ui-astryx/trajectory";
import { redact } from "../workbench/gitReview.ts";

/** Steps kept in one answer. Older steps are left out and counted; everything that structures the work stays. */
export const MAX_STEPS = 4_000;
const TEXT = 1_200;
export interface TrajectoryCorrection { readonly trajectoryId: string; readonly linkId: string; readonly verdict: "confirmed" | "rejected"; readonly reason?: string; readonly by: string; readonly at: string }

export const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
export const str = (v: unknown): string => (typeof v === "string" ? v : "");
export const say = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v, null, 1));
export const line = (v: string, n = 160): string => { const s = redact(v).replace(/\s+/g, " ").trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
export const cut = (v: string, n = TEXT): string => { const s = redact(v); return s.length > n ? `${s.slice(0, n)}\n… ${(s.length - n).toLocaleString("en-US")} more characters` : s; };
export const ms = (iso: string | undefined): number | undefined => { const n = iso ? Date.parse(iso) : NaN; return Number.isFinite(n) ? n : undefined; };

/** Collects things and links once each, whatever order the records are read in. */
export class Builder {
  readonly things = new Map<string, Thing>();
  readonly links = new Map<string, Link>();
  readonly actors = new Map<string, Actor>();
  readonly gaps: Gap[] = [];
  through = 0;
  thing(t: Thing): string { const had = this.things.get(t.id); this.things.set(t.id, had ? { ...had, ...t } : t); return t.id; }
  link(from: string, kind: LinkKind, to: string, basis: Basis, more: { why?: string; eventId?: string; at?: number } = {}): void {
    const id = `${from}>${kind}>${to}`;
    if (from !== to && !this.links.has(id)) this.links.set(id, { id, from, to, kind, basis, ...more });
  }
  actor(a: Actor): string { const had = this.actors.get(a.id); this.actors.set(a.id, had ? { ...a, ...had, ...(a.model ? { model: a.model } : {}) } : a); return a.id; }
  gap(id: string, words: string, about?: string): void { if (!this.gaps.some((g) => g.id === id)) this.gaps.push({ id, words, ...(about ? { about } : {}) }); }
}

/** Leaves out the oldest steps when there are too many, puts a person's corrections on, and drops links to nowhere. */
export function finish(b: Builder, about: { readonly id: string; readonly title: string; readonly state: ThingState; readonly terms: Terms }, corrections: readonly TrajectoryCorrection[] = []): Trajectory {
  const { id, state } = about;
  let things = [...b.things.values()], folded = 0;
  const steps = things.filter((x) => x.kind === "request" || x.kind === "tool");
  if (steps.length > MAX_STEPS) {
    const out = new Set(steps.sort((x, y) => (x.start ?? 0) - (y.start ?? 0)).slice(0, steps.length - MAX_STEPS).filter((x) => x.state !== "failed").map((x) => x.id));
    folded = out.size; things = things.filter((x) => !out.has(x.id));
  }
  const ids = new Set(things.map((x) => x.id)), fixed = new Map(corrections.filter((c) => c.trajectoryId === id).map((c) => [c.linkId, c]));
  const links = [...b.links.values()].flatMap((l): Link[] => {
    if (!ids.has(l.from) || !ids.has(l.to)) { if (!folded) b.gap(`link:${l.id}`, "One link points at something that is not in the records.", ids.has(l.from) ? l.from : l.to); return []; }
    const c = fixed.get(l.id);
    return [c ? { ...l, corrected: { by: c.by, at: c.at, verdict: c.verdict, ...(c.reason ? { reason: c.reason } : {}) } } : l];
  });
  const start = things.reduce((n, x) => Math.min(n, x.start ?? Infinity), Infinity), end = things.reduce((n, x) => Math.max(n, x.end ?? -Infinity), -Infinity);
  return {
    schema: 1, ...about, through: b.through, things: things.sort((x, y) => (x.start ?? Infinity) - (y.start ?? Infinity)), links, actors: [...b.actors.values()], gaps: b.gaps, ...(folded ? { folded } : {}),
    ...(Number.isFinite(start) ? { start } : {}), ...(Number.isFinite(end) && !["running", "waiting"].includes(state) ? { end } : {}),
  };
}
