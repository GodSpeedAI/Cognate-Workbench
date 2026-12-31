// The DomainForge CLI the live SEA-Forge tests use to compute the world ref. The ref digest includes the
// producer version, so the CLI must be the same domainforge-core version the server is built on, or the
// server answers `cep_world_refused: unknown world`. The lockstep version matches verify.yml and
// docs/sea-forge-authority.md; `just setup-domainforge` installs it into .tmp/domainforge.
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DOMAINFORGE_LOCKSTEP = "0.25.1";

const PINNED = join(import.meta.dir, "../../.tmp/domainforge/bin/domainforge");

/** WB_DOMAINFORGE_BIN, else the pinned checkout copy, else `domainforge` on PATH. */
export const DOMAINFORGE_BIN = process.env.WB_DOMAINFORGE_BIN ?? (existsSync(PINNED) ? PINNED : "domainforge");

/** Returns true iff `versionText` reports a DomainForge version in `>=0.25.1, <0.26.0`. */
export function isSupportedDomainforgeVersion(versionText: string): boolean {
  const m = /^domainforge\s+(\d+)\.(\d+)\.(\d+)$/.exec(versionText.trim());
  if (!m) return false;
  return Number(m[1]) === 0 && Number(m[2]) === 25 && Number(m[3]) >= 1;
}

/** Fails fast with the fix spelled out when the CLI is outside >=0.25.1, <0.26.0. */
export function assertDomainforgeLockstep(bin: string = DOMAINFORGE_BIN): void {
  let version: string;
  try {
    const out = Bun.spawnSync([bin, "--version"]);
    version = out.exitCode === 0 ? out.stdout.toString().trim() : `unavailable (exit ${out.exitCode})`;
  } catch (error) {
    version = `unavailable (${error instanceof Error ? error.message : String(error)})`;
  }
  if (!isSupportedDomainforgeVersion(version)) {
    throw new Error(
      `DomainForge CLI ${bin} reports "${version}", but the live SEA-Forge tests need domainforge >=${DOMAINFORGE_LOCKSTEP}, <0.26.0 ` +
      `(the world ref includes the producer version, so an incompatible version makes the server refuse with "unknown world"). ` +
      `Run \`just setup-domainforge\` or set WB_DOMAINFORGE_BIN to a >=${DOMAINFORGE_LOCKSTEP}, <0.26.0 CLI.`,
    );
  }
}
