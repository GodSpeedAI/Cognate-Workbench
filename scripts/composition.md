# Reproduce the composition run

Use isolated checkouts of Horizon and cognate-workbench as sibling directories. Run the commands from their parent. Use Bun 1.4, Node, jq, util-linux script, Playwright Chromium and a Linux shell. Both apps use the published `@godspeedai/cognate-ui-astryx` pinned in their lockfiles.

```bash
set -eu
(cd Horizon && bun install --frozen-lockfile)
(cd cognate-workbench && bun install --frozen-lockfile)
(cd Horizon && bun run build:desk)
```

To try unreleased SDK changes instead, see `stage-composition.sh` in the Cognate `packages/ui-astryx` README. It changes disposable installs only; never build a release from one.

For interactive use, run `bun run dev` inside each app. In Workbench choose a workspace and open **Canvas**. In Horizon pair with the local desk and use **Canvas** above the open view.

## Automated UI run

Use only new local test homes. The test selects a workspace, changes its appearance, and edits the disposable browser's local compositions. Set ATLAS to the historical Horizon screenshots directory in the original checkout. The input files are H-04, H-05, H-06 and H-08. These images were untracked at inspection. The live Horizon terminal log contains a single-use code. Keep it private and outside source control.

```bash
umask 077
export ATLAS="$HOME/projects/Horizon/.agents/reports/ux-atlas/screenshots/horizon"
R="$(mktemp -d)"
export SAMPLE_WORKSPACE="$R/home/sample" HZ_TTY_LOG="$R/terminal.log"
export AXE_PATH="$R/audit/node_modules/axe-core/axe.min.js"
export EVIDENCE_DIR="$R/screenshots"
mkdir -p "$SAMPLE_WORKSPACE" "$R/audit" "$R/state"
cp Horizon/README.md Horizon/AGENTS.md "$SAMPLE_WORKSPACE/"
(cd "$R/audit" && bun add axe-core@4.10.3)
sed -e 's/^port = .*/port = 4651/' -e "s#^runtime_store = .*#runtime_store = \"$R/state/app.sqlite\"#" Horizon/config/horizon.toml > "$R/horizon.toml"
(cd cognate-workbench && HOME="$R/home" COGNATE_NO_WINDOW=1 COGNATE_WORKBENCH_HOME="$R/workbench" PORT=3654 bun run dev) > "$R/workbench.log" 2>&1 &
(cd Horizon && HOME="$R/home" HORIZON_CONFIG="$R/horizon.toml" HORIZON_STORE="$R/state/app.sqlite" HORIZON_SECRET_FILE="$R/state/operator.secret" HORIZON_AGENT_KEY_FILE="$R/state/agent.key" script -qefc 'bun run dev' /dev/null) > "$HZ_TTY_LOG" 2>&1 &
```

Once both local services are ready, run the following in the same shell. Start fresh homes for another run. Stop these development jobs after testing.

```bash
(cd cognate-workbench && JOURNEY_PARTIAL_STACK=1 node scripts/composition.mjs)
```

The driver uses an ephemeral browser context and the same pairing form as a person. It verifies both shells, split editing, relaunch, a separate notebook, labeled links, file cards, opening a file, dark preference, System updates and a native Atlas route. Axe scans the dark composition region only. The last workload measures 50 authored notes and 40 links with one scripted pan. Timing includes browser automation overhead. No model is provisioned.

The driver saves an editable native-atlas.json through **Notebook actions → Save a copy**. Choose **Notebook actions → Open a saved copy…** and select this file to make a new notebook. Use **Present** and **Next stop** to walk the route. This path accepts small self-contained snapshots. File references and attributed agent drafts are deliberately ineligible. Do not rely on a browser profile for backups.

## The connected stack

The journeys stop unless every part of Horizon's desk is connected. A run with parts switched off does not test the product. Set `JOURNEY_PARTIAL_STACK=1` only to look at the workspace alone.

You need these released binaries on `PATH`, at the versions Horizon's CI pins: `sea-forge-server`, `realitytrace`, `domainforge`, `context-kernal` and `swe-seed`. Agent steps also need an attested bubblewrap. Use a setup of its own, never the one you work in:

```bash
umask 077
export HORIZON_SETUPS_BASE="$HOME/.cache/godspeed/fs" HORIZON_SETUP=testing
R="$HORIZON_SETUPS_BASE/testing"
(cd Horizon && bun run scripts/setup-init.ts testing)
```

