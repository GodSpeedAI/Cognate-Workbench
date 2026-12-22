// The same call, with the same arguments and the same result, three times in a row: the model is told once;
// if it then does it again, the turn stops.
import { canonicalJson } from "../canonicalJson.ts";

export function createLoopGuard() {
  let last = "";
  let repeats = 0;
  let warned = "";
  return (name: string, args: Record<string, unknown>, result: string): "ok" | "warn" | "stop" => {
    const key = canonicalJson([name, args, result] as never);
    repeats = key === last ? repeats + 1 : 1;
    last = key;
    if (warned === key && repeats > 3) return "stop";
    if (repeats === 3) {
      if (warned === key) return "stop";
      warned = key;
      return "warn";
    }
    return "ok";
  };
}

export const LOOP_WARNING = "Note from Workbench: you have made the same call with the same arguments three times and got the same result each time. Repeating it again will stop this turn. Try something different, or say what is blocking you.";
