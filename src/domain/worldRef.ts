// The one semantic world this Workbench speaks: DomainForge names it from the model that ships with it.
import { readFileSync } from "node:fs";
import { Graph } from "@godspeedai/domainforge";
import { resourcePath } from "../resources.ts";

const ENTRY = "interaction-model.sea";
let known: string | undefined;
/** Worked out once, when it is first asked for: that takes most of a second. */
export function worldRef(): string {
  return (known ??= Graph.worldRefFromIdentityJson("cognate-workbench", Graph.domainModelIdentityJson(ENTRY, JSON.stringify({ [ENTRY]: readFileSync(resourcePath(".sea", "interaction", ENTRY), "utf8") }))));
}
