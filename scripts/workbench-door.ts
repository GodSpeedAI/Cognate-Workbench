/** How a sensor reaches Workbench: the same client everybody uses, with an access key kept in a file that only its owner can read. */
import { readFileSync, statSync } from "node:fs";
import { createClient } from "@godspeedai/cognate-client";
import type { Json } from "@godspeedai/cognate-events";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport } from "@godspeedai/cognate-protocol-connect-bun";

export interface Signal { readonly source: string; readonly type: string; readonly key: string; readonly facts: Readonly<Record<string, string | number>> }
export interface Door { observe(s: Signal): Promise<void>; duties(): Promise<readonly Json[]>; close(): void }

export function openWorkbench(url: string, keyFile: string): Door {
  if (statSync(keyFile).mode & 0o077) throw new Error(`Others can read ${keyFile}. Make it private first (chmod 600)`);
  const key = (): string => readFileSync(keyFile, "utf8").trim();
  const client = createClient({ service: createRemoteRuntimeService(connectTransport(url), key), caller: { actor: { id: "operator", kind: "user" }, tenant: "local" } });
  return {
    async observe(s) { await client.invoke("mandate.observe", { source: s.source, type: s.type, eventId: s.key, facts: s.facts } as unknown as Json); },
    async duties() { return ((await client.invoke("mandate.list", {})) as { mandates?: Json[] }).mandates ?? []; },
    close: () => client.close(),
  };
}
