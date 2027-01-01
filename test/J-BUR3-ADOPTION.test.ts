// BUR-3, one whole transition through the real server and the real `scripts/watch-held.ts` (GitHub is stood in for by a `gh` on PATH).
// "May these held checks start?" is answered by a person every time; after recorded agreement a proposal to leave the familiar ones
// to the fixed check waits for that person; adopted, they start with no person and no model; an unfamiliar one still asks; taken
// back, a fresh familiar one asks again.
import { expect, test } from "bun:test";
import { createClient } from "@godspeedai/cognate-client";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordedAgreement, type Held } from "../scripts/watch-held.ts";
import { caseThread } from "../src/institutions/store.ts";
import type { InstitutionCase } from "../src/institutions/types.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";
import { holds } from "./institution-fixtures.ts";
import { crew, decide, give, go, items, loop, mandateOf, office, start, type Any } from "./standing-helpers.ts";

const REPO = "example/one";
const release = (n: number, strange = false): Held => ({
  repo: REPO, number: n, author: "github-actions[bot]", from: REPO, branch: "release-please--branches--main", sha: `sha${n}`, newest: `sha${n}`, runs: [100 + n], link: `https://github.com/${REPO}/pull/${n}`,
  files: strange
    ? [{ filename: ".github/workflows/release.yml", status: "modified", patch: "-old\n+new" }]
    : [{ filename: "package.json", status: "modified", patch: '-  "version": "0.5.1",\n+  "version": "0.5.2",' }, { filename: ".release-please-manifest.json", status: "modified", patch: '-  ".": "0.5.1"\n+  ".": "0.5.2"' }],
});

/** Answers the three reads `watch-held.ts` makes from one file, and writes down every run it is asked to start. */
const FAKE_GH = `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const path = process.argv.find((a) => a.startsWith("repos/")), h = JSON.parse(readFileSync(process.env.FAKE_HELD, "utf8"));
if (path.endsWith("/approve")) appendFileSync(process.env.FAKE_STARTED, path.split("/").at(-2) + "\\n");
else console.log(JSON.stringify(path.includes("/actions/runs?") ? { workflow_runs: h.runs.map((id) => ({ id, head_sha: h.sha, head_branch: h.branch })) }
  : path.includes("/pulls?") ? [{ number: h.number, user: { login: h.author }, html_url: h.link, base: { sha: "base" }, head: { sha: h.sha, ref: h.branch, repo: { full_name: h.from } } }]
  : { files: h.files }));
`;

async function sensor(app: ExpertTestApp) {
  const bin = join(app.home, "fake-gh"), held = join(app.home, "held.json"), started = join(app.home, "started"), keep = join(app.home, "seen.json"), key = join(app.home, "key");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), FAKE_GH); chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(key, await devToken(LOCAL_OPERATOR), { mode: 0o600 });
  return {
    started: (): string[] => (existsSync(started) ? readFileSync(started, "utf8").split("\n").filter(Boolean) : []),
    /** One round of the real script, with one release pull request whose checks are held. */
    async round(h: Held, duty: string): Promise<void> {
      writeFileSync(held, JSON.stringify(h));
      const p = Bun.spawn([process.execPath, "run", join(import.meta.dir, "..", "scripts", "watch-held.ts"), "--repo", REPO, "--keep", keep, "--workbench", app.app.url, "--key", key, "--start", duty],
        { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_HELD: held, FAKE_STARTED: started }, stdout: "pipe", stderr: "pipe" });
      const err = await new Response(p.stderr).text();
      expect({ exit: await p.exited, err }).toEqual({ exit: 0, err: "" });
    },
  };
}

