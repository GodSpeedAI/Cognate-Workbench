// Deterministic programs behind a port: pure functions of the case facts. An unknown name is refused at propose.
import { compare, parseCondition } from "./conditions.ts";
import type { Facts } from "./types.ts";

export interface Verdict { readonly holds: boolean; readonly output: string }
export interface Program {
  /** Why this cannot be used as written, or nothing. */
  readonly check: (args: string) => string | undefined;
  readonly run: (args: string, facts: Facts) => Verdict;
}
const names = (args: string): string[] => args.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);

export const PROGRAMS: Readonly<Record<string, Program>> = {
  "facts.present": {
    check: (args) => (names(args).length ? undefined : "facts.present needs the names of the facts, separated by commas"),
    run: (args, facts) => {
      const missing = names(args).filter((n) => !Object.hasOwn(facts, n));
      return missing.length ? { holds: false, output: `Missing facts: ${missing.join(", ")}` } : { holds: true, output: `All named facts exist: ${names(args).join(", ")}` };
    },
  },
  "facts.compare": {
    check: (args) => (parseCondition(args) ? undefined : "facts.compare needs one comparison such as amount <= 100"),
    run: (args, facts) => {
      const got = compare(parseCondition(args)!, facts);
      return { holds: got === true, output: got === "unknown" ? `Cannot compare: ${args} needs a fact that is missing or not comparable` : `${args} is ${got}` };
    },
  },
};
export const program = (name: string): Program | undefined => (Object.hasOwn(PROGRAMS, name) ? PROGRAMS[name] : undefined);
