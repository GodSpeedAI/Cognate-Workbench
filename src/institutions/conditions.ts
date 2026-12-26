// `when`: one comparison over case facts, as DomainForge defines it (its institution projection, "What a condition means").
// The shared fixture under test/fixtures/institution-conformance holds every component to the same answers.
import type { Facts } from "./types.ts";

export interface Condition { readonly fact: string; readonly op: "=" | "!=" | "<" | "<=" | ">" | ">="; readonly value: string }

export function parseCondition(text: string): Condition | undefined {
  const m = /^\s*([A-Za-z]\w*)\s*(!=|<=|>=|=|<|>)\s*([^=<>!]*[^=<>!\s])\s*$/.exec(text);
  return m ? { fact: m[1]!, op: m[2] as Condition["op"], value: m[3]!.replace(/^(["'])(.*)\1$/, "$2").trim() } : undefined;
}
const number = (text: string): number | undefined => (/^[+-]?\d+(\.\d+)?$/.test(text) ? Number(text) : undefined);
/** A fact that is missing or blank, or cannot be ordered, is unknown and never false: no check is skipped for want of a record. */
export function compare(c: Condition, facts: Facts): boolean | "unknown" {
  const have = Object.hasOwn(facts, c.fact) ? String(facts[c.fact]).trim() : "", a = number(have), b = number(c.value);
  if (have === "") return "unknown";
  if (c.op === "=" || c.op === "!=") return (a !== undefined && b !== undefined ? a === b : have.toLowerCase() === c.value.toLowerCase()) === (c.op === "=");
  if (a === undefined || b === undefined) return "unknown";
  return c.op === "<" ? a < b : c.op === "<=" ? a <= b : c.op === ">" ? a > b : a >= b;
}