1. **Agent.** Start the free-model bridge from the Workbench checkout: `BRIDGE_PORT=3199 BRIDGE_CWD="$R/empty" BRIDGE_MODEL=openrouter/nvidia/nemotron-3.5-lightning:free bun run scripts/opencode-bridge.ts`. It answers through your `opencode` CLI with every tool denied, refuses any model that is not free, and reads no key.
2. **Shared cell.** In Horizon, start `bun run ignite --unisolated-development --cell "$R/cell" --workshop <path to this checkout>` once. It adds this product's rulebook to the cell, so one SEA-Forge decides for both, and writes the Workbench's settings to `$R/cell/workshop.json`.
3. **Workbench.** Start it with the environment `bun run scripts/setup-env.ts testing --service workbench` prints (run in Horizon), plus `COGNATE_PROOF_SOURCE=swe_seed`, `SXR_BIN` (the `realitytrace` binary) and `COGNATE_LINUX_CONTAINMENT_CONFIG` (the bubblewrap attestation). **Settings > Governance & evidence** must then say that SEA-Forge decides and that only SWE_SEED contracts count as proof. In Settings > Providers add a custom OpenAI-compatible provider at `http://127.0.0.1:3199/v1`. In Settings > Governance & evidence press **Connect Horizon**.
4. **Reference library.** Run `context-kernal migrate`, start `context-kernal serve`, and send it `tools/call` `ingest_source` for a folder of documents, with both the source and the corpus named `godspeed-docs`. Then add this to `$R/horizon.toml`:

   ```toml
   [context_kernel]
   command = ["context-kernal", "serve", "--database", "<R>/library.db", "--data-dir", "<R>/library-data"]
   corpus_id = "godspeed-docs"
   ```

5. **Records.** Remove the `personal` record source from `$R/horizon.toml`. It reads your own record.
6. **Horizon.** Start the command of step 2 again with the environment for `--service horizon`, keeping its terminal output in a private log. Run `bun run scripts/seed.ts`, then start Horizon again so it reads the agent, workspace and approved task the seed recorded. The seed also declares a SWE_SEED contract for the demo workspace, which settles the agent's work.

Restart Horizon before each journey, because a pairing code works once. Then run, with `WB_PORT`, `HZ_PORT`, `HZ_TTY_LOG`, `SAMPLE_WORKSPACE` and `EVIDENCE_DIR` set:

| Journey | What it covers |
| --- | --- |
| `check-connected.mjs` | Cases, records, a library answer with citations, a step given to a real agent, and the desk's recorded refusal to finish that step itself |
| `check-settled.mjs` | An agent's change in a contained workspace: proposed, approved by a person, proved by a SWE_SEED contract and settled by SEA-Forge |
| `composition.mjs` | Freeform and Flow, saving, restoring, the atlas route and the 50-note workload |
| `check-highlights.mjs` | Source excerpts |
| `check-explorer.mjs` | The Explorer and the editable Viewer |
| `check-branches.mjs` | Relationships, naming and deletion |
| `check-picker.mjs` | Run it on a Workbench **without** SEA-Forge: with governance on, outside CLIs are refused, because their tool calls cannot be governed. Model discovery, and with `TEST_FREE_OPENROUTER=1` a real OpenCode answer |

## Optional live text proposal

Use a fresh disposable Horizon test home and terminal log as above on port 4652. Keep the loopback key private. Set HZ_TTY_LOG to that terminal log and HORIZON_AGENT_KEY_FILE to that instance's key path. Run only with a fresh test profile. It expects an empty notebook, so use a fresh test profile each time. The CLI sees two synthetic sentences. Use an already configured free router and deny tools.

```bash
umask 077
export OPENCODE_RESPONSE="$R/response.jsonl" TEST_PROFILE="$R/proposal-browser"
OPENCODE_CONFIG_CONTENT='{"permission":{"*":"deny"}}' opencode run --standalone --agent plan --model openrouter/openrouter/free --format json 'No tools. Here are two synthetic notes for an exploratory workspace. A: Discover material. B: Explain the choice. Suggest a short relationship label and a one-sentence revision of B. Return only one plain English line.' > "$OPENCODE_RESPONSE"
(cd cognate-workbench && node scripts/composition-proposal.mjs)
```

The test driver takes the first plain text answer and submits it to the existing Horizon agent panel endpoint. It checks anonymous rejection and authenticated delivery, then exercises owner review, recovery and panel insertion. This isolates the model call from application data. It does not exercise autonomous agent edits or prove composer-to-model routing.

## Side-by-side sources

In both apps open **Canvas**, then choose **Files → Explorer** in the secondary pane. In **Explorer**, open a file through the existing workspace tree. **Device files** opens a file selected in your browser. Use **Edit** on local text or **Open for editing** in Device files. The workspace Edit action asks you to select the matching local file in the browser. Verify the path in the native picker. Workbench checks the filename and text, and cannot prove that two identical files have the same absolute path. Save writes only the chosen file. SSH, WSL execution worlds and other remote tree sources remain governed by their existing read-only capability. Files on a WSL share explicitly selected through your own browser are device files.

