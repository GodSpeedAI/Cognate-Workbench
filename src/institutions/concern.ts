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
/** What counts or dates something, as in "3 cases" or "on 2026-12-01": it is no limit. */
const COUNTED = /\b\d+(?: or (?:more|less|fewer))?(?: of \d+)? (?:cases?|times?|occurrences?|records?|teams?|people|persons?)\b|\b\d{4}-\d{2}-\d{2}\b/g;
const LASTED = /\b\d+(?: or (?:more|less|fewer))? (?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b/g;
const ABOUT_TIME = /(?:^|_)(?:time|uptime|delay|late|latency|age|duration|wait|second|minute|hour|day|week|month|year)s?(?:_|$)/;
const TIMES: Readonly<Record<string, number>> = { thousand: 1e3, million: 1e6, billion: 1e9 };
/** The numbers a text gives, each in every way it can be read: "1.000" is one, and a thousand. */
function numbersIn(text: string): number[] {
  return [...text.matchAll(/(?<![\w.,])(\d{1,3}(?: \d{3})+|\d+(?:[.,]\d+)*)(?![\d])(?: (thousand|million|billion)\b)?/g)].flatMap(([, n, times]) =>
    [n!.replace(/[ ,]/g, ""), n!.replace(/[ .]/g, "").replace(",", ".")].map((x) => Number(x) * (TIMES[times ?? ""] ?? 1)));
}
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
  // Records above 5 say nothing about a concern that speaks of above 100. What a sentence means is not guessed: where the reason
  // gives numbers, the limit its records were measured against has to be one of them, and whoever proposes is told which.
  const given = numbersIn((ABOUT_TIME.test(fact) ? why : why.replace(LASTED, " ")).replace(COUNTED, " "));
  if (given.length && Number.isFinite(Number(c.value)) && !given.includes(Number(c.value))) return `it does not support the proposed concern, which gives other numbers than the limit its records were measured against. Name that limit in the reason: ${c.value}`;
  const up = c.op === ">" || c.op === ">=";
  return (up ? DOWN : UP).test(said) && !(up ? UP : DOWN).test(said) ? "it does not support the proposed concern, which claims the other direction" : null;
}
