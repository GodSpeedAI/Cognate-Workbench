// Focused Expert identity editor for specialization, route, tools and context limits.
// Serves J-EXPERT-CREATE while keeping credentials in the existing provider settings flow.
import { useState } from "react";
import type { FormEvent } from "react";
import type { ModelConfig } from "../../components/providerRegistry.ts";
import { EXPERT_TOOLS, type Expert, type ExpertTool } from "../../experts/types.ts";
import type { ExpertModelBudget } from "../../experts/economics.ts";
import { MenuSelect } from "../shell/MenuSelect.tsx";

const TOOL_LABELS: Readonly<Record<ExpertTool, string>> = {
  read: "Read files",
  edit: "Edit files",
  bash: "Run shell commands",
  run_code: "Run code",
  team_delegate: "Delegate to a Specialist",
  team_message: "Send addressed messages",
  team_member: "Take on or release a Specialist worker",
  team_ask: "Ask another team for help by opening a case",
  expert_memory_read: "Read scoped memory",
  expert_memory_write: "Write scoped memory",
  organization_overview: "Look at the organization: its teams, standing responsibilities and limits",
  expert_return: "Return result, abstain or decline",
};

export interface ExpertDraft {
  readonly name: string;
  readonly specialization: string;
  readonly instructions: string;
  readonly route: ModelConfig | null;
  readonly tools: ExpertTool[];
  readonly contextBudget: number;
  readonly maxSteps: number;
  readonly budget?: ExpertModelBudget|null;
}

