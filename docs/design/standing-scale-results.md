# Standing-Work Scale Benchmark Results (`SCALE-1`..`SCALE-6`, `SEA-Forge#331`)

> **Honest Scope & Disclaimer**
> Every participant in these benchmarks is a **fixed program** (`modelCalls: 0`). These results measure coordination, authority, evidence, and settlement machinery only, and make **no claim** about large-scale collective model thinking quality.

## Environment & Revisions

- **Cognate-Workbench base**: `28fe8bf2bf838b6144a1380170435beee8ae5486` (branch `fix/fed-331-scale`).
- **SEA-Forge server**: `fc-326/sea-rs` (`5016653e`, zero crate changes vs `origin/main` `2a13d5e0`).
  - Debug build used for matched `SCALE-6` BEFORE/AFTER comparisons (`--authority=on`).
  - Release build (`cargo build --release -p sea-forge-server`) used for the complete 5-size `SCALE-1..5` dataset.
- **DomainForge lockstep**: `domainforge 0.23.0` (verified by `assertDomainforgeLockstep`).
- **Harness**: `scripts/standing-scale.ts` + `scripts/standing-scale-lib.ts`. Every interaction has non-null `evidence` on the settlement step (`"fact comparison recorded"`), distinct working vs settlement roles (`selfSettledDetail`), mandatory mandate `evidence: "evidence_recorded = true"` (`mandateEvidenceMet`), and **30 unauthorized agent `mandate.observe` calls interleaved directly into legitimate event traffic** (strictly verified via `isAuthorizationDenial()`).
- **Pre-seeding note (`30,000-on-rel`)**: Creating all 3,000 teams from scratch through `sea-forge-server` exceeded 13 minutes at ~38% progress (`~22,873` `request-admission-actor-*` ledger dirs and `176 MB` `cognate-authority/entries.jsonl`, with `authority p50` growing from `3.7 ms` at 1 team to `18.1 ms` at 300 teams). Therefore `30,000-on-rel` uses `--seed-preexisting`: pre-existing teams `0..2979` are seeded into the durable SQLite store before starting the governed server, and **every measured phase** (`joining` the final 20 teams `2980..2999`, `asleepCold`, `asleep`, all 30 events + 30 interleaved unauthorized calls, redelivery, evidence/settlement checks, and `attention`) runs live under real release `sea-forge-server`. `30-on-rel-seeded` uses the exact same harness mode (`seedPreexistingOffline: true`) for apples-to-apples `SCALE-4` ratios.

## `SCALE-1`: 3 to 30,000 Participants (Real Release `sea-forge-server`, Evidence & Coordination ON)

All runs execute `events = 30` legitimate events + `30` interleaved unauthorized agent requests + `30` redeliveries. Every run passed `eventLedger.ok = true` (`30/30` settled exactly once, `0` missing, `0` duplicated, `0` repeated on redelivery) and `modelCalls = 0`.

| Participants (Teams) | `workloadSignature` (prefix) | Mode | Throughput ev/s (`p50/p95/p99/max`) | Queue ms (`p50/p95/p99/max`) | Event ms (`p50/p95/p99/max`) | Coordination ms (`p50/p95/p99/max`) | Authority ms (`p50/p95/p99/max`) |
| ---: | --- | --- | --- | --- | --- | --- | --- |
| 3 (1) | `sha256:33d0c360f5b2` | standard | 7.08 / 7.56 / 7.56 / 7.56 | 45.39 / 53.56 / 53.88 / 53.88 | 44.72 / 53.44 / 53.73 / 53.73 | 97.20 / 113.56 / 115.80 / 115.80 | 3.73 / 4.95 / 6.13 / 8.61 |
| 30 (3) | `sha256:920f8ecb9ef2` | standard | 7.05 / 7.81 / 7.81 / 7.81 | 45.41 / 59.80 / 64.59 / 64.59 | 45.06 / 59.54 / 64.44 / 64.44 | 101.91 / 136.79 / 154.44 / 154.44 | 3.91 / 5.51 / 7.19 / 24.26 |
| 300 (30) | `sha256:e869a7122710` | standard | 3.33 / 4.30 / 4.30 / 4.30 | 89.08 / 140.76 / 148.12 / 148.12 | 88.94 / 140.36 / 147.69 / 147.69 | 201.25 / 360.22 / 388.49 / 388.49 | 7.16 / 16.59 / 36.42 / 100.59 |
| 3,000 (300) | `sha256:053fcc3cb530` | scenarios | 2.13 / 2.20 / 2.20 / 2.20 | 156.88 / 179.15 / 181.27 / 181.27 | 156.31 / 179.00 / 181.14 / 181.14 | 313.69 / 359.02 / 400.61 / 400.61 | 18.07 / 22.59 / 69.01 / 209.32 |
| 30,000 (3,000) | `sha256:1f986163369f` | seeded | 5.72 / 6.24 / 6.24 / 6.24 | 58.20 / 64.06 / 64.94 / 64.94 | 58.09 / 63.98 / 64.84 / 64.84 | 121.19 / 136.17 / 144.63 / 144.63 | 4.88 / 6.10 / 7.65 / 13.49 |

