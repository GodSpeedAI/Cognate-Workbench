# Reproduce the composition run

Use isolated checkouts of the three feature branches. This example assumes sibling directories named Horizon, cognate and cognate-workbench. Run the commands from their parent. Use Bun 1.4, Node, jq, util-linux script, Playwright Chromium and a Linux shell. No SDK release is required for this development run.

```bash
set -eu
(cd cognate && bun install --frozen-lockfile --ignore-scripts)
(cd Horizon && bun install --frozen-lockfile)
(cd cognate-workbench && bun install --frozen-lockfile)
bash cognate/packages/ui-astryx/stage-composition.sh Horizon cognate-workbench
(cd Horizon && bun run build:desk)
```

The two installed consumers still use their locked npm versions. The staging script adds the unreleased composition files and exports to these disposable installs only. Reapply after installing. Do not build a release from these installations. Buf postinstall was unavailable during this run. Ignoring scripts in Cognate is sufficient for this UI path and does not qualify protobuf generation.

For interactive use, run `bun run dev` inside each app after staging. In Workbench choose a workspace and open **Freeform & Flow**. In Horizon pair with the local desk and use **Freeform & Flow** above the open view.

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
(cd cognate-workbench && node scripts/composition.mjs)
```

The driver uses an ephemeral browser context and the same pairing form as a person. It verifies both shells, split editing, relaunch, a separate notebook, labeled links, file drops, opening the source, dark preference, System updates and a native Atlas route. Axe scans the dark composition region only. The last workload measures 50 authored notes and 40 links with one scripted pan. Timing includes browser automation overhead. No model is provisioned.

The driver saves an editable native-atlas.json via **Keys → Download local copy**. Choose **Restore copy** and select this file to make a new local notebook. Use Fit all, Next stop, then Flow to follow the frame reference. This path accepts small self-contained snapshots. File references and attributed agent drafts are deliberately ineligible. Do not rely on a browser profile for backups.

## Optional live text proposal

Use a fresh disposable Horizon test home and terminal log as above on port 4652. Keep the loopback key private. Set HZ_TTY_LOG to that terminal log and HORIZON_AGENT_KEY_FILE to that instance's key path. Run only with a fresh test profile. This driver clears the test notebook on reuse. The CLI sees two synthetic sentences. Use an already configured free router and deny tools.

```bash
umask 077
export OPENCODE_RESPONSE="$R/response.jsonl" TEST_PROFILE="$R/proposal-browser"
OPENCODE_CONFIG_CONTENT='{"permission":{"*":"deny"}}' opencode run --standalone --agent plan --model openrouter/openrouter/free --format json 'No tools. Here are two synthetic notes for an exploratory workspace. A: Discover material. B: Explain the choice. Suggest a short relationship label and a one-sentence revision of B. Return only one plain English line.' > "$OPENCODE_RESPONSE"
(cd cognate-workbench && node scripts/composition-proposal.mjs)
```

The test driver takes the first plain text answer and submits it to the existing Horizon agent panel endpoint. It checks anonymous rejection and authenticated delivery, then exercises owner review, recovery and panel insertion. This isolates the model call from application data. It does not exercise autonomous agent edits or prove composer-to-model routing.
