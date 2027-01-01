#!/usr/bin/env bun
/**
 * Tells a standing responsibility when the checks of a release pull request are held, and whether it is a familiar one.
 *
 *   bun run scripts/watch-held.ts --repo OWNER/NAME [--repo ...] --keep FILE [--every 120] [--workbench URL --key FILE [--start DUTY]]
 *
 * GitHub holds the checks of a pull request that a robot opened until a person lets them start. Unanswered, they are marked failed after a month.
 * `familiar` is "yes" only when the release robot opened it from this repository, the commit is still its newest, and all it changes is
 * the project's own version numbers and the text of a changelog. Whatever cannot be read, or is anything else, is "no" and goes to a person. No model is asked.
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
const MANIFEST = /(^|\/)\.?release-please-manifest\.json$/;

interface Bump { readonly from: string; readonly to: string; readonly line: string; readonly at: number; readonly block: Block }
/** What is in sight around a changed line: the table or entry it sits in, and whether that entry is fetched from somewhere else. */
interface Block { table: string | null; outside: boolean }
/** A TOML table header, or the key that opens an entry of `package-lock.json`. */
const TABLE = /^\s*\[+\s*([^\]]+?)\s*\]+\s*(?:#.*)?$|^\s*"([^"]*)"\s*:\s*\{\s*$/;
/** A table's name as TOML reads it: quotes and the spaces around dots change nothing. A dot inside quotes stays in quotes. */
const named = (table: string): string => (table.match(/"[^"]*"|'[^']*'|[^.\s]+/g) ?? []).map((k) => k.replace(/^(["'])([^.]*)\1$/, "$2")).join(".");
/** A lockfile's line saying the entry comes from a registry, a repository or an address. */
const FETCHED = /^\s*source\s*=\s*(?:"(?:registry|sparse|git)\+|\{\s*(?:registry|git|url)\s*=)/;
/** Each version a patch changes, or null when it changes anything besides versions. */
const bumps = (patch: string): Bump[] | null => {
  const out: string[] = [], into: string[] = [], blocks: Block[] = [];
  let block: Block = { table: null, outside: false };
  for (const l of patch.split("\n")) {
    const text = l.slice(1), header = TABLE.exec(text);
    // Nothing is known across the gap between two hunks.
    if (l.startsWith("@@")) block = { table: null, outside: false };
    else if (header) block = { table: header[1] === undefined ? header[2]! : named(header[1]), outside: header[2]?.includes("node_modules/") ?? false };
    if (FETCHED.test(text)) block.outside = true;
    if (l.startsWith("-")) out.push(text);
    if (l.startsWith("+")) { into.push(text); blocks.push(block); }
  }
  const bare = (l: string): string => l.replace(VERSION, "0");
  const count = (l: string): number => [...l.matchAll(VERSION)].length;
  if (!out.length || out.length !== into.length || out.some((l, n) => bare(l) !== bare(into[n]!) || count(l) !== count(into[n]!) || l === into[n])) return null;
  return into.flatMap((line, n) => {
    const before = [...out[n]!.matchAll(VERSION)];
    return [...line.matchAll(VERSION)].flatMap((m, i) => (before[i]![0].trim() === m[0].trim() ? [] : [{ from: before[i]![0].trim(), to: m[0].trim(), line, at: m.index, block: blocks[n]! }]));
  });
};
/** The tables in which a bare `version` is the project's own. */
const PROJECT = new Set(["package", "workspace.package", "project", "tool.poetry"]);
/**
 * Whether this is a place that holds the project's own version. A dependency is named by its key, its table or where it is
 * fetched from, so its version is not one: a third-party bump changes what the checks install. When the table is out of
 * sight, it is not one either.
 */
const own = (filename: string, { line, at, block }: Bump): boolean => {
  if (MANIFEST.test(filename) || /(^|\/)version\.txt$/.test(filename)) return true;
  if (block.outside) return false;
  const before = line.slice(0, at);
  if (filename.endsWith(".json") || filename.endsWith("bun.lock")) return /"version"\s*:\s*"$/.test(before);
  // The version beside a dependency taken from this repository by path.
  if (/\bpath\s*=\s*"/.test(line) && /[{,]\s*version\s*=\s*"$/.test(before)) return true;
  // TOML: the package's own `version`. A lockfile names no such table: there, an entry fetched from elsewhere was refused above.
  return /^\s*version\s*=\s*"$/.test(before) && (filename.endsWith(".lock") || PROJECT.has(block.table ?? ""));
};

/** Why it is not a familiar one, or null when it is. */
export function strange(h: Held): string | null {
  if (h.author !== ROBOT || !h.branch.startsWith("release-please--")) return "the release robot did not open it";
  if (h.from !== h.repo) return "it comes from another copy of the repository";
  if (h.sha !== h.newest) return "it is no longer the newest commit";
  if (!h.files) return "what it changes could not be read";
  if (!h.files.length) return "it changes nothing";
  // GitHub gives at most 300 files. There may be more that were not seen.
  if (h.files.length >= 300) return "it changes too much to be read";
  const changes: { readonly filename: string; readonly bumps: readonly Bump[] }[] = [];
  for (const f of h.files) {
    if (TEXT.test(f.filename) && (f.status === "modified" || f.status === "added")) continue;
    if (!VERSIONED.test(f.filename) || f.status !== "modified") return `it changes ${f.filename}`;
    if (f.patch === undefined) return `the change to ${f.filename} is too large to be read`;
    const found = bumps(f.patch);
    if (!found) return `it changes more than a version in ${f.filename}`;
    changes.push({ filename: f.filename, bumps: found });
  }
  // `v1.2.3` and `1.2.3` are the same version.
  const step = (b: Bump): string => `${b.from.replace(/^v/, "")} ${b.to.replace(/^v/, "")}`;
  // The release manifest says which versions are being released. Any other step is someone else's version.
  const released = new Set(changes.filter((c) => MANIFEST.test(c.filename)).flatMap((c) => c.bumps.map(step)));
  for (const c of changes) {
    if (c.bumps.some((b) => !own(c.filename, b) || !released.has(step(b)))) return `it changes a version that is not the one being released in ${c.filename}`;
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

export interface AdoptionReceipt {
  readonly mandateId: string;
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly approvedDigest: string;
  readonly expiresAt: string;
}
export type AdoptionResult =
  | { readonly adopted: true; readonly receipt: AdoptionReceipt }
  | { readonly adopted: false; readonly reason: string };
const NON_HUMAN_APPROVERS = new Set(["agent", "system", "bot", "github-actions[bot]"]);
const isHumanApprover = (id: unknown): id is string => {
  if (typeof id !== "string" || !id.trim()) return false;
  const v = id.trim().toLowerCase();
  if (NON_HUMAN_APPROVERS.has(v) || v.endsWith("[bot]")) return false;
  if (v.startsWith("agent:") || v.startsWith("expert:") || v.startsWith("system:") || v.startsWith("bot:")) return false;
  return true;
};
/** Verifies that the terms in force leave familiar held checks to watch-held AND carry attributable human approval bound to the expected digest. */
export function evaluateAdoption(
  duty: {
    mandateId?: string;
    status?: string;
    expiresAt?: string;
    approvedBy?: string | null;
    approvedAt?: string | null;
    approvedDigest?: string | null;
    terms?: { watches?: readonly { kind?: string; source?: string; type?: string; when?: string | null }[]; expiresAt?: string };
  } | null | undefined,
  expectedDigest?: string,
): AdoptionResult {
  if (!leaves(duty)) return { adopted: false, reason: "the responsibility is inactive, expired, or still wakes for familiar checks" };
  if (!isHumanApprover(duty!.approvedBy)) return { adopted: false, reason: "missing attributable human approval" };
  if (typeof duty!.approvedDigest !== "string" || !duty!.approvedDigest.trim()) return { adopted: false, reason: "approval is not bound to a terms digest" };
  if (expectedDigest !== undefined && duty!.approvedDigest !== expectedDigest) return { adopted: false, reason: "approved digest does not match expected terms" };
  const expiresAt = duty!.expiresAt ?? duty!.terms?.expiresAt ?? "";
  return {
    adopted: true,
    receipt: {
      mandateId: String(duty!.mandateId ?? ""),
      approvedBy: duty!.approvedBy.trim(),
      approvedAt: typeof duty!.approvedAt === "string" ? duty!.approvedAt : "",
      approvedDigest: duty!.approvedDigest,
      expiresAt,
    },
  };
}
export interface RunMatterOutcome {
  readonly id: string;
  readonly outcome: "settled" | "auto_started" | "unsettled" | "rejected";
  readonly settledBy: string | null;
}
export interface RunBurden {
  readonly heldEvents: number;
  readonly questionsAsked: number;
  readonly familiarAutoStarted: number;
  readonly unfamiliarAsked: number;
}
export interface RollbackRecord {
  readonly withdrawnAt: string;
  readonly previousDigest: string;
  readonly freshEventAskedAgain: boolean;
  readonly autoStartsAfterWithdrawal: number;
}
export interface RunReport {
  readonly workbenchRevision: string;
  readonly recordedAt: string;
  readonly mode: "baseline" | "adopted" | "rolled_back";
  readonly adoptionReceipt: AdoptionReceipt | null;
  readonly burden: RunBurden;
  readonly settlement: {
    readonly matters: readonly RunMatterOutcome[];
    readonly settledCount: number;
    readonly unsettledCount: number;
    readonly settledBy: readonly string[];
  };
  readonly rollback?: RollbackRecord;
}
/** Builds a structured, revision-identified report of burden, human-attributed settlement outcomes, adoption receipt, and rollback state. */
export function buildRunReport(input: {
  readonly workbenchRevision: string;
  readonly recordedAt: string;
  readonly mode: "baseline" | "adopted" | "rolled_back";
  readonly adoptionReceipt: AdoptionReceipt | null;
  readonly burden: RunBurden;
  readonly matters: readonly RunMatterOutcome[];
  readonly rollback?: RollbackRecord;
}): RunReport {
  const settled = input.matters.filter((m) => m.outcome === "settled");
  const unsettledCount = input.matters.filter((m) => m.outcome === "unsettled").length;
  const settledBy = [...new Set(settled.map((m) => m.settledBy).filter((x): x is string => typeof x === "string" && x.length > 0))].sort();
  return {
    workbenchRevision: input.workbenchRevision,
    recordedAt: input.recordedAt,
    mode: input.mode,
    adoptionReceipt: input.adoptionReceipt,
    burden: { ...input.burden },
    settlement: { matters: [...input.matters], settledCount: settled.length, unsettledCount, settledBy },
    ...(input.rollback ? { rollback: { ...input.rollback } } : {}),
  };
}

/** Evaluates recorded human answers against the fixed check before delegating: unanswered items never count as agreement, and conservative escalations never count as delegation disagreements or inflate delegatedAnswered. */
export function recordedAgreement(
  history: readonly { readonly held: Held; readonly humanDecision?: "approve" | "decline" | null }[],
  minAnswered = 10,
): {
  readonly answered: number;
  readonly unanswered: number;
  readonly delegatedAnswered: number;
  readonly agreed: number;
  readonly disagreed: number;
  readonly escalated: number;
  readonly sufficient: boolean;
} {
  let answered = 0, unanswered = 0, delegatedAnswered = 0, agreed = 0, disagreed = 0, escalated = 0;
  for (const row of history) {
    if (row.humanDecision !== "approve" && row.humanDecision !== "decline") {
      unanswered++;
      continue;
    }
    answered++;
    if (strange(row.held) === null) {
      delegatedAnswered++;
      if (row.humanDecision === "approve") agreed++;
      else disagreed++;
    } else {
      escalated++;
    }
  }
  return {
    answered,
    unanswered,
    delegatedAnswered,
    agreed,
    disagreed,
    escalated,
    sufficient: delegatedAnswered >= minAnswered && disagreed === 0,
  };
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
  const repos = all("repo"), file = all("keep")[0], every = Number(all("every")[0] ?? 0), url = all("workbench")[0], key = all("key")[0], duty = all("start")[0], reportFile = all("report")[0], revision = all("revision")[0] ?? process.env.WORKBENCH_REVISION ?? "unknown", door = url && key ? openWorkbench(url, key) : undefined;
  if (!repos.length || !file || (url && !key) || (duty !== undefined && !door)) { console.error("usage: watch-held.ts --repo OWNER/NAME --keep FILE [--every SECONDS] [--workbench URL --key FILE [--start DUTY]] [--report FILE] [--revision REV]"); process.exit(2); }
  const matters: RunMatterOutcome[] = [];
  let heldEvents = 0, questionsAsked = 0, familiarAutoStarted = 0, unfamiliarAsked = 0;
  let lastReceipt: AdoptionReceipt | null = null;
  let mode: RunReport["mode"] = duty ? "adopted" : "baseline";
  let withdrawnAt: string | null = null;
  let freshEventAskedAgain = false;
  let autoStartsAfterWithdrawal = 0;
  do {
    const seen = new Set<string>(existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as string[]) : []);
    for (const repo of repos) {
      try {
        for (const h of await held(repo)) {
          const e = told(h);
          // Asked each time, not once: a permission taken back holds from then on. No answer is no permission.
          const currentDuty = duty ? (await door!.duties().catch(() => [])).find((d) => (d as { mandateId?: string }).mandateId === duty) as never : undefined;
          const adoption = duty ? evaluateAdoption(currentDuty) : { adopted: false as const, reason: "baseline mode" };
          if (adoption.adopted) { lastReceipt = adoption.receipt; mode = "adopted"; }
          else if (lastReceipt && mode === "adopted") { mode = "rolled_back"; withdrawnAt ??= new Date().toISOString(); }
          const mine = !!duty && e.facts.familiar === "yes" && adoption.adopted;
          if (mine) {
            const done = await Promise.all(h.runs.map((id) => gh(`repos/${repo}/actions/runs/${id}/approve`, "-X", "POST")));
            const started = done.filter(Boolean).length;
            console.log(JSON.stringify({ ...e, started, of: h.runs.length }));
            if (mode === "rolled_back") autoStartsAfterWithdrawal += started;
            if (!seen.has(e.key)) {
              heldEvents++; familiarAutoStarted++;
              matters.push({ id: e.key, outcome: started === h.runs.length ? "auto_started" : "unsettled", settledBy: started === h.runs.length ? "watch-held" : null });
            }
          }
          if (seen.has(e.key)) continue;
          // Told first, then remembered. Stopped in between, it tells again, and the key makes that one signal.
          if (!mine) {
            console.log(JSON.stringify(e));
            heldEvents++; questionsAsked++;
            if (e.facts.familiar === "no") unfamiliarAsked++;
            if (mode === "rolled_back") freshEventAskedAgain = true;
            matters.push({ id: e.key, outcome: "unsettled", settledBy: null });
          }
          await door?.observe(e);
          seen.add(e.key);
          writeFileSync(`${file}.new`, JSON.stringify([...seen].slice(-5000))); renameSync(`${file}.new`, file);
          if (reportFile) {
            const report = buildRunReport({
              workbenchRevision: revision,
              recordedAt: new Date().toISOString(),
              mode,
              adoptionReceipt: lastReceipt,
              burden: { heldEvents, questionsAsked, familiarAutoStarted, unfamiliarAsked },
              matters,
              ...(mode === "rolled_back" && withdrawnAt && lastReceipt ? { rollback: { withdrawnAt, previousDigest: lastReceipt.approvedDigest, freshEventAskedAgain, autoStartsAfterWithdrawal } } : {}),
            });
            writeFileSync(`${reportFile}.new`, JSON.stringify(report, null, 2));
            renameSync(`${reportFile}.new`, reportFile);
          }
        }
      } catch (error) { console.error(new Date().toISOString(), repo, error instanceof Error ? error.message : String(error)); }
    }
    if (every) await Bun.sleep(every * 1000);
  } while (every);
  if (reportFile) {
    const report = buildRunReport({
      workbenchRevision: revision,
      recordedAt: new Date().toISOString(),
      mode,
      adoptionReceipt: lastReceipt,
      burden: { heldEvents, questionsAsked, familiarAutoStarted, unfamiliarAsked },
      matters,
      ...(mode === "rolled_back" && withdrawnAt && lastReceipt ? { rollback: { withdrawnAt, previousDigest: lastReceipt.approvedDigest, freshEventAskedAgain, autoStartsAfterWithdrawal } } : {}),
    });
    writeFileSync(`${reportFile}.new`, JSON.stringify(report, null, 2));
    renameSync(`${reportFile}.new`, reportFile);
  }
  door?.close();
}