*Why `30,000` (seeded) had lower authority latency than `3,000` (unseeded)*: `3,000` executed 300 full team setups through `sea-forge-server` first, growing its `cognate-authority` JSONL stream and `request-admission-actor-*` directories; `30,000` (seeded) executed only 20 live team setups + workload under `sea-forge-server` (`13.67 MB` SEA-Forge ledger dir). Comparisons are restricted strictly to identical `workloadSignature`s.

## `SCALE-2` & `SCALE-5`: Separate Costs, Useful Work, Burden, Resources & Mixed Unauthorized Traffic

| Run | Indep. Settled / Useful+Ev | Reads / Writes / Msgs per case | KB / case | CPU ms / case | Coord / Admin ratio* | Authority calls (err, caller-wait CPU ms*, SF MB) | Evidence (CPU ms, p95 ms) | Settlement (CPU ms, p95 ms) | Max Endpoint RSS MB | WB Storage MB (after setup / Δ workload) | Mixed Unauth Denied |
| --- | :---: | :---: | ---: | ---: | :---: | --- | --- | --- | ---: | --- | :---: |
| `3-on-rel` | 30 / 30 | 45.60 / 23 / 2 | 37.11 | 72.75 | 2.18 / 0.28 | 753 (0, 608.29, n/a) | 0.39 / 0.03 | 0.33 / 0.02 | 211.09 | 4.16 / +3.23 | 30/30 |
| `30-off` | 30 / 30 | 45.23 / 23 / 2 | 25.70 | 97.03 | 2.46 / 0.00 | 0 (0, 0, 0) | 2.53 / 0.13 | 1.47 / 0.08 | 227.20 | 4.29 / +2.64 | 30/30 |
| `30-on-rel` | 30 / 30 | 44.77 / 23 / 2 | 25.72 | 72.34 | 2.22 / 0.28 | 753 (0, 615.97, n/a) | 0.50 / 0.06 | 0.69 / 0.06 | 202.04 | 4.28 / +2.63 | 30/30 |
| `30-on-rel-seeded` | 30 / 30 | 44.03 / 23 / 2 | 25.72 | 71.71 | 2.18 / 0.28 | 753 (0, 608.99, 9.99) | 0.59 / 0.03 | 0.66 / 0.04 | 207.61 | 4.28 / +2.65 | 30/30 |
| `300-on-rel` | 30 / 30 | 44.63 / 23 / 2 | 26.20 | 128.50 | 2.39 / 0.29 | 753 (0, 1116.49, n/a) | 1.61 / 0.23 | 1.88 / 0.18 | 214.17 | 5.85 / +2.66 | 30/30 |
| `3000-off` | 30 / 30 | 44.93 / 23 / 2 | 41.00 | 136.65 | 2.30 / 0.00 | 0 (0, 0, 0) | 3.21 / 0.34 | 1.95 / 0.17 | 286.00 | 28.07 / +4.10 | 30/30 |
| `3000-on-scenarios-rel`* | 30 / 30 | 44.03 / 23 / 2 | 41.62 | 77.40 | 2.03 / 1.02 | 1646 (1, 2374.47, n/a) | 2.67 / 0.16 | 12.83 / 0.12 | 205.65 | 28.27 / +4.28 | 30/30 |
| `30000-off-cohort` | 30 / 30 | 44.60 / 23 / 2 | 63.25 | 46.46 | 2.45 / 0.00 | 0 (0, 0, 0) | 2.40 / 0.10 | 2.92 / 0.11 | 327.08 | 642.46 / +5.75 | 30/30 |
| `30000-on-rel` | 30 / 30 | 44.63 / 23 / 2 | 61.60 | 78.08 | 2.11 / 0.30 | 753 (0, 701.75, 13.67) | 1.97 / 0.21 | 1.86 / 0.13 | 341.54 | 637.29 / +5.75 | 30/30 |

