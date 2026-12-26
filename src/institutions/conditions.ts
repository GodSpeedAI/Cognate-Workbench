// `when`: one comparison over case facts, as DomainForge defines it (its institution projection, "What a condition means").
// The shared fixture under test/fixtures/institution-conformance holds every component to the same answers.
import type { Facts } from "./types.ts";

export interface Condition { readonly fact: string; readonly op: "=" | "!=" | "<" | "<=" | ">" | ">="; readonly value: string }

/** The value is one word, or a text in one pair of quotes: `risk = high and urgent` is not read as a value. */
export function parseCondition(text: string): Condition | undefined {
  const m = /^\s*([A-Za-z]\w*)\s*(!=|<=|>=|=|<|>)\s*("[^"'=<>!]*[^"'=<>!\s][^"'=<>!]*"|'[^"'=<>!]*[^"'=<>!\s][^"'=<>!]*'|[^\s"'=<>!]+)\s*$/.exec(text);
  return m ? { fact: m[1]!, op: m[2] as Condition["op"], value: m[3]!.replace(/^(["'])(.*)\1$/, "$2").trim() } : undefined;
}
/** A number is a number. Text is one only when it is written in plain decimal. */
const number = (v: Facts[string]): number | undefined => (typeof v === "number" ? v : typeof v === "string" && /^[+-]?\d+(\.\d+)?$/.test(v) ? Number(v) : undefined);
/** A fact that is missing or blank, or cannot be ordered, is unknown and never false: no check is skipped for want of a record. */
export function compare(c: Condition, facts: Facts): boolean | "unknown" {
  const fact = Object.hasOwn(facts, c.fact) ? facts[c.fact]! : "", have = String(fact).trim();
  if (have === "") return "unknown";
  const a = number(typeof fact === "string" ? have : fact), b = number(c.value);
  if (c.op === "=" || c.op === "!=") return (a !== undefined && b !== undefined ? a === b : have.toLowerCase() === c.value.toLowerCase()) === (c.op === "=");
  if (a === undefined || b === undefined) return "unknown";
  return c.op === "<" ? a < b : c.op === "<=" ? a <= b : c.op === ">" ? a > b : a >= b;
}
