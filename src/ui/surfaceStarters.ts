import type { PersonalSurface } from "@godspeedai/cognate-ui-astryx/surfaces";

/** Three surfaces to begin from. Trying one changes nothing until it is kept. */
export const surfaceStarters: readonly PersonalSurface[] = [
  { name: "Quiet reading", purpose: "Larger serif text in a narrow column, for long answers", look: { font: "serif", text: "large", width: "narrow" } },
  { name: "Only the work", purpose: "A sidebar with your sessions and nothing else", hide: ["shortcut-hints", "experts", "plugins", "workbench"] },
  {
    name: "Pick up again", purpose: "Your recent sessions and two first questions, whenever you open the app",
    panels: [{ title: "Where you left off", place: "side", blocks: [
      { kind: "list", from: "sessions", limit: 5, empty: "Your sessions will be listed here." },
      { kind: "buttons", commands: [{ label: "What changed?", keys: "Alt+Shift+W", ask: "Summarise what changed in this workspace since my last session, and what is unfinished." }, { label: "Open the canvas", keys: "Alt+Shift+C", do: "compose" }] },
    ] }],
  },
];