\*`3000-on-scenarios-rel` includes the 5 stress/recovery scenarios in `separateCosts.authority` (`calls: 1646`, `errors: 1` from the single injected degradation failure, `adminR: 1.02`). The historical `caller-wait CPU ms` / `admin` ratio columns in the table above reflect Bun `process.cpuUsage()` elapsed while waiting on `decide()`, not isolated `sea-forge-server` CPU; the updated harness reports `serverProcCpuMs` via `/proc/<pid>/stat` (or `null` when unavailable) and closes workload authority counters before redelivery/scenarios. Similarly, `Max Endpoint RSS MB` is the maximum of start/end phase RSS samples, not a continuous OS high-water mark. All runs recorded `humanInterventions: 0`, `otherErrors: 0`, `admitted: 0`, `casesCreated: 0` for mixed unauthorized traffic. `seaForgeStorageBytes` (`SF MB`) was added to the harness after the earlier `3/30/300/3000` runs and is recorded directly on `30-on-rel-seeded` (`9.99 MB`) and `30000-on-rel` (`13.67 MB`).

### Producing evidence and settling, apart from SEA-Forge (2027-01-01)

30 cases each, with SEA-Forge 0.15.0 as released and without it. Here the work itself is measured: the step that keeps the evidence and the step that settles, each while it runs. The table above measures the checks made afterwards.

| Participants | SEA-Forge | Decisions: number / p50 ms / p95 ms / server CPU ms | Producing evidence: p50 ms / p95 ms / CPU ms | Settling: p50 ms / p95 ms / CPU ms |
| ---: | :---: | --- | --- | --- |
| 30 | on | 630 / 3.23 / 5.83 / 1840 | 0.024 / 0.114 / 0.40 | 0.017 / 0.145 / 0.93 |
| 30 | off | none | 0.025 / 0.035 / 0.35 | 0.017 / 0.041 / 0.49 |
| 300 | on | 630 / 3.40 / 6.05 / 2000 | 0.026 / 0.154 / 0.62 | 0.015 / 0.023 / 0.67 |
| 300 | off | none | 0.029 / 0.089 / 0.51 | 0.016 / 0.065 / 0.54 |
| 3000 | on | 630 / 3.21 / 6.26 / 1990 | 0.025 / 0.050 / 0.46 | 0.016 / 0.125 / 3.03 |
| 3000 | off | none | 0.027 / 0.080 / 0.46 | 0.015 / 0.053 / 0.49 |

Nearly all of the cost is in the decisions. Both steps are fixed programs that compare facts, so these are the costs of the machinery; a person or a model that checks something takes its own time. CPU is added up over all 30 cases, and at these sizes one pause of the process shows in it.

## `SCALE-3`: Stress & Recovery Scenarios at 3,000 Participants (`3000-on-scenarios-rel`, Real Release `sea-forge-server`)

| Scenario | Outcome (`eventLedger.ok`) | Missing / Duplicated | Recovery / Drain / Reconcile ms | Notes |
| --- | :---: | :---: | ---: | --- |
| `burst` (20 concurrent events) | `true` | 0 / 0 | 6,883.46 | All 20 settled once |
| `contention` (5 concurrent on same mandate) | `true` | 0 / 0 | 1,766.22 | Serialized cleanly, 0 lost/dup |
| `backpressure` (10 events on `open=2` mandate) | `true` | 0 / 0 | 3,875.26 | Drained cleanly, 0 dropped |
| `degraded` (injected `sea-forge-server` failure) | `true` | 0 / 0 | 548.12 | `failClosedRefused: true`; recovered cleanly |
| `recovery` (fresh `StandingWork` instance restart) | `true` | 0 / 0 | 370.27 | Reconciled from durable store alone |

## `SCALE-4`: Communication Ratios (`30,000` vs `30`) & Existing-Team Cohort `p95`

