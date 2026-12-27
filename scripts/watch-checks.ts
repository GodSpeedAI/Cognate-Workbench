#!/usr/bin/env bun
/**
 * Tells a standing responsibility when a check on GitHub fails, and whether this failure says anything new.
 *
 *   bun run scripts/watch-checks.ts --repo OWNER/NAME [--repo ...] --since 2026-12-27T00:00:00Z --keep FILE [--every 120] [--workbench URL --key FILE]
 *
 * One line of JSON for each failed run: `{source, type, key, facts}`, as `mandate.observe` takes it. `news` is "no" only when every
 * failed job was already failing in this workflow on this branch since it last passed, and none of them wrote an error line that was
 * not there before. A log that is gone, or says nothing, is news: nothing is kept from a person for want of a record. No model is asked,
 * and of a log only digests are kept.
 *
 * A run for a pull request in which no job ever started says one thing only: nobody let it start. All workflows of that branch say it at
 * once, so it is told once for the branch until something on it runs again.
 */
import { createHash } from "node:crypto";
import { openWorkbench } from "./workbench-door.ts";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export interface Run { readonly id: number; readonly name: string; readonly head_branch: string; readonly conclusion: string | null; readonly created_at: string; readonly run_attempt: number; readonly event?: string; readonly html_url?: string; readonly head_repository?: { readonly full_name: string } | null }
/** What one failed job wrote: digests of its error lines, or null when that cannot be known. */
export type Said = Readonly<Record<string, readonly string[] | null>>;
export interface Open { readonly jobs: readonly string[]; readonly lines: readonly string[]; readonly runs: number; readonly first: number }
export type News = "yes" | "no";
/** What a run says in which no job ever started. */
export const NEVER_STARTED: Said = { "no job started": ["never started"] };

/**
 * Any line that speaks of something gone wrong, in whatever words the tool uses. Wide on purpose: a line too many makes a repeated failure
 * news once more, while a line too few would hide a new one (Go says `--- FAIL:`, linters only `error`).
 */
const ERROR = /err(or|ors|ored)?\b|fail|panic|fatal|exception|denied|refused|not (found|ok|allowed)|cannot|could ?n[o']t|unable|missing|mismatch|invalid|unexpected|expected|undefined|unresolved|timed? ?out|violat|vulnerab|assert|warn|killed|abort|✗|✘|×|❌|^E  /i;
/** A job that only repeats what other jobs said. */
const ECHO = /^(Evaluate required jobs|Require every verify job to pass)$/;

/** The error lines of a log without what differs from run to run: times, colours, digests, folders of one run, counts. A number inside a word stays (`E0308`). */
export function errorLines(log: string): string[] {
  const kept = new Set<string>();
  for (const raw of log.split(/\r?\n/)) {
    const line = raw.replace(/^\ufeff?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\x1b\[[\d;]*m/g, "");
    if (!ERROR.test(line) || /Process completed with exit code/.test(line)) continue;
    const plain = line.replace(/\/tmp\/\S+/g, "/tmp").replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,64}\b/gi, "#").replace(/(?<![A-Za-z_\d])\d+(?:\.\d+)?(?:ms|s|m)?(?![A-Za-z_\d])/g, "0").replace(/\s+/g, " ").trim().slice(0, 300);
    if (plain) kept.add(createHash("sha256").update(plain).digest("hex").slice(0, 16));
  }
  return [...kept].sort();
}

export function news(open: Open | undefined, said: Said): News {
  const jobs = Object.keys(said);
  if (!open || !jobs.length) return "yes";
  for (const job of jobs) {
    const lines = said[job];
    if (!open.jobs.includes(job) || !lines?.length || lines.some((l) => !open.lines.includes(l))) return "yes";
  }
  return "no";
}
export const added = (open: Open | undefined, run: Run, said: Said): Open => ({
  jobs: [...new Set([...(open?.jobs ?? []), ...Object.keys(said)])], lines: [...new Set([...(open?.lines ?? []), ...Object.values(said).flatMap((l) => l ?? [])])], runs: (open?.runs ?? 0) + 1, first: open?.first ?? run.id,
});

