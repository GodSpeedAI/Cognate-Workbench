// Whether cited cases bear on the concern a proposal actually claims (MAND-7): the same fact, the same value
// and the same direction. The records are matched to the proposal's comparison elsewhere; this matches that
// comparison to the proposal's own words. Where the words cannot be read as agreeing, the answer is no.
import type { Condition } from "./conditions.ts";

const CASE_WORDS: Record<string, string> = {
  case_tokens: "tokens?|budgets?|costs?|spends?|spending|usages?",
  case_late: "late|slow(?:er|ly)?|delays?|delayed|deadlines?|times?|timing|slas?|overdue|timeouts?",
  case_failed: "fails?|failed|failures?|errors?|retr(?:y|ies|ied)|broken|checks?|steps?",
  case_status: "status(?:es)?|stops?|stopped|fails?|failed|close[ds]?|done",
};
const YES = new Set(["yes", "true"]), NO = new Set(["no", "false"]);
const NEGATED_BEFORE = /\b(?:no|not|never|without|none|missing|lack(?:s|ed|ing)?(?: of)?|absent|isn'?t|aren'?t|wasn'?t|weren'?t|free of|on)\W+(?:\w+\W+){0,2}$/;
const UP = /\b(?:high(?:er)?|over|above|more|exceed\w*|too (?:much|many)|large|big|expensive|dear|rising|grow\w*|long(?:er)?)\b/;
const DOWN = /\b(?:low(?:er)?|under|below|less|fewer|short(?:age|er)?|too (?:little|few)|small|cheaper|falling|drop\w*|scarce)\b/;
/** A limit that is claimed in words: "above 100", "more than 5", "at least 80%", "100 or more". What counts something else, as in "over 3 cases", is none. */
const NUMBER = "(?:[$€£]|[a-z]{3} )?(\\d+(?:[.,]\\d+)*)(?![\\w.,]*\\d)(?!\\w)", OTHER = "(?!\\s*(?:cases?|times?|seconds?|minutes?|hours?|days?|weeks?|months?|years?|teams?|people|persons?|thousand|million|billion|\\d))";
const LIMIT = `(?:(?:over|above|under|below|at least|at most|exceed\\w*|(?:more|less|fewer|higher|lower|greater|larger|smaller|cheaper|longer|shorter) than|beyond|past|passed)\\s+|[<>]=?\\s*)${NUMBER}${OTHER}|${NUMBER}\\s+or\\s+(?:more|less|fewer|higher|lower|above|below|over|under)`;
/** 1,000 and 1000 are the same number. A comma before one or two last digits is a decimal one. */
const amount = (s: string): number => Number(/,\d{1,2}$/.test(s) ? s.replaceAll(".", "").replace(",", ".") : s.replaceAll(",", ""));
const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const whole = (body: string): RegExp => new RegExp(`(?<![a-z0-9_])(?:${body})(?![a-z0-9_])`, "g");

/**
 * `reason` is why it is proposed, `claim` what else it calls itself (title, direction, purpose), `all` every word of its terms.
 * Null: the comparison bears on what is claimed. Otherwise: why not.
 */
export function offConcern(c: Condition, reason: string, claim: string, all: string): string | null {
  const fact = c.fact.toLowerCase(), value = c.value.toLowerCase(), own = fact.startsWith("case_");
  const name = own ? CASE_WORDS[fact] : `${escaped(fact)}(?:y|ies|s|es|ed|ing|er|ers)?`;
  const why = reason.toLowerCase(), said = `${why} . ${claim.toLowerCase()}`, everything = `${said} ${all.toLowerCase()}`;
  const valueNamed = value !== "" && whole(escaped(value)).test(everything);
  if (name && !whole(name).test(everything) && !(own && valueNamed)) return "it does not support the proposed concern, which never speaks of it";
  const equality = c.op === "=" || c.op === "!=";
  if (equality && (YES.has(value) || NO.has(value))) {
    // Yes or no: what is claimed is that the thing is there, or that it is not. Why it is proposed decides, where it names it.
    const where = whole(name ?? escaped(fact)).test(why) ? why : said;
    const mentions = [...where.matchAll(whole(name ?? escaped(fact)))];
    if (!mentions.length) return "it does not support the proposed concern, which does not say whether this is so";
    const claimed = mentions.map((m) => !(NEGATED_BEFORE.test(where.slice(0, m.index)) || /^[- ]?(?:free|less)\b/.test(where.slice(m.index + m[0].length))));
    const shown = YES.has(value) === (c.op === "=");
    return claimed.every((x) => x === shown) ? null : "it does not support the proposed concern, which claims the opposite";
  }
  if (equality) return own || valueNamed ? null : "it does not support the proposed concern, which never names that value";
  // Records above 5 say nothing about a concern that speaks of above 100.
  // Only what is said of this very fact counts, a few words after it is named.
  const limits = [...said.matchAll(new RegExp(`(?<![a-z0-9_])(?:${name ?? escaped(fact)})(?:\\s+[a-z']+){0,4}?\\s*${LIMIT}`, "g"))].map((m) => amount(m[1] ?? m[2]!));
  if (limits.length && Number.isFinite(Number(c.value)) && limits.some((n) => n !== Number(c.value))) return "it does not support the proposed concern, which claims another limit";
  const up = c.op === ">" || c.op === ">=";
  return (up ? DOWN : UP).test(said) && !(up ? UP : DOWN).test(said) ? "it does not support the proposed concern, which claims the other direction" : null;
}
