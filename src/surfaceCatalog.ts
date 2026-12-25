import { asksForSurface, readSurfaceText, surfaceGuide } from "@godspeedai/cognate-ui-astryx/surfaces";

// What a person's surface may name in Workbench. The browser binds these to callbacks and the server puts
// them in the agent's instructions, so both always speak of the same things. Approvals, plan reviews,
// containment and source labels are left out on purpose: a surface can never hide them.
export const surfaceParts = {
  "shortcut-hints": { label: "Shortcut hints", selector: ".app-shell .sidebar .kbd-right" },
  experts: { label: "Experts & Teams", selector: '.global-panels [aria-label="Go to Experts & Teams"], .view-switch [aria-label="Experts and Teams"]' },
  plugins: { label: "Plugins", selector: '.global-panels [aria-label="Plugins"]' },
  workbench: { label: "Workbench", selector: '.global-panels [aria-label="Go to Workbench"], .view-switch [aria-label="Workbench"]' },
  trajectory: { label: "Trajectory", selector: '.view-switch [aria-label="Trajectory"]' },
};
export const surfaceActions = {
  "new-session": { label: "New session" }, compose: { label: "Open Freeform & Flow" }, workbench: { label: "Open Workbench" },
  experts: { label: "Open Experts & Teams" }, "go-to-file": { label: "Go to a file" }, "search-files": { label: "Search in files" },
  "toggle-sidebar": { label: "Show or hide the sidebar" }, "toggle-inspector": { label: "Show or hide the inspector" }, settings: { label: "Open settings" },
};
export const surfaceLists = { sessions: { label: "Recent sessions" }, workspaces: { label: "Workspaces" } };

export const surfaceInstructions = (): string => surfaceGuide({ parts: surfaceParts, actions: surfaceActions, lists: surfaceLists });
/** An external agent has instructions of its own, so it is told how surfaces work only when the person asks for one. */
export const forExternalAgent = (message: string): string => asksForSurface(message) ? `${message}\n\n---\nHow this app works:\n${surfaceInstructions()}` : message;

const command = {
  type: "object", required: ["label"], additionalProperties: false,
  properties: { label: { type: "string" }, keys: { type: "string", description: "Alt+Shift+ and one letter" }, do: { type: "string", enum: Object.keys(surfaceActions) }, ask: { type: "string", description: "Words put in the composer. Use this or do, not both." } },
};
/** The native agent's own way to offer a surface. It changes nothing: the person tries it and decides. */
export const proposeSurfaceTool = {
  name: "propose_surface",
  description: "Offer the person a change to this app's interface (colours, text, what is hidden, commands, panels). They see it at once and choose whether to keep it. Use it whenever they ask to change how the app looks or what it shows. No file is needed.",
  inputSchema: {
    type: "object", required: ["name", "purpose"], additionalProperties: false,
    properties: {
      name: { type: "string", description: "A short title in plain words, like Warm evening" }, purpose: { type: "string", description: "One short sentence" },
      look: { type: "object", additionalProperties: false, properties: {
        theme: { type: "string", enum: ["light", "dark", "system"] }, accent: { type: "string", description: "#rrggbb" }, font: { type: "string", enum: ["default", "serif", "mono", "system", "readable"] },
        text: { type: "string", enum: ["small", "normal", "large", "larger"] }, corners: { type: "string", enum: ["square", "normal", "round"] }, width: { type: "string", enum: ["narrow", "normal", "wide"] }, motion: { type: "string", enum: ["none"] },
      } },
      hide: { type: "array", items: { type: "string", enum: Object.keys(surfaceParts) } },
      start: { type: "string", enum: Object.keys(surfaceActions), description: "What opens with the app. Leave out unless asked." },
      commands: { type: "array", items: command },
      panels: { type: "array", items: { type: "object", required: ["title", "place", "blocks"], properties: {
        title: { type: "string" }, place: { type: "string", enum: ["top", "side"] },
        blocks: { type: "array", items: { type: "object", required: ["kind"], properties: {
          kind: { type: "string", enum: ["text", "callout", "facts", "list", "buttons"] }, text: { type: "string" }, tone: { type: "string", enum: ["info", "warning", "neutral"] },
          from: { type: "string", enum: Object.keys(surfaceLists) }, limit: { type: "integer" }, empty: { type: "string" },
          rows: { type: "array", items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" }, count: { type: "string", enum: Object.keys(surfaceLists) } }, required: ["label"] } },
          commands: { type: "array", items: command },
        } } },
      } } },
    },
  },
};
/** The surfaces of the capabilities that are on, each from the version that was turned on. */
export function carriedSurfaces(rows: ReadonlyMap<string, unknown>): { from: string; raw: string }[] {
  return [...rows].flatMap(([key, value]) => {
    const on = value as { capabilityId?: string; state?: string; sessionId?: string; version?: string } | null;
    if (!key.startsWith("activation/") || on?.state !== "active" || on.sessionId) return [];
    const bundle = rows.get(`bundle-version/${on.capabilityId}/${on.version}`) as { name?: string; manifest?: { surface?: unknown } } | undefined;
    const offered = bundle?.manifest?.surface === undefined ? undefined : proposedSurface(bundle.manifest.surface);
    return offered && "surface" in offered ? [{ from: bundle!.name ?? on.capabilityId!, raw: offered.surface }] : [];
  });
}
/** Smaller models send a nested object as JSON text, and a shortcut as one letter. Both are clear, so they are read; the check that follows is unchanged. */
function plain(value: unknown): unknown {
  if (typeof value === "string" && /^\s*[[{]/.test(value)) { try { return plain(JSON.parse(value)); } catch { return value; } }
  if (Array.isArray(value)) return value.map(plain);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([k, v]) => k === "keys" && typeof v === "string"
    ? (v ? [[k, /^[a-z1-9]$/i.test(v) ? `Alt+Shift+${v.toUpperCase()}` : v]] : [])
    : [[k, plain(v)]]));
}
/** The surface as it will be offered, or what is wrong with it, in words the agent can act on. */
export function proposedSurface(args: unknown): { surface: string } | { problems: readonly string[] } {
  const said = plain(args ?? {}) as { name?: unknown };
  // Agents like to name things as files are named. A person reads this as a title.
  if (typeof said.name === "string" && /^[a-z0-9]+([-_][a-z0-9]+)+$/.test(said.name)) { const words = said.name.replace(/[-_]/g, " "); said.name = words[0]!.toUpperCase() + words.slice(1); }
  const surface = JSON.stringify(said);
  const { problems } = readSurfaceText(surface, { parts: Object.keys(surfaceParts), actions: Object.keys(surfaceActions), lists: Object.keys(surfaceLists) });
  return problems.length ? { problems } : { surface };
}
