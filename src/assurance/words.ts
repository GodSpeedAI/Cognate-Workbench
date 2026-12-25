// The same words everywhere for how far an answer reaches and what it is.
import type { Level, Mode, Standing } from "./types.ts";
export const LEVEL_WORDS: Readonly<Record<Level, string>> = { made: "Made, not checked", "well-formed": "Its form was checked", evaluated: "Evaluated on what it was given", explored: "Explored within bounds", proven: "Proven by a proof checker" };
export const STANDING_WORDS: Readonly<Record<Standing, string>> = { holds: "Holds", violated: "Does not hold", open: "Not decided", made: "Made", unsupported: "Cannot be carried", unavailable: "Checker missing", "over-budget": "Out of budget", stopped: "Stopped", failed: "Could not be run" };
export const MODE_WORDS: Readonly<Record<Mode, string>> = { audit: "Notes", approval: "Asks", enforce: "Refuses" };
