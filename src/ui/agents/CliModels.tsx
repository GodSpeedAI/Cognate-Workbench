import { ModelPicker } from "../models/ModelPicker.tsx";
import { useEffect, useState } from "react";
import { capabilityErrorMessage } from "../models/providerCatalog.ts";
import { useCognate } from "@godspeedai/cognate-react";
import { useHarnessList, type HarnessChoice, type HarnessInfo } from "./useHarness.ts";

function useCatalog(id: string) {
  const client = useCognate();
  const [attempt, refresh] = useState(0);
  const [models, show] = useState<string[]>();
  const [problem, explain] = useState<string>();
  useEffect(() => {
    let active = true;
    show(undefined);
    explain(undefined);
    void client.invoke("agent.harness.list", { modelsFor: id, refresh: attempt > 0 } as never).then(
      (result) => {
        if (active) show((result as unknown as { models?: string[] }).models ?? []);
      },
      (error) => {
        if (!active) return;
        show([]);
        explain(capabilityErrorMessage(error));
      },
    );
    return () => {
      active = false;
    };
  }, [id, client, attempt]);
  return { models, problem, refresh: () => refresh((a) => a + 1) };
}

export function groupModels(id: string, label: string, models: readonly string[]) {
  const groups = new Map<string, string[]>();
  for (const model of [...models].sort((a, b) => a.localeCompare(b))) {
    const provider = id === "opencode" ? model.split("/")[0]! : label;
    const list = groups.get(provider) ?? [];
    list.push(model);
    groups.set(provider, list);
  }
  return new Map([...groups].sort(([a], [b]) => a.localeCompare(b)));
}

export function CliModelPicker({
  choice,
  info,
  change,
  locked,
  manage,
  requested,
  ack,
}: {
  choice: HarnessChoice;
  info: HarnessInfo;
  change: (choice: HarnessChoice) => void;
  locked: boolean;
  manage: () => void;
  requested: boolean;
  ack: () => void;
}) {
  const { models, problem, refresh } = useCatalog(info.id);
  const available = models ?? [];
  const values = choice.model && !available.includes(choice.model) ? [choice.model, ...available] : available;
  return (
    <ModelPicker
      config={undefined}
      openRequest={requested}
      onOpened={ack}
      onManage={manage}
      disabled={locked}
      cli={{
        label: info.label,
        groups: groupModels(info.id, info.label, values),
        loading: models === undefined,
        problem,
        current: choice.model ?? "",
        refresh,
        select(model) {
          const { model: _, ...rest } = choice;
          change(model ? { ...rest, model } : rest);
        },
      }}
    />
  );
}

function CliCatalog({ info }: { info: HarnessInfo }) {
  const { models, problem, refresh } = useCatalog(info.id);
  return (
    <details className="cli-catalog">
      <summary>
        {info.label} · {models === undefined ? "Checking…" : models.length ? models.length + " choices" : "CLI default"}
      </summary>
      {models?.length === 0 && (
        <p>{problem ?? "The CLI did not list models. Use its default or enter a model ID in the agent menu."}</p>
      )}
      {models &&
        [...groupModels(info.id, info.label, models)].map(([provider, ids]) => (
          <details key={provider}>
            <summary>
              {provider} ({ids.length})
            </summary>
            <ul>
              {ids.map((id) => (
                <li key={id}>{id}</li>
              ))}
            </ul>
          </details>
        ))}
      <button type="button" onClick={refresh}>
        Refresh {info.label}
      </button>
    </details>
  );
}

export function CliCatalogs() {
  const { harnesses } = useHarnessList();
  const installed = harnesses?.filter((h) => h.installed);
  if (!installed?.length) return null;
  return (
    <section aria-label="CLI providers">
      <h3>Agent CLI providers</h3>
      <p>
        Choose an agent in the composer to use its models. The CLI handles sign-in and billing. Access depends on your
        account.
      </p>
      {installed.map((h) => (
        <CliCatalog key={h.id} info={h} />
      ))}
    </section>
  );
}
