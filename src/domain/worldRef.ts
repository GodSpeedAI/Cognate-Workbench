// The one semantic world this Workbench speaks: DomainForge names it from the model that ships with it.
import { readFileSync } from "node:fs";
import { Graph } from "@godspeedai/domainforge";
import { resourcePath } from "../resources.ts";

const MAX_MODEL = 400_000;
/** DomainForge reads the text here, and it has to be the very model that `ref` names. Says no with the reason. */
export function readsAs(ref: string, file: string, text: string): void {
  if (!/^[\w.-]{1,100}\.sea$/.test(file) || text.length > MAX_MODEL) throw new Error("The model that came with this organization cannot be read here. Nothing was kept");
  let identity: string;
  try { identity = Graph.domainModelIdentityJson(file, JSON.stringify({ [file]: text })); } catch (e) { throw new Error(`DomainForge does not accept the model that came with this organization: ${String((e as Error).message ?? e).slice(0, 300)}`); }
  try { Graph.verifyWorldRef(ref, identity); } catch { throw new Error("This organization was not made from the model that came with it. Nothing was kept"); }
}

const ENTRY = "interaction-model.sea";
let known: string | undefined;
/** Worked out once, when it is first asked for: that takes most of a second. */
export function worldRef(): string {
  return (known ??= Graph.worldRefFromIdentityJson("cognate-workbench", Graph.domainModelIdentityJson(ENTRY, JSON.stringify({ [ENTRY]: readFileSync(resourcePath(".sea", "interaction", ENTRY), "utf8") }))));
}
