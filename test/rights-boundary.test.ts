// Two mistakes were made again and again, each time in a new place: giving a standing duty more without asking its owner, and
// calling a case settled without checking its record. The compiler now refuses the first (`Mandate` is readonly outside
// `rights.ts`), and this test refuses what would get round it. If it fails, do not add your file to a list: call
// `ownerLeave`/`changeLeave` and the functions of `rights.ts`, or `settledDoubts` with `settlementShown`.
import { expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const source = async (): Promise<{ file: string; text: string }[]> =>
  Promise.all([...new Bun.Glob("src/**/*.{ts,tsx}").scanSync(ROOT)].sort().map(async (file) => ({ file, text: await Bun.file(join(ROOT, file)).text() })));
const RIGHTS = "src/institutions/rights.ts", AUTHORITY = "src/institutions/authority.ts", STATES = "src/domain/workStates.ts";

/** What breaks the rules in one file. Kept apart, so that the rules themselves can be tested on code that breaks them. */
function breaks(file: string, text: string): string[] {
  const out: string[] = [], find = (why: string, re: RegExp) => { for (const m of text.matchAll(re)) out.push(`${file}:${text.slice(0, m.index).split("\n").length} ${why}`); };
  if (file !== RIGHTS) {
    find("makes a leave by a cast", /\bas\s+(?:unknown\s+as\s+|never\s+as\s+)?Leave\b|(?<!\w)<Leave>/g);
    find("makes a duty writable by a cast", /-readonly\s*\[|\bas\s+Writable\b/g);
    find("writes to a duty through any", /\((?:m|mandate|duty)\s+as\s+(?:any|never|unknown)\b/g);
    find("writes to a duty by name", /(?:Object\.assign|Reflect\.set|Object\.defineProperty)\(\s*(?:m|mandate|duty)\b/g);
  }
  if (file !== AUTHORITY && file !== STATES) {
    find("reads the unchecked settlement", /\b(?:caseSettlementState|isCaseSettled)\b/g);
    find("imports all of workStates", /import\s+\*\s+as\s+\w+\s+from\s+["'][^"']*workStates/g);
  }
  return out;
}

test("only rights.ts gives a duty more, and only authority.ts says what is settled", async () => {
  const files = await source();
  expect(files.length).toBeGreaterThan(100);
  expect(files.flatMap(({ file, text }) => breaks(file, text))).toEqual([]);
});

test("the fields that let a duty work, spend and last stay readonly", async () => {
  const text = await Bun.file(join(ROOT, "src/institutions/mandates.ts")).text(), at = text.indexOf("export interface Mandate {"), body = text.slice(at, text.indexOf("\n}\n", at));
  const open = ["terms", "status", "paused", "allowed", "expiresAt", "paid", "morePay"].filter((f) => !new RegExp(`readonly ${f}\\??:`).test(body));
  expect(open).toEqual([]);
});

test("each way round the rules is caught", () => {
  const bad = ["const l = {} as Leave;", "const l = {} as unknown as Leave;", "type W = { -readonly [K in keyof Mandate]: Mandate[K] };", "(m as any).allowed += 5;", "Object.assign(m, { status: 'active' });",
    "if (caseSettlementState(i.manifest, c) === 'settled') n++;", 'import * as w from "../domain/workStates.ts";'];
  for (const line of bad) expect([line, breaks("src/institutions/new.ts", line).length]).toEqual([line, 1]);
  expect(breaks("src/institutions/new.ts", "setToWork(m, ownerLeave(institution, m.terms, actor));")).toEqual([]);
});