test("BUR-3: a person's recorded answers lead to an adopted fixed check, measured, escalating the unfamiliar, and reversible", async () => {
  let proposal: Any | undefined;
  const t = crew(() => {
    const p = proposal; proposal = undefined;
    return p ? { proposal: p } : {};
  });
  await withExpertApp(t.responder, async (app) => {
    await t.attach(app);
    const id = await start(app, "Releases", office("releases"), [holds("Clerk", "expert", "Reader", "Look at it"), holds("Manager", "person", "Mara", "", "operator")]);
    const duty = await give(app, id, { title: "Held checks", watches: [{ kind: "event", source: "github", type: "checks.held" }], facts: {}, limits: { open: 5, perDay: 50, tokens: 100_000, payment: 0 } });
    const gh = await sensor(app), l = loop(app);
    const cases = async (): Promise<Any[]> => ((await go(app, "institution.read", { institutionId: id })).cases as Any[]).filter((c) => c.origin?.id === duty);
    const until = async <T>(what: string, fn: () => Promise<T | undefined>): Promise<T> => {
      for (let n = 0; n < 200; n++) { const got = await fn(); if (got !== undefined) return got; await l.turn(); await Bun.sleep(50); }
      throw new Error(`never: ${what}`);
    };
    const settleOf = (c: Any) => c.steps.find((s: Any) => s.interaction === "settle");
    const asked = (request: number) => until(`a person is asked about ${request}`, async () => (await cases()).find((c) => c.facts.request === request && settleOf(c)?.status === "waiting"));
    const answerIt = async (request: number): Promise<void> => {
      const c = await asked(request);
      await decide(app, { institutionId: id, caseId: c.caseId, interaction: "settle", decision: "done", note: "Let the checks start" });
    };
    /** Read from the records: questions a person answered, and steps a model worked, on the cases of these held events. */
    const cost = async (requests: readonly number[]) => {
      const mine = (await cases()).filter((c) => requests.includes(c.facts.request as number));
      const records = await Promise.all(mine.map(async (c) => (await l.institutions.read<InstitutionCase>("local", caseThread(c.caseId))).record!));
      return {
        events: requests.length, cases: mine.length,
        humanAnswers: records.filter((c) => c.steps.settle!.status === "done" && c.steps.settle!.by !== undefined).length,
        modelSteps: mine.filter((c) => c.steps.find((s: Any) => s.interaction === "look").status === "done").length,
      };
    };

    // Baseline: the terms wake for every held check. The person answers each.
    const familiar = Array.from({ length: 10 }, (_, n) => n + 1);
    for (const n of familiar) { await gh.round(release(n), duty); await answerIt(n); }
    const before = await cost(familiar);
    expect(before).toEqual({ events: 10, cases: 10, humanAnswers: 10, modelSteps: 10 });
    expect(gh.started()).toEqual([]);

    // Enough recorded agreement, counted from the answers on record (an unanswered case counts for nothing).
    const agreement = recordedAgreement((await cases()).map((c) => ({ held: release(c.facts.request as number), humanDecision: settleOf(c).status === "done" ? "approve" as const : null })), 10);
    expect([agreement.answered, agreement.delegatedAnswered, agreement.agreed, agreement.disagreed, agreement.sufficient]).toEqual([10, 10, 10, 0, true]);

    // The proposal: an Expert on the next case returns it, citing the recorded cases. It waits for a person and changes nothing yet.
    proposal = {
      kind: "routine.change", target: duty, reason: "A person let every one of ten familiar held checks start", shows: "familiar = yes",
      evidence: (await cases()).map((c) => c.caseId),
      terms: { watches: [{ kind: "event", source: "github", type: "checks.held", when: "familiar = no" }] },
    };
    await gh.round(release(11), duty);
    const change = await until("the proposal appears", async () => ((await go(app, "change.list", {})).changes as Any[]).find((c) => c.kind === "routine.change"));
    expect(change).toMatchObject({ status: "waiting", kind: "routine.change" });
    await answerIt(11);
    expect((await mandateOf(app, duty)).terms.watches[0].when ?? null).toBeNull();

    // An unauthorized person is refused, by the role check and over the network; nothing changes.
    const hal = { actor: { id: "hal", kind: "user" as const }, tenant: "local" };
    await expect(l.institutions.command("change.answer", { changeId: change.id, choice: "approve", expectedDigest: change.digest }, hal as never)).rejects.toThrow("not authorized");
    const halClient = createClient({ service: createRemoteRuntimeService(connectTransport(app.app.url), () => devToken(hal)), caller: hal });
    try { await expect(halClient.invoke("change.answer", { changeId: change.id, choice: "approve", expectedDigest: change.digest } as never)).rejects.toThrow("denied"); }
    finally { await halClient.close(); }
    expect((await mandateOf(app, duty)).terms.watches[0].when ?? null).toBeNull();

    // Governed adoption by the person who holds the role.
    const item = (await items(app)).find((i) => i.id === `change:${change.id}`)!;
    await go(app, "institution.answer", { item: item.id, choice: "approve", expectedDigest: item.digest });
    expect(((await go(app, "change.list", {})).changes as Any[]).find((c) => c.id === change.id)!.status).toBe("applied");
    expect((await mandateOf(app, duty)).terms.watches[0].when).toBe("familiar = no");

    // After: familiar ones start by the fixed check, with no case, no person and no model.
    const later = [12, 13, 14, 15, 16], callsBefore = app.providerCalls.length, casesBefore = (await cases()).length;
    for (const n of later) await gh.round(release(n), duty);
    await l.turn();
    const after = await cost(later);
    expect(after).toEqual({ events: 5, cases: 0, humanAnswers: 0, modelSteps: 0 });
    expect([(await cases()).length, app.providerCalls.length]).toEqual([casesBefore, callsBefore]);
    expect(gh.started()).toEqual(later.map((n) => String(100 + n)));
    // Cost before and after, human answers per held event.
    expect([before.humanAnswers / before.events, after.humanAnswers / after.events]).toEqual([1, 0]);

    // An unfamiliar one still goes to the person, and nothing is started for it.
    await gh.round(release(20, true), duty);
    expect((await asked(20)).facts.familiar).toBe("no");
    expect(gh.started()).not.toContain("120");
    await answerIt(20);

    // Withdrawal, then a fresh familiar event goes to the person again.
    await go(app, "mandate.manage", { mandateId: duty, action: "revise", terms: { watches: [{ kind: "event", source: "github", type: "checks.held", when: null }] }, why: "Ask me again" });
    const startedBefore = gh.started();
    await gh.round(release(21), duty);
    expect((await asked(21)).facts.familiar).toBe("yes");
    expect(gh.started()).toEqual(startedBefore);
    await answerIt(21);
    expect(await cost([21])).toEqual({ events: 1, cases: 1, humanAnswers: 1, modelSteps: 1 });
  });
}, 300_000);