| Mode | Metric | 30 participants | 30,000 participants | Ratio | Limit |
| --- | --- | ---: | ---: | ---: | :---: |
| `--authority=off` | Reads / settled case | 45.233 | 44.600 | **0.986×** | ≤ 1.5× |
| `--authority=off` | Writes / settled case | 23.000 | 23.000 | **1.000×** | ≤ 1.5× |
| `--authority=off` | Messages / settled case | 2.000 | 2.000 | **1.000×** | ≤ 1.5× |
| `--authority=on` (release, seeded) | Reads / settled case | 44.033 | 44.633 | **1.014×** | ≤ 1.5× |
| `--authority=on` (release, seeded) | Writes / settled case | 23.000 | 23.000 | **1.000×** | ≤ 1.5× |
| `--authority=on` (release, seeded) | Messages / settled case | 2.000 | 2.000 | **1.000×** | ≤ 1.5× |

*Existing cohort of 3 teams' `p95` event latency as additional teams join (`30000-off-cohort`, AFTER fix)*:
- 3 teams (30): `156.61 ms` (first cold turn)
- 30 teams (300): **`52.16 ms`**
- 300 teams (3,000): **`95.35 ms`**
- 3,000 teams (30,000): **`67.20 ms`** (down from **`596.51 ms`** BEFORE fix — **8.9× faster**)

## `SCALE-6`: Dominant Bottleneck, Fix & Matched BEFORE vs AFTER Results

### Dominant Bottleneck Found
`StandingWork.settle()` (`src/institutions/mandates.ts`) scanned **all 64 duty shards, every mandate record, and every institution in `registryThread`** on every cold start and after any error (`this.#agreed.delete(tenant)`). At just 3,000 participants (300 teams), `asleepCold` executed **2,772 reads** (`218.61 ms` off / `423.04 ms` on), driving `perSettledCase.reads` to **`135.5` (`2.90×` of `30-off`)** and violating `SCALE-4`'s `1.5×` ceiling.

### Fix Implemented (Zero Weakening of Authority, Settlement, or Recovery)
Added optional, backward-compatible `dirtyMandates`, `dutiesSynced`, and `tiedBackfilled` fields to `Work` (`workThread`), plus separate `#doubted` tracking:
- `keep()` and `edit()` durably record `dirtyMandates[mandateId] = true` **before** writing `mandateThread`.
- `entered()` clears `dirtyMandates[mandateId]` in its existing `this.index()` write when `!needsEnlist`, and strictly **after** all `enlist`/`conflicts`/`looks` writes complete when `needsEnlist` is true.
- On clean restarts, `settle()` reconciles **only** `dirtyMandates`, all `work.open` cases, all `work.signals`, and all `work.matters` (`O(dirty + open + signals + matters)`).
- Explicit `doubt()` / `alone()` errors and legacy pre-upgrade stores lacking `dutiesSynced`/`tiedBackfilled` continue to perform the full duty/institution reconciliation (`J-STOPS` preserved 100%).

### Matched BEFORE vs AFTER (Identical `workloadSignature`s & Identical Binaries)

| Workload (`workloadSignature`) | Metric | BEFORE | AFTER | Delta |
| --- | --- | ---: | ---: | --- |
| `3000-off` (`sha256:8fc9f09bb`) | `asleepCold.reads` / `ms` | 2,772 / 218.61 ms | **5 / 10.00 ms** | **554× fewer reads, 21.9× faster** |
| `3000-off` (`sha256:8fc9f09bb`) | `perSettledCase.reads` | 135.50 (`2.90×`) | **44.93 (`0.99×`)** | **Fixed `SCALE-4` failure** |
| `3000-off` (`sha256:8fc9f09bb`) | `event p99` | 230.93 ms | **104.58 ms** | **2.2× lower tail spike** |
| `3000-on-scenarios` (debug, `sha256:053fcc3cb`) | `asleepCold.reads` / `ms` | 2,772 / 423.04 ms | **5 / 4.15 ms** | **554× fewer reads, 101.9× faster** |
| `3000-on-scenarios` (debug, `sha256:053fcc3cb`) | `recovery.reconcileMs` | 1,206.66 ms | **650.43 ms** (`370.27 ms` rel) | **1.86× faster** (`3.26×` rel) |
| `3000-on-scenarios` (debug, `sha256:053fcc3cb`) | `event p99` | 516.90 ms | **311.54 ms** | **1.66× lower tail spike** |
| `30000-off-cohort` (`sha256:320d09183`) | Existing-cohort `p95` at 3,000 teams | 596.51 ms | **67.20 ms** | **8.9× faster** |

