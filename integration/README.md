# Integration baseline and run manifest

Pins the isolated integration workspace to the reviewed source refs and freezes the run
manifest (GodSpeedAI/SEA-Forge#205, spec #201 "Baseline and acceptance").

- **`baseline.json`** — the reviewed starting refs. Work happens in an isolated workspace
  prepared from these refs; the recorded ref is a full commit SHA (`reviewedRefs` keeps the
  short form the design cites). Bumping a pin means editing this file and committing it.
- **Run manifests are run artifacts, not source.** Write them outside the tree (or under
  `.tmp/`) for a qualification run; do not commit a machine-specific manifest.

The manifest distinguishes:

- an **isolated run** (`--kind isolated-run`) — may precede package publication; and
- a **rollout** (`--kind rollout`) — may not. A rollout is refused when any resolved Cognate
  package did not come from the npm registry (a local `file:`/tarball/workspace identity).

## Commands

```sh
just integration-prepare                      # clone the four repos at the recorded refs into .tmp/integration
just integration-manifest kind=isolated-run   # freeze .tmp/integration/run-manifest.json
just integration-verify .tmp/integration/run-manifest.json   # report every loaded artifact that does not match
```

Raw entry point: `bun scripts/run-manifest.ts <prepare|manifest|verify>`.

- **prepare** resolves every recorded ref first and **refuses, before touching the workspace,
  if any ref does not resolve** — no partial checkout is left behind.
- **manifest** records the commits, lockfile digests, resolved Cognate package identities, the
  bubblewrap binary's version/SHA-256/provenance, host and toolchain versions, and the effective
  execution profile. `--bwrap <path>` / `COGNATE_BWRAP_PATH` (or `COGNATE_BWRAP_TEST_ATTESTATION`
  from `just setup-bubblewrap`) supply the bubblewrap record; `COGNATE_LINUX_CONTAINMENT_CONFIG`
  supplies the effective execution profile.
- **verify** re-reads the built workspace and prints every artifact that does not match the
  manifest, exiting non-zero. Mismatched artifacts are named as `repository:<name>`,
  `lockfile:<repo>:<file>`, `cognate-package:<name>`, `bubblewrap:version`, `bubblewrap:sha256`
  and `execution-profile:sha256`.

## Recorded baseline (2026-12-07)

| Repository | Reviewed ref | Full commit |
| --- | --- | --- |
| SEA-Forge | `10c34d8e` | `10c34d8ea69ea62e5a04897b4286a1d7894c90a3` |
| Cognate | `7eeac555` | `7eeac555faa9b13a88f7f44008c3af26c1858416` |
| Cognate Workbench | `6a0eab15` | `6a0eab15d3d56fc2ce59dbe4cef901ee50210411` |
| RealityTrace | `1151d0b3` | `1151d0b3361a0c839f23b4e5da705d633c64ac40` |

For the qualification run, the paired acceptance fixture's exact bytes are the UTF-8
`{"schemaVersion":1,"name":"sample"}` + line feed (SHA-256
`68fcb1b937f93b023c3eed2dd42a39f2488b9b5040780c01a770084fb4f8e972`) and the expected version 2
file (SHA-256 `15a230cb36af531a3599ca34a125cd98ad1107add9a2d9ac109f627add317254`); see the design
§"Baseline and acceptance". The manifest pins the workspace, not the fixture.