Select a passage or find a phrase, then choose **Add to canvas**. The excerpt goes to the last focused composition pane. When split, choose the insertion side explicitly in the notebook toolbar. **Open source** on the excerpt returns to Files. **Discuss** prepares an editable question containing the source coordinates. Verify the draft before sending. After a reload an attached revision remains available without restoring write access.

Use a secure context or localhost in desktop Chrome or Edge for disk writes. When the browser cannot provide file handles only reading and excerpting are available. The text import limit is 2 MB and the host workspace read limit remains 512 KiB. Use the existing Config tab for configuration changes.

The browser regression uses isolated seeded hosts on ports 4654 and 3656. Run from the Workbench checkout with `SAMPLE_WORKSPACE` set to the seeded sample folder, `HZ_TTY_LOG` to Horizon's private terminal log, `WB_PORT` and `HZ_PORT` to the two ports, and `EVIDENCE_DIR` to a private output directory. Horizon must have a fresh pairing terminal in verify-cw-horizon. Run `node scripts/check-highlights.mjs`. This mutates the test notebooks. Actual OS permission checks require a separate temporary file and the native picker. Verify cancellation, successful save and external modification before a second save. Never test with a real working file.

## Files and source excerpts

Choose Files → Explorer, expand a folder and select a file. Explorer stays pinned. Use the arrow keys to move between tabs, Delete on a document tab to close it, or right-click for group operations. Refresh checks open resources. Select a passage in the reader and use **Add to canvas** while Freeform or Flow is open. **Open source** returns to that revision's range when still valid. Reader shows saved contents while retaining an edit draft. Save or revert before closing a dirty document.

The Workbench workspace provider uses workspace.files.list and workspace.file.read. For a local workspace, Edit opens the device picker. Select the matching file to grant access to that device file. The browser checks the name and loaded text. It cannot attest an absolute host path. Read-only remote files do not offer this shortcut. Device files also opens individual files and attached copies. The folder icon mounts a separate browser folder where the File System Access API is available.

Both journeys need `Harbour Walk.txt` in the sample folder. `check-explorer.mjs` writes it when it is missing. To seed it by hand, `bun run scripts/seed-composition.ts "$R"` puts it there with the sample notebooks (and the atlas, once `composition.mjs` has saved one in `$R/screenshots`, or give its path as a second argument), for a setup whose folder is named `cw-preview`. Any other setup can copy the text from the `highlight.body` in `scripts/fixtures/harbour-walk.json`.

Use the disposable seeded setup above for check-highlights.mjs. For check-explorer.mjs also set HORIZON_WORKSPACE_ROOT to the disposable sample folder under TEST_PREVIEW/home/sample and HORIZON_WORKSPACE_WRITABLE=1 **only in the test Horizon process**. Workbench must have that same sample selected. The test creates nested README fixtures, 350 small files, test compositions and a new throwaway document for conflict and deletion checks. Restart the disposable Horizon terminal to issue a new pairing code for each driver. Set AXE_JS to the full path of axe-core/axe.min.js to include the six scoped accessibility scans. From this checkout run `node scripts/check-explorer.mjs`. Inspect its scan output as well as the exit status.

## Freeform branches

With disposable services, fresh pairing log and environment from the automated UI setup, run `node scripts/check-branches.mjs` from Workbench. Override WB_PORT and HZ_PORT for alternate loopback test services. The script creates a new notebook in each app and exercises branch authoring, panning, deletion, recovery, routing, persistence and Ask about this up to the composer. These three scripts, `check-branches.mjs`, `check-highlights.mjs` and `check-explorer.mjs`, take `wb` or `hz` to run one app only.

## The integrated journey

`journey-workspace.mjs` runs on the Workbench. It reads a source, quotes it, makes a claim, checks it, builds a model, registers it, submits it to a gate, writes it up and finds it again.

It needs the connected stack above, with RealityTrace and a SEA-Forge cell. For the gate step, install the gate in that cell once. Run this from Horizon:

```bash
bun run scripts/artifact-gate.ts --cell <cell> --sea-forge <the sea-forge beside sea-forge-server>
```

If the script prints a `policy install` command, run it. That makes the new policy active.

Set `WB_PORT` to the Workbench port and `SAMPLE_WORKSPACE` to the sample folder. `EVIDENCE_DIR` is optional and saves a picture after each step. `CHROMIUM` is optional and names the browser to use. Set `JOURNEY_GATE=0` to leave out the gate step. Then run from the Workbench checkout:

```bash
node scripts/journey-workspace.mjs
```
