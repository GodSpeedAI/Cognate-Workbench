import type { DurableStore } from "@godspeedai/cognate-events";
import { asksForSurface, boundedJson, readSurfaceText, serveSurfaces, surfaceGuide, type Kept } from "@godspeedai/cognate-ui-astryx/surfaces";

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
  "new-session": { label: "New session" }, compose: { label: "Open Canvas" }, workbench: { label: "Open Workbench" },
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
        // The host checks every block and says what is wrong, so the shapes are told in words. This goes out with every turn.
        blocks: { type: "array", items: { type: "object", required: ["kind"] }, description: `text { text }, callout { tone: info|warning|neutral, text }, facts { rows: [{ label, value or count: list }] }, list { from: list, limit?, empty? }, buttons { commands }. Lists: ${Object.keys(surfaceLists).join(", ")}` },
      } } },
    },
  },
};
type Bundle = { name?: string; manifest?: { surface?: unknown } } | undefined;
type Origin = { ids: string[]; label: string };
const ORIGINS = "workbench-surface-origin-v1";
const offeredBy = (bundle: Bundle) => {
  const offered = bundle?.manifest?.surface === undefined ? undefined : proposedSurface(bundle.manifest.surface);
  return offered && "surface" in offered ? offered.surface : undefined;
};
const digest = async (raw: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(JSON.parse(raw))))), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * `serveSurfaces`, remembering which kept surfaces came with a capability. Those are off while the capability is,
 * and in safe mode. The shared store has no field for this, so it is recorded beside it, by the words kept.
 * A person's own surfaces have no record and are left as they are.
 */
export async function serveWorkbenchSurfaces(request: Request, store: DurableStore, owner: { tenant: string; operator: string }, rows: ReadonlyMap<string, unknown>, safe: boolean): Promise<Response> {
  const carried = safe ? [] : carriedSurfaces(rows);
  const on = new Set(safe ? [] : activeCapabilities(rows).map((a) => a.capabilityId));
  const id = (name: string) => JSON.stringify([owner.tenant, owner.operator, name]);
  const originsOf = async (name: string) => await store.getRecord(ORIGINS, id(name));
  const originOf = async (name: string, raw: string) => ((await originsOf(name))?.value as Record<string, Origin> | undefined)?.[await digest(raw)];
  const off = (origin: Origin | undefined) => origin !== undefined && !origin.ids.some((c) => on.has(c));
  if (request.method === "GET") {
    const reply = await serveSurfaces(request, store, owner, carried);
    const list = (await reply.json()) as Kept[];
    return Response.json(await Promise.all(list.map(async (k) => (!k.from && off(await originOf(k.name, k.raw)) ? { ...k, on: false } : k))), { headers: reply.headers });
  }
  const sent = request.method === "POST" ? ((await boundedJson(request.clone(), 256 * 1024)) as { op?: unknown; name?: unknown; raw?: unknown; on?: unknown } | null | undefined) : undefined;
  const said = sent?.op === "keep" && typeof sent.raw === "string" ? readSurfaceText(sent.raw).surface : undefined;
  const name = said?.name ?? (sent?.op === "set" && sent.on === true && typeof sent.name === "string" ? sent.name : undefined);
  if (name !== undefined) {
    const current = ((await (await serveSurfaces(new Request(request.url), store, owner)).json()) as Kept[]).find((k) => k.name === name)?.raw;
    const was = current === undefined ? undefined : await originOf(name, current);
    if (!said && off(was)) return Response.json({ message: `This surface comes with ${was!.label}, which is off.` }, { status: 409 });
    if (said) {
      const words = await digest(sent!.raw as string);
      // Any registered version counts: the capability may have been turned off while the person was trying it.
      const from = [...rows].flatMap(([key, value]) => (key.startsWith("bundle-version/") ? [{ capabilityId: key.split("/")[1]!, bundle: value as Bundle }] : []));
      const same = await Promise.all(from.map(async (f) => { const raw = offeredBy(f.bundle); return raw !== undefined && (await digest(raw)) === words ? f : undefined; }));
      const matches = same.filter((f) => f !== undefined);
      // A change to a capability's surface is still that capability's surface.
      const origin = matches.length ? { ids: [...new Set(matches.map((m) => m.capabilityId))], label: matches[0]!.bundle?.name ?? matches[0]!.capabilityId } : was;
      if (origin) {
        // Written before the surface is kept, so one is never kept without its origin.
        const row = await originsOf(name);
        const value = Object.fromEntries([...Object.entries((row?.value ?? {}) as Record<string, Origin>).filter(([k]) => k !== words), [words, origin]].slice(-32));
        try { await store.commit({ appends: [], records: [{ collection: ORIGINS, id: id(name), expectedVersion: row?.version ?? 0, value: value as never }] }); }
        catch { return Response.json({ message: "This surface changed in another window. It has been read again." }, { status: 409 }); }
      }
    }
  }
  return serveSurfaces(request, store, owner, carried);
}

const activeCapabilities = (rows: ReadonlyMap<string, unknown>): { capabilityId: string; version?: string }[] => [...rows].flatMap(([key, value]) => {
  const on = value as { capabilityId?: string; state?: string; sessionId?: string; version?: string } | null;
  return !key.startsWith("activation/") || on?.state !== "active" || on.sessionId ? [] : [{ capabilityId: on.capabilityId!, ...(on.version ? { version: on.version } : {}) }];
});
/** The surfaces of the capabilities that are on, each from the version that was turned on. */
export function carriedSurfaces(rows: ReadonlyMap<string, unknown>): { from: string; raw: string }[] {
  return activeCapabilities(rows).flatMap(({ capabilityId, version }) => {
    const bundle = rows.get(`bundle-version/${capabilityId}/${version}`) as Bundle;
    const raw = offeredBy(bundle);
    return raw === undefined ? [] : [{ from: bundle!.name ?? capabilityId, raw }];
  });
}
/** Where the schema wants an object or a list. Everywhere else a string is the person's own words and stays one. */
const NESTED = new Set(["look", "hide", "commands", "panels", "blocks", "rows"]);
/** Smaller models send a nested object as JSON text, and a shortcut as one letter. Both are clear, so they are read; the check that follows is unchanged. */
function plain(value: unknown, nested = true): unknown {
  if (nested && typeof value === "string" && /^\s*[[{]/.test(value)) { try { return plain(JSON.parse(value)); } catch { return value; } }
  if (Array.isArray(value)) return value.map((v) => plain(v, nested));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([k, v]) => k === "keys" && typeof v === "string"
    ? (v ? [[k, /^[a-z1-9]$/i.test(v) ? `Alt+Shift+${v.toUpperCase()}` : v]] : [])
    : [[k, plain(v, NESTED.has(k))]]));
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
