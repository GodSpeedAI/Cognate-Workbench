// A standing responsibility said as a promise a person can read: the same words for a proposal, a change and one at work.
import type { ReactNode } from "react";
import { day, limitWords, readable, spoken, watchWords, type Resource, type Terms } from "./words.ts";

export function Promised({ terms: t, owner, teamName, resources = [], more = [] }: { readonly terms: Partial<Terms>; readonly owner?: string | undefined; readonly teamName: (id: string) => string; readonly resources?: readonly Resource[]; readonly more?: readonly (readonly [string, ReactNode])[] }) {
  const share = (name: string, amount: number): string => { const r = resources.find((x) => x.resource === name); return `${amount} of ${spoken(name)}${r ? ` (${r.used} of ${r.amount} in use)` : ""}`; };
  const rows: readonly (readonly [string, ReactNode])[] = [
    ...(t.direction ? [["Looks after", t.direction] as const] : []),
    ...(t.watches?.length ? [["Starts a case when", t.watches.map((w) => watchWords(w, teamName)).join("; ")] as const] : []),
    ...(t.doneWhen?.length ? [["Went well when", t.doneWhen.join("; ")] as const] : []),
    ...(t.owner ? [["Answers for it", owner ? `${owner} (${readable(t.owner)})` : readable(t.owner)] as const] : []),
    ...(t.limits ? [["Limits", `${limitWords({ limits: t.limits })}${t.limits.tokens && !more.some(([k]) => k === "AI allowance") ? `, ${t.limits.tokens.toLocaleString()} tokens in all` : ""}${t.expiresAt ? `, until ${day(t.expiresAt)}` : ""}${t.failuresBeforePause ? `. It pauses itself after ${t.failuresBeforePause} that go wrong` : ""}`] as const] : []),
    ...(t.serves ? [["Serves", readable(t.serves.name)] as const] : []),
    ...(t.claims?.length ? [["Needs", t.claims.map((c) => share(c.resource, c.amount)).join(", ")] as const] : []),
    ...more,
  ];
  return <dl className="st-promise">{rows.map(([name, words]) => <div key={name}><dt>{name}</dt><dd>{words}</dd></div>)}</dl>;
}
