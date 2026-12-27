// The check for held release checks: a yes only for what a release always does, and a person for everything else.
import { expect, test } from "bun:test";
import { leaves, strange, told, type Changed, type Held } from "../scripts/watch-held.ts";

const file = (filename: string, patch: string | undefined, status = "modified"): Changed => ({ filename, status, ...(patch === undefined ? {} : { patch }) });
const version = (name: string): Changed => file(name, '@@ -1,3 +1,3 @@\n {\n-  "version": "1.2.3",\n+  "version": "1.3.0",\n }');
const held = (over: Partial<Held> = {}): Held => ({ repo: "o/r", number: 7, author: "github-actions[bot]", from: "o/r", branch: "release-please--branches--main", sha: "a1", newest: "a1", files: [file("CHANGELOG.md", "+## 1.3.0\n+* anything"), version("package.json")], runs: [1, 2], link: "https://example.test/7", ...over });

test("versions and the changelog are familiar", () => {
  expect(strange(held())).toBeNull();
  expect(strange(held({ files: [file("Cargo.lock", '@@\n name = "a"\n-version = "0.9.0"\n+version = "0.10.0"\n@@\n name = "b"\n-version = "0.9.0"\n+version = "0.10.0"'), file(".github/release-please-manifest.json", '-{".":"0.1.0"}\n+{".":"0.1.1"}')] }))).toBeNull();
  expect(told(held()).facts).toMatchObject({ familiar: "yes", request: 7, runs: 2 });
});
test("anything else goes to a person, and says why", () => {
  const cases: [string, Partial<Held>][] = [
    ["did not open it", { author: "somebody" }], ["did not open it", { branch: "fix/x" }], ["another copy", { from: "x/r" }], ["no longer the newest", { newest: "b2" }],
    ["could not be read", { files: null }], ["changes nothing", { files: [] }], ["too much", { files: Array.from({ length: 300 }, (_, n) => version(`p${n}/package.json`)) }],
    ["changes .github/workflows/ci.yml", { files: [version("package.json"), file(".github/workflows/ci.yml", '-  version: "1.2.3"\n+  version: "1.3.0"')] }],
    ["changes scripts/build.sh", { files: [file("scripts/build.sh", "-1.0.0\n+1.0.1")] }],
    ["changes package.json", { files: [file("package.json", '+{"version":"1.0.0"}', "added")] }],
    ["too large to be read", { files: [file("Cargo.lock", undefined)] }],
    // A version, and with it a script that would run in the checks.
    ["more than a version", { files: [file("package.json", '-  "version": "1.2.3",\n+  "version": "1.3.0",\n+  "postinstall": "x",')] }],
    ["more than a version", { files: [file("package.json", '-  "test": "a 1.2.3"\n+  "test": "b 1.3.0"')] }],
    // Another package, a wider range or another source under the same name.
    ["more than a version", { files: [file("package.json", '-  "left": "^1.2.3"\n+  "left": "^2.0.0"')] }],
    ["more than a version", { files: [file("package.json", '-  "left": "https://a.test/left-1.2.3.tgz"\n+  "left": "https://a.test/left-9.9.9.tgz"')] }],
    ["more than a version", { files: [file("package.json", '-  "a": "1.2.3"\n+  "a": "1.2.3"')] }],
  ];
  for (const [why, over] of cases) { expect(strange(held(over)), why).toContain(why); expect(told(held(over)).facts.familiar).toBe("no"); }
});
test("nothing is started unless the terms in force leave familiar ones to the check", () => {
  const expiresAt = "2999-01-01T00:00:00Z", watch = (when: string | null) => [{ kind: "event", type: "checks.held", when }];
  expect(leaves({ status: "active", terms: { expiresAt, watches: watch("familiar = no") } })).toBe(true);
  for (const d of [null, undefined, {}, { status: "paused", terms: { expiresAt, watches: watch("familiar = no") } }, { status: "active", terms: { expiresAt: "2020-01-01T00:00:00Z", watches: watch("familiar = no") } }, { status: "active", terms: { watches: watch("familiar = no") } }, { status: "active", terms: { expiresAt, watches: watch("familiar = yes") } }, { status: "active", terms: { expiresAt, watches: watch("familiar != no") } }, { status: "active", terms: { expiresAt, watches: watch(null) } }]) expect(leaves(d as never)).toBe(false);
});
