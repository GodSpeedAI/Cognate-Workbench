// Host composition of governed agent CLIs: the same SEA-Forge client, containment pin, model route,
// secret store and billing ledger the rest of the host uses.
import { readProviderKey } from "../components/providerKey.ts";
import { join } from "node:path";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { GovernedHarness, type GovernedHarnessOptions } from "../agents/harness/governed/host.ts";
import { HARNESS_SPAWN_CAPABILITY } from "../agents/harness/governed/launch.ts";
import { ledgerBilling, type RelayRoute } from "../agents/harness/governed/relay.ts";
import type { LaunchPlan } from "./containedLaunch.ts";
import { profileAuthorize } from "./containedProfileAuthority.ts";
import type { ContainmentConfig } from "./containedWorkspace.ts";
import type { Release } from "./contextRelease.ts";
import type { ExternalAuthority } from "./governance.ts";

export type GovernedHarnessLimits = NonNullable<GovernedHarnessOptions["limits"]>;

/** Where the sandboxes' copies, change sets and set-aside originals live: beside the home, not in it,
 *  because the home is protected from every sandbox and the copies are mounted. */
export const sandboxDirectory = (home: string): string => join(`${home}-agent-sandboxes`);

export function governedHarnessFor(options: {
  readonly authority: ExternalAuthority;
  readonly containment: ContainmentConfig;
  readonly home: string;
  readonly protected: readonly string[];
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly secrets: { get(name: string): Promise<string | undefined> };
  readonly release: Release;
  readonly limits?: GovernedHarnessLimits;
}): GovernedHarness {
  const { authority, containment, getService, systemCaller, release } = options;
  const authorize = profileAuthorize({ authority: authority.client, worldRef: authority.governance.worldRef, actor: systemCaller.actor, tenant: systemCaller.tenant, capability: HARNESS_SPAWN_CAPABILITY });
  return new GovernedHarness({
    directory: sandboxDirectory(options.home),
    launcher: containment.executablePath,
    launcherSha256: containment.provenance.binarySha256,
    runtime: containment.bunExecutable,
    protected: options.protected,
    authorize: async (profileDigest, runId) => {
      await authorize({ executionProfileDigest: profileDigest } as LaunchPlan, profileDigest, { intentId: runId, runId }, profileDigest);
    },
    route: async () => {
      const rows = (await getService().readProjection(systemCaller, { name: "model-config" })).rows;
      return rows.find((r) => r.key === "current" || r.key === `${systemCaller.tenant}/current`)?.value as unknown as RelayRoute | undefined;
    },
    credential: (route) => readProviderKey(options.secrets, route),
    release: (route, content, runId) => release(route, content, { material: "workspace", actor: systemCaller.actor, tenant: systemCaller.tenant, runId }),
    billing: (identity, route) => ledgerBilling(getService(), systemCaller, identity, route),
    ...(options.limits ? { limits: options.limits } : {}),
  });
}