export interface Github { runs(repo: string, since: string): Promise<Run[]>; said(repo: string, run: Run): Promise<Said> }
async function gh(path: string): Promise<string | null> {
  const p = Bun.spawn(["gh", "api", "--allow-escape-sequences", path], { stdout: "pipe", stderr: "ignore", timeout: 90_000 });
  const text = await new Response(p.stdout).text();
  return (await p.exited) === 0 ? text : null;
}
export const github: Github = {
  async runs(repo, since) {
    // GitHub gives at most 1,000 for one question, newest first. For older ones it is asked again up to the oldest it gave.
    const all = new Map<string, Run>();
    for (let until = ""; ; ) {
      const before = all.size;
      let last: Run | undefined, full = true;
      for (let page = 1; page <= 10 && full; page++) {
        const got = await gh(`repos/${repo}/actions/runs?per_page=100&page=${page}&created=${encodeURIComponent(until ? `${since}..${until}` : `>=${since}`)}`);
        if (got === null) throw new Error(`GitHub did not answer for ${repo}`);
        const part = (JSON.parse(got) as { workflow_runs: Run[] }).workflow_runs;
        for (const r of part) all.set(tried(r), r);
        last = part.at(-1) ?? last;
        full = part.length === 100;
      }
      if (!full || !last || all.size === before) return [...all.values()];
      until = last.created_at;
    }
  },
  async said(repo, run) {
    const every: { id: number; name: string; conclusion: string; steps?: { name: string; conclusion: string }[] }[] = [];
    for (let page = 1, full = true; full; page++) {
      const got = await gh(`repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`);
      if (got === null) return { "": null };
      const part = (JSON.parse(got) as { jobs: typeof every }).jobs;
      every.push(...part); full = part.length === 100;
    }
    if (!every.length && run.event === "pull_request") return NEVER_STARTED;
    const jobs = every.filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out");
    if (!jobs.length) return { "": null };
    const own = jobs.filter((j) => !j.steps?.some((s) => s.conclusion === "failure" && ECHO.test(s.name)));
    return Object.fromEntries(await Promise.all((own.length ? own : jobs).map(async (j) => { const log = await gh(`repos/${repo}/actions/jobs/${j.id}/logs`); return [j.name, log === null ? null : errorLines(log)]; })));
  },
};

interface Kept { readonly open: Record<string, Open>; readonly seen: string[] }
/** A run that is tried again keeps its number, so what was seen is the try. */
const tried = (r: Run): string => `${r.id}.${r.run_attempt}`;
export interface Event { readonly source: string; readonly type: string; readonly key: string; readonly facts: Readonly<Record<string, string | number>> }
/** Goes through finished runs in order of time. A try it has seen is not looked at again, so it can be stopped and started. */
export async function look(kept: Kept, repo: string, runs: readonly Run[], from: Pick<Github, "said">): Promise<{ readonly kept: Kept; readonly events: Event[] }> {
  const open = { ...kept.open }, seen = new Set(kept.seen), events: Event[] = [];
  for (const run of [...runs].filter((r) => r.conclusion && !seen.has(tried(r))).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id)) {
    // A copy of the repository may have a branch of the same name. What fails there says nothing about this one.
    const from_ = run.head_repository?.full_name, branch = `${from_ && from_ !== repo ? `${repo} from ${from_}` : repo} ${run.head_branch}`;
    let where = `${branch} ${run.name}`;
    if (run.conclusion === "success") { delete open[where]; delete open[branch]; }
    else if (run.conclusion === "failure" || run.conclusion === "timed_out") {
      const said = await from.said(repo, run);
      if (said === NEVER_STARTED) where = branch; else delete open[branch];
      const before = open[where];
      events.push({ source: "github", type: "check.failed", key: `${repo}/${run.id}${run.run_attempt > 1 ? `/${run.run_attempt}` : ""}`, facts: { news: news(before, said), repository: repo, workflow: run.name.slice(0, 200), branch: run.head_branch.slice(0, 200), jobs: Object.keys(said).filter(Boolean).slice(0, 5).join(", ").slice(0, 200) || "not known", since: before ? before.runs : 0, link: run.html_url ?? `https://github.com/${repo}/actions/runs/${run.id}` } });
      open[where] = added(before, run, said);
    }
    seen.add(tried(run));
  }
  return { kept: { open, seen: [...seen] }, events };
}

if (import.meta.main) {
  const all = (name: string): string[] => process.argv.flatMap((a, n) => (a === `--${name}` ? [process.argv[n + 1] ?? ""] : []));
  const repos = all("repo"), since = all("since")[0], file = all("keep")[0], every = Number(all("every")[0] ?? 0), url = all("workbench")[0], key = all("key")[0], door = url && key ? openWorkbench(url, key) : undefined;
  if (!repos.length || !since || !file || (url && !key)) { console.error("usage: watch-checks.ts --repo OWNER/NAME --since TIME --keep FILE [--every SECONDS] [--workbench URL --key FILE]"); process.exit(2); }
  do {
    let kept: Kept = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { open: {}, seen: [] };
    for (const repo of repos) {
      try {
        const got = await look(kept, repo, await github.runs(repo, since), github);
        // Told first, then remembered. Stopped in between, it tells again, and the key makes that one signal.
        for (const e of got.events) { console.log(JSON.stringify(e)); await door?.observe(e); }
        kept = got.kept;
        writeFileSync(`${file}.new`, JSON.stringify(kept)); renameSync(`${file}.new`, file);
      } catch (error) { console.error(new Date().toISOString(), repo, error instanceof Error ? error.message : String(error)); }
    }
    if (every) await Bun.sleep(every * 1000);
  } while (every);
  door?.close();
}
