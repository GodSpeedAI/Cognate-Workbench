#!/usr/bin/env bun
/**
 * Tells a standing responsibility when the checks of a release pull request are held, and whether it is a familiar one.
 *
 *   bun run scripts/watch-held.ts --repo OWNER/NAME [--repo ...] --keep FILE [--every 120] [--workbench URL --key FILE [--start DUTY]]
 *
 * GitHub holds the checks of a pull request that a robot opened until a person lets them start. Unanswered, they are marked failed after a month.
 * `familiar` is "yes" only when the release robot opened it from this repository, the commit is still its newest, and all it changes is version
 * numbers and the text of a changelog. Whatever cannot be read, or is anything else, is "no" and goes to a person. No model is asked.
 *
 * `--start` lets familiar ones begin. It asks Workbench each time whether the responsibility of that id is in force on terms that leave the
 * familiar ones to this check (it wakes only for `familiar = no`). When those terms are taken back, nothing is started any more.
 * It can only let checks begin. It cannot approve, merge or publish.
 */
import { parseCondition } from "../src/institutions/conditions.ts";
import { openWorkbench } from "./workbench-door.ts";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export interface Changed { readonly filename: string; readonly status: string; readonly patch?: string }
export interface Held { readonly repo: string; readonly number: number; readonly author: string; readonly from: string; readonly branch: string; readonly sha: string; readonly newest: string; readonly files: readonly Changed[] | null; readonly runs: readonly number[]; readonly link: string }

const ROBOT = "github-actions[bot]";
const TEXT = /(^|\/)CHANGELOG\.md$/;
/** Files in which a release changes a version and nothing else. Never a workflow or a script. */
const VERSIONED = /(^|\/)(\.?release-please-manifest\.json|version\.txt|Cargo\.toml|Cargo\.lock|package\.json|package-lock\.json|bun\.lock|pyproject\.toml|uv\.lock|tauri\.conf\.json)$/;
/** One version that is a whole quoted value or a whole line. Never part of a command, a range, an address or a path. */
const VERSION = /(?<=")v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?(?:\+[0-9A-Za-z.]+)?(?=")|^\s*v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?(?:\+[0-9A-Za-z.]+)?\s*$/g;

/** Why it is not a familiar one, or null when it is. */
export function strange(h: Held): string | null {
  if (h.author !== ROBOT || !h.branch.startsWith("release-please--")) return "the release robot did not open it";
  if (h.from !== h.repo) return "it comes from another copy of the repository";
  if (h.sha !== h.newest) return "it is no longer the newest commit";
  if (!h.files) return "what it changes could not be read";
  if (!h.files.length) return "it changes nothing";
  // GitHub gives at most 300 files. There may be more that were not seen.
  if (h.files.length >= 300) return "it changes too much to be read";
  for (const f of h.files) {
    if (TEXT.test(f.filename) && (f.status === "modified" || f.status === "added")) continue;
    if (!VERSIONED.test(f.filename) || f.status !== "modified") return `it changes ${f.filename}`;
    if (f.patch === undefined) return `the change to ${f.filename} is too large to be read`;
    const lines = f.patch.split("\n"), out = lines.filter((l) => l.startsWith("-")).map((l) => l.slice(1)), into = lines.filter((l) => l.startsWith("+")).map((l) => l.slice(1));
    const bare = (l: string): string => l.replace(VERSION, "0");
    if (!out.length || out.length !== into.length || out.some((l, n) => bare(l) !== bare(into[n]!) || l === into[n])) return `it changes more than a version in ${f.filename}`;
  }
  return null;
}
export interface Event { readonly source: string; readonly type: string; readonly key: string; readonly facts: Readonly<Record<string, string | number>> }
export function told(h: Held): Event {
  const why = strange(h);
  return { source: "github", type: "checks.held", key: `${h.repo}/${h.number}/${h.sha}`, facts: { familiar: why ? "no" : "yes", why: (why ?? "only versions and the changelog").slice(0, 200), repository: h.repo, request: h.number, commit: h.sha.slice(0, 12), runs: h.runs.length, link: h.link } };
}
/** Whether the terms in force leave familiar ones to this check. `expiresAt` of the duty itself is the one in force: a renewal moves it, not the one in the terms. */
export const leaves = (duty: { status?: string; expiresAt?: string; terms?: { watches?: readonly { kind?: string; source?: string; type?: string; when?: string | null }[]; expiresAt?: string } } | null | undefined): boolean => {
  if (duty?.status !== "active" || !(Date.parse(duty.expiresAt ?? duty.terms?.expiresAt ?? "") > Date.now())) return false;
  // Watches are alternatives: one that also wakes for a familiar one still has a person asked.
  const mine = (duty.terms?.watches ?? []).filter((w) => w.kind === "event" && (w.source ?? "github") === "github" && w.type === "checks.held");
  return mine.length > 0 && mine.every((w) => { const c = w.when ? parseCondition(w.when) : undefined; return c?.fact === "familiar" && c.op === "=" && c.value === "no"; });
};

