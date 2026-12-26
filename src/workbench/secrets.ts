// Takes what looks like a secret out of text before it is kept or handed on: a typed command, or a record that leaves.
// It goes by look, so it hides too much rather than too little, and it reads the text once, however long that is.
import { homedir } from "node:os";
import { redact } from "./gitOps.ts";

const OUT = "[hidden]";
/** Words that are secrets by their name. `auth` counts only as a word of its own: “author” and “authority” are not secrets, and a number of tokens is not one either. */
const SECRET = /secret|passw(?:or)?d|passphrase|api[_-]?key|access[_-]?key|private[_-]?key|credential|bearer|token(?!s\b|s[_-]|iz|is)|(?:^|[_-])auth(?:$|[_-])/i;
const SHAPES: readonly (readonly [RegExp, string | ((...found: string[]) => string)])[] = [
  [/\b(authorization|proxy-authorization|x-api-key|cookie)(\\?["']?\s{0,8}[:=]\s{0,8})(?:'[^'\n]*'|"[^"\n]*"|["']?[^"'\n]+)/gi, `$1$2${OUT}`],
  [/\b(bearer|basic)\s{1,8}[\w.~+/=-]{6,}/gi, `$1 ${OUT}`],
  [/(\s(?:-u|--user|--userpwd)[\s=]{0,8})(?:"([^":\n]{1,200}):(?:[^"\\\n]|\\.)*"|'([^':\n]{1,200}):[^'\n]*'|([^\s:"']{1,200}):\S+)/g, (_all, flag, a, b, c) => (a ? `${flag}"${a}:${OUT}"` : b ? `${flag}'${b}:${OUT}'` : `${flag}${c}:${OUT}`)],
  [/((?:^|[\s;&|])(?:mysql|mysqldump|mariadb)\b[^;&|\n]{0,400}?\s-p)\S+/g, `$1${OUT}`],
  [/\b(?:gh[pousr]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{12,}|sk-[\w-]{12,}|xox[abprs]-[\w-]{8,}|npm_\w{16,}|AKIA[0-9A-Z]{12,}|AIza[\w-]{20,})/g, OUT],
  // A run of such letters is looked at from its start only, however often it holds the three that begin one.
  [/(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]*/g, OUT],
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@:]*:[^\s/@]*@/gi, "$1"],
];
const NAME = /[\w-]+/g, NEXT = /\\?["']?\s*[=:]{1,2}\s*/y, SPACE = /\s+(?!-)/y;
const VALUE = /\\"[^"\\]*\\"|"(?:[^"\\]|\\.)*"|'[^']*'|["']?[^\s;&|]+/y;
/** `name = value`, `"name": value` and `--name value`, where the name says that it is a secret. Each place is looked at once. */
function assignments(text: string): string {
  let out = "", from = 0;
  NAME.lastIndex = 0;
  for (let m = NAME.exec(text); m; m = NAME.exec(text)) {
    if (!SECRET.test(m[0])) continue;
    let at = NAME.lastIndex;
    NEXT.lastIndex = at;
    if (NEXT.test(text)) at = NEXT.lastIndex;
    else { SPACE.lastIndex = at; if (!m[0].startsWith("-") || !SPACE.test(text)) continue; at = SPACE.lastIndex; }
    VALUE.lastIndex = at;
    if (!VALUE.test(text)) continue;
    out += text.slice(from, at) + OUT; from = NAME.lastIndex = VALUE.lastIndex;
  }
  return out + text.slice(from);
}
export const masked = (text: string): string => assignments(SHAPES.reduce((s, [what, put]) => s.replace(what, put as string), text));
/** The same for everything inside a value. */
export const maskedThrough = <T>(v: T, one: (text: string) => string = masked): T =>
  (typeof v === "string" ? one(v) : Array.isArray(v) ? v.map((x) => maskedThrough(x, one)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskedThrough(x, one)])) : v) as T;
/** For what leaves this computer: also without anything a web address carries besides where it points. */
export const maskedForOthers = (text: string): string => redact(masked(text));
/** Where this person keeps their files is nobody else's business either. */
export const homeless = (text: string): string => { const home = homedir(); return home.length > 1 ? text.replaceAll(home, "~") : text; };
