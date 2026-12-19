// The typefaces of the Workbench, served by the Workbench itself: a page needs no other host to look right or to finish
// loading. Each family is one variable file per script range; other scripts use the system font.
const RANGES = {
  latin: "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
  "latin-ext": "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF",
};
const FAMILIES = { "Space Grotesk": ["space-grotesk", "300 700"], Inter: ["inter", "100 900"], "JetBrains Mono": ["jetbrains-mono", "100 800"] } as const;

const faces = Object.entries(FAMILIES).flatMap(([family, [id, weight]]) =>
  Object.entries(RANGES).map(([subset, range]) => ({ family, weight, range, name: `${id}-${subset}.woff2`, source: `@fontsource-variable/${id}/files/${id}-${subset}-wght-normal.woff2` })));

/** File name as served under `fonts/`, and where it comes from below `node_modules`. */
export const FONT_FILES: ReadonlyMap<string, string> = new Map(faces.map((f) => [f.name, f.source]));

export const FONT_CSS = faces
  .map((f) => `@font-face{font-family:"${f.family}";font-style:normal;font-display:swap;font-weight:${f.weight};src:url("fonts/${f.name}") format("woff2");unicode-range:${f.range}}`)
  .join("\n") + "\n";