/** Evaluates recorded human answers against the fixed check before delegating: unanswered items never count as agreement. */
export function recordedAgreement(
  history: readonly { readonly held: Held; readonly humanDecision?: "approve" | "decline" | null }[],
  minAnswered = 10,
): { readonly answered: number; readonly agreed: number; readonly disagreed: number; readonly sufficient: boolean } {
  let answered = 0, agreed = 0, disagreed = 0;
  for (const row of history) {
    if (row.humanDecision !== "approve" && row.humanDecision !== "decline") continue;
    answered++;
    const familiar = strange(row.held) === null;
    if ((familiar && row.humanDecision === "approve") || (!familiar && row.humanDecision === "decline")) agreed++;
    else disagreed++;
  }
  return { answered, agreed, disagreed, sufficient: answered >= minAnswered && disagreed === 0 };
}

async function gh(path: string, ...more: string[]): Promise<unknown> {
  const p = Bun.spawn(["gh", "api", ...more, path], { stdout: "pipe", stderr: "ignore", timeout: 60_000 }), text = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) return null;
  return text ? JSON.parse(text) : {};
}
export async function held(repo: string): Promise<Held[]> {
  const got = (await gh(`repos/${repo}/actions/runs?status=action_required&event=pull_request&per_page=100`)) as { workflow_runs: { id: number; head_sha: string; head_branch: string }[] } | null;
  if (!got) throw new Error(`GitHub did not answer for ${repo}`);
  const open = (await gh(`repos/${repo}/pulls?state=open&per_page=100`)) as { number: number; user: { login: string }; html_url: string; base: { sha: string }; head: { sha: string; ref: string; repo: { full_name: string } | null } }[] | null;
  if (!open) throw new Error(`GitHub did not answer for ${repo}`);
  // Only open requests, at their newest commit: runs of earlier commits can never matter again.
  return Promise.all(open.flatMap((p) => {
    const runs = got.workflow_runs.filter((r) => r.head_sha === p.head.sha).map((r) => r.id);
    return runs.length ? [(async (): Promise<Held> => ({ repo, number: p.number, author: p.user.login, from: p.head.repo?.full_name ?? "", branch: p.head.ref, sha: p.head.sha, newest: p.head.sha, files: ((await gh(`repos/${repo}/compare/${p.base.sha}...${p.head.sha}`)) as { files?: Changed[] } | null)?.files ?? null, runs, link: p.html_url }))()] : [];
  }));
}

if (import.meta.main) {
  const all = (name: string): string[] => process.argv.flatMap((a, n) => (a === `--${name}` ? [process.argv[n + 1] ?? ""] : []));
  const repos = all("repo"), file = all("keep")[0], every = Number(all("every")[0] ?? 0), url = all("workbench")[0], key = all("key")[0], duty = all("start")[0], door = url && key ? openWorkbench(url, key) : undefined;
  if (!repos.length || !file || (url && !key) || (duty !== undefined && !door)) { console.error("usage: watch-held.ts --repo OWNER/NAME --keep FILE [--every SECONDS] [--workbench URL --key FILE [--start DUTY]]"); process.exit(2); }
  do {
    const seen = new Set<string>(existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as string[]) : []);
    for (const repo of repos) {
      try {
        for (const h of await held(repo)) {
          const e = told(h);
          // Asked each time, not once: a permission taken back holds from then on. No answer is no permission.
          const mine = !!duty && e.facts.familiar === "yes" && leaves((await door!.duties().catch(() => [])).find((d) => (d as { mandateId?: string }).mandateId === duty) as never);
          if (mine) { const done = await Promise.all(h.runs.map((id) => gh(`repos/${repo}/actions/runs/${id}/approve`, "-X", "POST"))); console.log(JSON.stringify({ ...e, started: done.filter(Boolean).length, of: h.runs.length })); }
          if (seen.has(e.key)) continue;
          // Told first, then remembered. Stopped in between, it tells again, and the key makes that one signal.
          if (!mine) console.log(JSON.stringify(e));
          await door?.observe(e);
          seen.add(e.key);
          writeFileSync(`${file}.new`, JSON.stringify([...seen].slice(-5000))); renameSync(`${file}.new`, file);
        }
      } catch (error) { console.error(new Date().toISOString(), repo, error instanceof Error ? error.message : String(error)); }
    }
    if (every) await Bun.sleep(every * 1000);
  } while (every);
  door?.close();
}
