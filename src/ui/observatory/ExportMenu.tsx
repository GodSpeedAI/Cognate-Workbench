// Takes a trajectory out: one file for an audit, or a dataset to learn from. The service writes it and records that it left.
import { useId, useRef, useState } from "react";
import { useCognate } from "@godspeedai/cognate-react";
import type { ExportFormat } from "../../trajectory/export.ts";
import { downloadBytes } from "../download.ts";
import { capabilityErrorMessage } from "../models/providerCatalog.ts";

const CHOICES: readonly { readonly format: ExportFormat; readonly title: string; readonly words: string }[] = [
  { format: "cep", title: "For an audit", words: "One CEP envelope. What was claimed, what was seen and what is missing stay apart, and its hash shows if it was altered." },
  { format: "chain", title: "For another system", words: "The five parts from the goal to what was kept, as a CEP work chain. It names the records and does not copy them." },
  { format: "learning", title: "For training", words: "A DomainForge dataset: language examples and a graph of who handed what to whom. Guesses are left out." },
];
type Made = { readonly name: string; readonly mediaType: string; readonly hash: string; readonly base64: string };

export function ExportMenu({ id }: { readonly id: string }) {
  const client = useCognate(), panel = useId(), box = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null);
  const [texts, setTexts] = useState(false), [busy, setBusy] = useState<ExportFormat>(), [said, setSaid] = useState<{ readonly words: string; readonly hash?: string; readonly bad?: boolean }>();
  const place = (): void => {
    const at = button.current?.getBoundingClientRect(), el = box.current;
    if (at && el) { el.style.top = `${at.bottom + 6}px`; el.style.right = `${Math.max(12, document.documentElement.clientWidth - at.right)}px`; }
  };
  const run = async (format: ExportFormat): Promise<void> => {
    setBusy(format); setSaid(undefined);
    try {
      const made = (await client.invoke("trajectory.export", { id, format, texts } as never)) as unknown as Made;
      downloadBytes(made.name, Uint8Array.from(atob(made.base64), (c) => c.charCodeAt(0)), made.mediaType);
      setSaid({ words: `Saved as ${made.name}. That it was exported is on record.`, hash: made.hash });
    } catch (e) { setSaid({ words: capabilityErrorMessage(e), bad: true }); }
    setBusy(undefined);
  };
  return (
    <>
      <button ref={button} type="button" className="obs-export" popoverTarget={panel}>Export</button>
      <div ref={box} id={panel} popover="auto" className="obs-export-panel" role="group" aria-label="Export this trajectory" onBeforeToggle={(e) => { if (e.newState === "open") { place(); setSaid(undefined); } }}>
        {CHOICES.map((c) => (
          <button key={c.format} type="button" disabled={busy !== undefined} onClick={() => void run(c.format)}>
            <b>{busy === c.format ? "Writing it…" : c.title}</b><span>{c.words}</span>
          </button>
        ))}
        <label><input type="checkbox" checked={texts} onChange={(e) => setTexts(e.target.checked)} /><span>Include what was sent and what came back<small>Titles, commands and file names always go along. Secrets are replaced.</small></span></label>
        {said && <p role={said.bad ? "alert" : "status"} className={said.bad ? "is-bad" : undefined}>{said.words}{said.hash && <code>{said.hash}</code>}</p>}
      </div>
    </>
  );
}
