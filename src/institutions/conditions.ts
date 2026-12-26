// `when`: one comparison over case facts. A fact that is missing, or cannot be ordered, is unknown and never false.
import type { Facts } from "./types.ts";

export interface Condition { readonly fact: string; readonly op: "=" | "!=" | "<" | "<=" | ">" | ">="; readonly value: string }

export function parseCondition(text: string): Condition | undefined {
  const m = /^\s*([A-Za-z_][\w.-]*)\s*(!=|<=|>=|=|<|>)\s*([^=<>!\s][^=<>]*?)\s*$/.exec(text);
  return m ? { fact: m[1]!, op: m[2] as Condition["op"], value: m[3]!.replace(/^(["'])(.*)\1$/, "$2") } : undefined;
}
const number = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
export function compare(c: Condition, facts: Facts): boolean | "unknown" {
  if (!Object.hasOwn(facts, c.fact)) return "unknown";
  const have = facts[c.fact]!, a = number(have), b = number(c.value);
  if (a !== undefined && b !== undefined) {
    return c.op === "=" ? a === b : c.op === "!=" ? a !== b : c.op === "<" ? a < b : c.op === "<=" ? a <= b : c.op === ">" ? a > b : a >= b;
  }
  if (c.op === "=") return String(have) === c.value;
  if (c.op === "!=") return String(have) !== c.value;
  return "unknown";
}
