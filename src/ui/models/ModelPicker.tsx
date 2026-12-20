// Composer model chip + popover. Lists every stored provider with its models (discovered lazily with
// `model.catalog` per provider, cached); choosing one switches instantly through `provider.activate`,
// which reuses the stored key, so nothing is re-entered.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCognate } from "@godspeedai/cognate-react";
import type { ModelCatalogResult } from "../../modelCatalog.ts";
import { CheckIcon, ChevronDownIcon } from "../icons.tsx";
import { useToast } from "../shell/Toast.tsx";
import { capabilityErrorMessage } from "./providerCatalog.ts";
import { useProviderList, type StoredProvider } from "./useProviders.ts";

export type Models =
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly models: readonly string[] }
  | { readonly state: "failed"; readonly reason: string };

const CATALOG_TIMEOUT_MS = 8000;

/** Runs one catalog lookup and always settles to "ready" or "failed" — never stays "loading". A host
 *  that never answers fails after `timeoutMs` (the timer is cleared as soon as the lookup settles). */
export async function settleCatalog(lookup: () => Promise<ModelCatalogResult>, timeoutMs: number): Promise<Models> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const r = await Promise.race([
      lookup(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("The provider did not answer in time.")), timeoutMs);
      }),
    ]);
    return r.ok ? { state: "ready", models: r.models } : { state: "failed", reason: r.reason };
  } catch (err) {
    return { state: "failed", reason: capabilityErrorMessage(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The status line under a provider's models: shown only while the lookup is actually in flight. */
export function catalogNote(cat: Models | undefined, hasModels: boolean): string | undefined {
  if (cat?.state !== "loading") return undefined;
  return hasModels ? "Checking for more models…" : "Loading models…";
}

export interface ModelPickerConfig {
  readonly providerId: string;
  readonly baseURL: string;
  readonly protocol: string;
  readonly model: string;
}

export function ModelPicker({
  config,
  cli,
  agents = [],
  openRequest,
  onOpened,
  onManage,
  disabled,
}: {
  readonly config: ModelPickerConfig | undefined;
  readonly agents?: readonly { label: string; select: () => void }[];
  readonly cli?: {
    label: string;
    groups: Map<string, string[]>;
    loading: boolean;
    /** Why there is no list, when the lookup failed or was refused. */
    problem?: string;
    current: string;
    refresh: () => void;
    select: (model: string) => void;
  };
  /** Truthy request from outside (palette "Switch model"); `onOpened` acknowledges it. */
  readonly openRequest?: boolean;
  readonly onOpened?: () => void;
  /** Open Settings -> Providers. */
  readonly onManage: () => void;
  readonly disabled?: boolean;
}) {
  const client = useCognate();
  const toast = useToast();
  const { providers } = useProviderList();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [catalogs, setCatalogs] = useState<Readonly<Record<string, Models>>>({});
  const [retryTick, setRetryTick] = useState(0);
  const [switching, setSwitching] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const fetched = useRef<Set<string>>(new Set());
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (openRequest) {
      setOpen(true);
      onOpened?.();
    }
  }, [openRequest, onOpened]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setError(undefined);
    searchRef.current?.focus();
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  // Discover each provider's models once per (provider, endpoint) while the popover is used.
  useEffect(() => {
    if (!open || !providers || cli) return;
    for (const p of providers) {
      const key = `${p.providerId}|${p.baseURL}|${p.protocol}`;
      if (fetched.current.has(key)) continue;
      fetched.current.add(key);
      setCatalogs((c) => ({ ...c, [p.providerId]: { state: "loading" } }));
      void settleCatalog(
        () =>
          client.invoke("model.catalog", {
            providerId: p.providerId,
            protocol: p.protocol,
            baseURL: p.baseURL,
            ...(p.auth ? { auth: p.auth } : {}),
            ...(p.apiVersion ? { apiVersion: p.apiVersion } : {}),
          } as never) as unknown as Promise<ModelCatalogResult>,
        CATALOG_TIMEOUT_MS,
      ).then((next) => setCatalogs((c) => ({ ...c, [p.providerId]: next })));
    }
  }, [open, providers, client, retryTick]);

  const retryCatalog = useCallback((p: StoredProvider) => {
    fetched.current.delete(`${p.providerId}|${p.baseURL}|${p.protocol}`);
    setRetryTick((n) => n + 1);
  }, []);

  const q = query.trim().toLowerCase();
  const groups = useMemo(() => {
    const list: readonly StoredProvider[] = providers ?? [];
    return [...list]
      .sort((a, b) => a.displayName.localeCompare(b.displayName))
      .map((p) => {
        const cat = catalogs[p.providerId];
        const all = new Set<string>([p.model]);
        if (cat?.state === "ready") for (const m of cat.models) all.add(m);
        const models = [...all]
          .sort((a, b) => a.localeCompare(b))
          .filter(
            (m) =>
              !q ||
              m.toLowerCase().includes(q) ||
              p.displayName.toLowerCase().includes(q) ||
              (p.displayName + " " + m).toLowerCase().includes(q),
          );
        return { provider: p, models, cat };
      });
  }, [providers, catalogs, q]);

  const choose = useCallback(
    async (p: StoredProvider, model: string) => {
      if (p.isCurrent && config?.model === model) {
        setOpen(false);
        return;
      }
      setSwitching(`${p.providerId}|${model}`);
      setError(undefined);
      try {
        await client.invoke("provider.activate", { providerId: p.providerId, model } as never);
        setOpen(false);
        toast.show(`Now using ${model} on ${p.displayName}`);
        btnRef.current?.focus();
      } catch (err) {
        setError(capabilityErrorMessage(err));
      } finally {
        setSwitching(undefined);
      }
    },
    [client, config?.model, toast],
  );

  const moveFocus = (e: React.KeyboardEvent) => {
    const items = [
      ...(wrapRef.current?.querySelectorAll<HTMLElement>(
        '[role="option"]:not(:disabled), .model-picker-footer button',
      ) ?? []),
    ];
    const all: HTMLElement[] = [searchRef.current!, ...items];
    const i = all.indexOf(document.activeElement as HTMLElement);
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && i === 0 && query.trim()) {
      const first = items.find((item) => item.getAttribute("role") === "option");
      first?.click();
    } else if (e.key === "ArrowDown") all[(i + 1) % all.length]?.focus();
    else if (e.key === "ArrowUp") all[(i - 1 + all.length) % all.length]?.focus();
    else return;
    e.preventDefault();
  };

  const manage = () => {
    setOpen(false);
    onManage();
  };
  const filtered = cli
    ? [...cli.groups]
        .map(([provider, ids]) => ({
          provider,
          ids: ids.filter((id) => q.split(/\s+/).every((term) => (provider + " " + id).toLowerCase().includes(term))),
        }))
        .filter((group) => group.ids.length)
    : [];
  function chooseCli(id: string) {
    if (disabled) return;
    cli?.select(id);
    setOpen(false);
    btnRef.current?.focus();
  }
  const matches = agents.filter((a) => a.label.toLowerCase().includes(q));
  const anyShown = groups.some((g) => g.models.length > 0);

  return (
    <div className="model-picker" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className="composer-info-label model-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          cli
            ? cli.label + " model, " + (cli.current || "CLI default")
            : config
              ? `Model ${config.model}, change model`
              : agents.length
                ? "Choose model or CLI agent"
                : "No model, connect a provider"
        }
        title="Switch model"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <span>
          {cli
            ? cli.current || cli.label + " default"
            : (config?.model ?? (agents.length ? "Choose model" : "No model"))}
        </span>
        <ChevronDownIcon aria-hidden="true" />
      </button>
      {open && (
        <div className="model-picker-pop" role="dialog" aria-label="Switch model" onKeyDown={moveFocus}>
          <input
            ref={searchRef}
            type="search"
            className="model-picker-search"
            aria-label="Search models"
            placeholder="Search providers and models"
            autoComplete="off"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
          <div role="listbox" aria-label="Models" className="model-picker-list">
            {cli ? (
              <>
                {!q && (
                  <button
                    role="option"
                    type="button"
                    aria-selected={!cli.current}
                    className="model-picker-opt"
                    onClick={() => chooseCli("")}
                  >
                    {cli.label} default
                  </button>
                )}
                {cli.loading && (
                  <p className="model-picker-empty" role="status">
                    Loading models…
                  </p>
                )}
                {!cli.loading && cli.problem && (
                  <p className="model-picker-empty" role="status">
                    {cli.problem}
                  </p>
                )}
                {filtered.map(({ provider, ids }) => (
                  <div key={provider} role="group" aria-label={provider} className="model-picker-section">
                    <div className="model-picker-group">{provider}</div>
                    {ids.map((id) => (
                      <button
                        type="button"
                        key={id}
                        role="option"
                        aria-selected={cli.current === id}
                        className="model-picker-opt"
                        title={id}
                        onClick={() => chooseCli(id)}
                      >
                        <span>{id.startsWith(provider + "/") ? id.slice(provider.length + 1) : id}</span>
                        {id === cli.current && <CheckIcon />}
                      </button>
                    ))}
                  </div>
                ))}
                {!cli.loading && !filtered.length && (q || !cli.problem) && (
                  <p className="model-picker-empty" role="status">
                    {q
                      ? "No matching models."
                      : "No list available. Use the CLI default or enter an ID in the agent menu."}
                  </p>
                )}
              </>
            ) : (
              <>
                {providers !== undefined && providers.length === 0 && !agents.length && (
                  <p className="model-picker-empty">No model provider is connected yet.</p>
                )}
                {providers === undefined && <p className="model-picker-empty">Loading providers…</p>}
                {matches.length > 0 && (
                  <div role="group" aria-label="Installed agents" className="model-picker-section">
                    <div className="model-picker-group">Switch agent to browse models</div>
                    {matches.map((a) => (
                      <button
                        key={a.label}
                        type="button"
                        role="option"
                        aria-selected={false}
                        className="model-picker-opt"
                        onClick={a.select}
                      >
                        {a.label} ›
                      </button>
                    ))}
                  </div>
                )}
                {groups.map(({ provider: p, models, cat }) => {
                  if (q && !models.length && cat?.state !== "loading" && cat?.state !== "failed") return null;
                  const usable = p.keyless || p.hasKey;
                  return (
                    <div
                      key={p.providerId}
                      role="group"
                      aria-label={p.displayName}
                      className="model-picker-section"
                      data-provider={p.providerId}
                    >
                      <div className="model-picker-group">
                        {p.displayName}
                        {p.isCurrent && <span className="model-picker-active">Active</span>}
                      </div>
                      {models.map((m) => {
                        const current = p.isCurrent && config?.model === m;
                        return (
                          <button
                            key={m}
                            type="button"
                            role="option"
                            aria-selected={current}
                            className={current ? "model-picker-opt current" : "model-picker-opt"}
                            disabled={!usable || switching !== undefined}
                            title={
                              usable
                                ? `Use ${m} on ${p.displayName}`
                                : `${p.displayName} has no stored key. Add it in Providers.`
                            }
                            onClick={() => void choose(p, m)}
                          >
                            <span>{m}</span>
                            {current && <CheckIcon aria-hidden="true" />}
                          </button>
                        );
                      })}
                      {catalogNote(cat, models.length > 0) && (
                        <p
                          className={models.length > 0 ? "model-picker-empty model-picker-note" : "model-picker-empty"}
                          role="status"
                        >
                          {catalogNote(cat, models.length > 0)}
                        </p>
                      )}
                      {cat?.state === "failed" && (
                        <p className="model-picker-empty" title={cat.reason}>
                          Couldn't list this provider's models. {models.length ? "Showing the saved one. " : ""}
                          <button type="button" className="model-picker-retry" onClick={() => retryCatalog(p)}>
                            Retry
                          </button>
                        </p>
                      )}
                      {!usable && <p className="model-picker-empty">No key stored. Add it in Providers.</p>}
                    </div>
                  );
                })}
                {providers !== undefined &&
                  (providers.length > 0 || agents.length > 0) &&
                  !matches.length &&
                  !anyShown && <p className="model-picker-empty">No models match “{query}”.</p>}
              </>
            )}
          </div>
          {error && (
            <p role="alert" className="model-picker-note model-picker-error">
              {error}
            </p>
          )}
          <div className="model-picker-footer">
            {cli && (
              <button type="button" onClick={cli.refresh}>
                Refresh
              </button>
            )}
            <button type="button" onClick={manage}>
              Manage providers…
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