### Honest Trade-offs & Remaining Follow-up Storage Findings
1. **Steady-state write overhead**: Write-ahead `dirtyMandates` tracking adds `+3` writes per settled case (`20 -> 23`, constant `1.000×` ratio from `30` to `30,000`), which raised steady-state `30-off` `event p50` from `11.05 ms` to `21.19 ms` while eliminating the `O(N)` cold-start and restart-recovery spikes.
2. **Serialized write payload (`kb/case`) & setup storage (Workbench)**: `kb/case` grew `2.395×` (`25.72 -> 61.60 KB`, `on`) / `2.461×` (`25.70 -> 63.25 KB`, `off`) because `dutiesThread(shard)` holds ~47 mandates/shard at 3,000 teams vs 1 at 3 teams. Setup storage reached `637–642 MB` at 3,000 teams primarily because `registryThread` rewrote the full ID array on every `institution.propose` (`joining.kb`: `7.64 KB` at 1 team → `163.78 KB` at 3,000 teams).
   - **Follow-up fix (paged registry, `REGISTRY_PAGE_SIZE = 32`)**: Moving newly proposed institutions onto append-only `registry-page:<n>` threads (preserving legacy inline `registryThread.ids` untouched for zero-migration compatibility, bumping `head.pages` before writing a new page for crash safety) reduced `30,000`-participant (`3,000`-team, `--authority=off`) `joining.kb` from **`163.78 KB` → `34.66 KB` (4.7× smaller)** and total setup storage from **`642.46 MB` → `266.02 MB` (2.4× smaller, -376.4 MB)** while keeping `asleepCold.reads = 5`, `asleep.reads = 1`, `perSettledCase.writes = 23`, `messages = 2`, and `eventLedger.ok = true` (`30/30`). (`dutiesThread(shard)` `kb/case` remains `60.89 KB`.)
3. **SEA-Forge ledger scaling**: From-scratch setup of 3,000 teams through `sea-forge-server` grew `cognate-authority/entries.jsonl` to `176 MB` and ~22,873 `request-admission-actor-*` directories by ~38% progress, increasing `authority_decide` `p50` from `3.7 ms` (1 team) to `18.1 ms` (300 teams). Documented honestly as a separate `SEA-Forge` ledger-scaling follow-up.

## Reproducing

```bash
# Unit & recovery regression suite (includes O(dirty) cold settle test + dirtyMandates crash test)
bun test test/scale-governance.test.ts test/J-STOPS.test.ts test/J-MANDATE.test.ts

# Scale benchmark (replace SEA_FORGE_SERVER_BIN and COGNATE_BWRAP_TEST_ATTESTATION with local paths)
bun scripts/standing-scale.ts 30 30 --authority=off
bun scripts/standing-scale.ts 3000 30 --authority=off
bun scripts/standing-scale.ts 30000 30 --authority=off --cohort
SEA_FORGE_SERVER_BIN=... COGNATE_BWRAP_TEST_ATTESTATION=... bun scripts/standing-scale.ts 3 30 --authority=on
SEA_FORGE_SERVER_BIN=... COGNATE_BWRAP_TEST_ATTESTATION=... bun scripts/standing-scale.ts 30 30 --authority=on
SEA_FORGE_SERVER_BIN=... COGNATE_BWRAP_TEST_ATTESTATION=... bun scripts/standing-scale.ts 300 30 --authority=on
SEA_FORGE_SERVER_BIN=... COGNATE_BWRAP_TEST_ATTESTATION=... bun scripts/standing-scale.ts 3000 30 --authority=on --scenarios
SEA_FORGE_SERVER_BIN=... COGNATE_BWRAP_TEST_ATTESTATION=... bun scripts/standing-scale.ts 30 30 --authority=on --seed-preexisting
SEA_FORGE_SERVER_BIN=... COGNATE_BWRAP_TEST_ATTESTATION=... bun scripts/standing-scale.ts 30000 30 --authority=on --seed-preexisting
```