export function ExpertEditor({ initial, copying = false, defaultRoute, routes, busy, onCancel, onSave, onOpenSettings }: {
  readonly initial: Expert | undefined;
  readonly copying?: boolean;
  readonly defaultRoute: ModelConfig | undefined;
  readonly routes: readonly ModelConfig[];
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onSave: (draft: ExpertDraft) => void;
  readonly onOpenSettings: () => void;
}) {
  const [name, setName] = useState(initial ? (copying ? `${initial.name} copy` : initial.name) : "");
  const [specialization, setSpecialization] = useState(initial?.definition.specialization ?? "");
  const [instructions, setInstructions] = useState(initial?.definition.instructions ?? "");
  const [route, setRoute] = useState<ModelConfig | null>(initial?.definition.route ?? null);
  const [inheritDefault, setInheritDefault] = useState(!initial?.definition.route);
  const [tools, setTools] = useState<ExpertTool[]>(initial?.definition.tools ?? ["read"]);
  const [contextBudget, setContextBudget] = useState(initial?.definition.contextBudget ?? 16000);
  const [maxSteps, setMaxSteps] = useState(initial?.definition.maxSteps ?? 12);
  const [budgetEnabled,setBudgetEnabled]=useState(Boolean(initial?.definition.budget));
  const [budget,setBudget]=useState<ExpertModelBudget>(initial?.definition.budget ?? {contextTokens:16000,maxOutputTokens:2048});
  const [inputPrice,setInputPrice]=useState(initial?.definition.budget?.prices ? String(initial.definition.budget.prices.inputUsdPerMillion):"");
  const [outputPrice,setOutputPrice]=useState(initial?.definition.budget?.prices ? String(initial.definition.budget.prices.outputUsdPerMillion):"");

  const toggleTool = (tool: ExpertTool, checked: boolean) => setTools((current) => checked ? [...new Set([...current, tool])] : current.filter((value) => value !== tool));
  const selectRoute = (providerId: string) => {
    if (providerId === "inherit") { setInheritDefault(true); setRoute(null); return; }
    if (providerId === "manual") { setInheritDefault(false); setRoute({ providerId: "", baseURL: "", protocol: "openai-compatible", model: "" }); return; }
    const selected = routes.find((candidate) => candidate.providerId === providerId) ?? (defaultRoute?.providerId === providerId ? defaultRoute : undefined);
    if (selected) { setInheritDefault(false); setRoute({ ...selected }); }
  };
  const routeOption = inheritDefault ? "inherit" : route && [...routes, ...(defaultRoute ? [defaultRoute] : [])].some((candidate) => candidate.providerId === route.providerId && candidate.baseURL === route.baseURL && candidate.protocol === route.protocol && candidate.model === route.model) ? route.providerId : "manual";
  const effectiveRoute = inheritDefault ? null : route;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave({ name: name.trim(), specialization: specialization.trim(), instructions: instructions.trim(), route: effectiveRoute, tools, contextBudget, maxSteps,budget:budgetEnabled ? {...budget,prices:inputPrice.trim() && outputPrice.trim() ? {inputUsdPerMillion:Number(inputPrice),outputUsdPerMillion:Number(outputPrice)}:undefined}:null });
  };

  return <section className="experts-editor" aria-labelledby="expert-editor-heading"><header className="experts-section-head"><div><p className="experts-eyebrow">Expert definition</p><h2 id="expert-editor-heading">{copying ? "Copy Expert" : initial ? "Edit Expert" : "Create Expert"}</h2><p>Identity and configuration persist across runs. Memory remains scoped to this Expert.</p></div></header>
    <form className="experts-form" onSubmit={submit}>
      <label htmlFor="expert-name">Name<input id="expert-name" required maxLength={80} value={name} onChange={(event) => setName(event.currentTarget.value)} /></label>
      <label htmlFor="expert-specialization">Specialization<input id="expert-specialization" required maxLength={500} value={specialization} onChange={(event) => setSpecialization(event.currentTarget.value)} /></label>
      <label htmlFor="expert-instructions">Instructions<textarea id="expert-instructions" required rows={5} value={instructions} onChange={(event) => setInstructions(event.currentTarget.value)} /></label>
      <fieldset><legend>Model route</legend>
        <label htmlFor="expert-route-select">Configured provider<MenuSelect id="expert-route-select" ariaLabel="Configured provider" value={routeOption} variant="field" placement="down" options={[
          { value: "inherit", label: `Use Workbench default${defaultRoute ? ` (${defaultRoute.providerId} · ${defaultRoute.model})` : " (not configured)"}` },
          ...routes.map((candidate) => ({ value: candidate.providerId, label: `${candidate.providerId} · ${candidate.model}` })),
          ...(defaultRoute && !routes.some((candidate) => candidate.providerId === defaultRoute.providerId) ? [{ value: defaultRoute.providerId, label: `${defaultRoute.providerId} · ${defaultRoute.model}` }] : []),
          { value: "manual", label: "Enter a route" },
        ]} onPick={(v) => selectRoute(v)} /></label>
        {!inheritDefault && route && <div className="experts-route-fields">
          <label htmlFor="expert-route-provider">Provider ID<input id="expert-route-provider" required value={route.providerId} onChange={(event) => setRoute({ ...route, providerId: event.currentTarget.value })} /></label>
          <label htmlFor="expert-route-url">Base URL<input id="expert-route-url" required type="url" value={route.baseURL} onChange={(event) => setRoute({ ...route, baseURL: event.currentTarget.value })} /></label>
          <label htmlFor="expert-route-protocol">Protocol<MenuSelect id="expert-route-protocol" ariaLabel="Protocol" value={route.protocol} variant="field" placement="down" options={[{ value: "openai-compatible", label: "OpenAI compatible" }, { value: "openai-completions", label: "OpenAI completions" }, { value: "openai-responses", label: "OpenAI responses" }, { value: "anthropic-messages", label: "Anthropic messages" }]} onPick={(v) => setRoute({ ...route, protocol: v })} /></label>
          <label htmlFor="expert-route-model">Model<input id="expert-route-model" required value={route.model} onChange={(event) => setRoute({ ...route, model: event.currentTarget.value })} /></label>
        </div>}
        {!inheritDefault && !route && <div className="experts-route-fields"><label htmlFor="expert-route-provider">Provider ID<input id="expert-route-provider" required value="" onChange={(event) => setRoute({ providerId: event.currentTarget.value, baseURL: "", protocol: "openai-compatible", model: "" })} /></label></div>}
        <p className="experts-muted">Provider credentials stay in Settings. Route edits apply to new runs.</p><button type="button" className="global-panel-btn" onClick={onOpenSettings}>Configure provider and credentials in Settings</button>
      </fieldset>
      <fieldset><legend>Allowed capabilities</legend><div className="experts-tool-list">{EXPERT_TOOLS.map((tool) => <label key={tool}><input type="checkbox" checked={tools.includes(tool)} onChange={(event) => toggleTool(tool, event.currentTarget.checked)} />{TOOL_LABELS[tool]}</label>)}</div></fieldset>
      <div className="experts-route-fields"><label htmlFor="expert-context-budget">Context budget<input id="expert-context-budget" type="number" min={2000} max={64000} step={1000} value={contextBudget} onChange={(event) => setContextBudget(Number(event.currentTarget.value))} /></label><label htmlFor="expert-max-steps">Maximum steps per run<input id="expert-max-steps" type="number" min={1} max={20} value={maxSteps} onChange={(event) => setMaxSteps(Number(event.currentTarget.value))} /></label></div>
      <p className="experts-muted">A Team membership may further restrict these capabilities. It cannot add permissions.</p>
      <fieldset><legend>Model budget per Assignment attempt</legend>
        <label><input type="checkbox" checked={budgetEnabled} onChange={event=>setBudgetEnabled(event.currentTarget.checked)} />Enforce model token and cost limits</label>
        {budgetEnabled && <><div className="experts-route-fields">
          <label>Context token ceiling<input type="number" min={256} max={2000000} required value={budget.contextTokens} onChange={event=>setBudget({...budget,contextTokens:Number(event.currentTarget.value)})} /></label>
          <label>Maximum output tokens<input type="number" min={1} max={64000} required value={budget.maxOutputTokens} onChange={event=>setBudget({...budget,maxOutputTokens:Number(event.currentTarget.value)})} /></label>
          <label>Attempt token budget (optional)<input type="number" min={1} value={budget.totalTokens ?? ""} onChange={event=>setBudget({...budget,totalTokens:event.currentTarget.value ? Number(event.currentTarget.value):undefined})} /></label>
          <label>Attempt cost ceiling USD (optional)<input type="number" min={0} step="any" value={budget.maxCostUsd ?? ""} onChange={event=>setBudget({...budget,maxCostUsd:event.currentTarget.value ? Number(event.currentTarget.value):undefined})} /></label>
          <label>Input USD per million tokens<input type="number" min={0} step="any" value={inputPrice} onChange={event=>setInputPrice(event.currentTarget.value)} /></label>
          <label>Output USD per million tokens<input type="number" min={0} step="any" value={outputPrice} onChange={event=>setOutputPrice(event.currentTarget.value)} /></label>
        </div><p className="experts-muted">Visible request tokens are conservatively estimated, including instructions and tools; provider-added framing is unknown. Reported usage remains distinct. Cost ceilings require both explicit prices. Changes apply to future Assignments; failed or unreported calls keep their reservation.</p></>}
      </fieldset>
      <div className="experts-actions"><button type="button" className="global-panel-btn" disabled={busy} onClick={onCancel}>Cancel</button><button type="submit" className="global-panel-btn primary" disabled={busy || !name.trim() || !specialization.trim() || !instructions.trim()}>{busy ? "Saving…" : copying ? "Copy Expert" : initial ? "Save Expert" : "Create Expert"}</button></div>
    </form>
  </section>;
}
