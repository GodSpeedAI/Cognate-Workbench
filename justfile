# Standalone Cognate Workbench commands
setup:
    bun install

dev:
    bun run dev

typecheck:
    bun run typecheck

test:
    bun run test

# One CI shard of the suite, balanced by ci/test-timings.json; measured durations land in
# .tmp/test-timings.json (merge the shard files into ci/test-timings.json to rebalance).
# The limit only ends a test that hangs. Healthy ones take up to 15 s on a busy runner, so it is well above that.
test-shard shard total:
    mkdir -p .tmp/evidence
    cp ci/test-timings.json .tmp/test-timings.json
    bun test --timeout 45000 --shard={{shard}}/{{total}} --timings .tmp/test-timings.json --update-timings --reporter=junit --reporter-outfile=.tmp/evidence/junit.xml test

# One line per test from junit XML (bun or pytest) into <out>/tests.txt: (pass)/(skip)/(todo)/(fail), and the skip inventory alone in
# <out>/skips.txt. Each file names the tested revision. Fails if no test is found: an empty log is not evidence.
evidence-lines out +junit:
    #!/usr/bin/env python3
    import os, pathlib, sys, xml.etree.ElementTree as ET
    lines = []
    def walk(node, suites):
        for child in node:
            if child.tag == "testsuite":
                name = child.get("name") or ""
                walk(child, suites if name in (child.get("file"), "pytest") else suites + [name])
            elif child.tag == "testcase":
                skipped = child.find("skipped")
                failed = child.find("failure") is not None or child.find("error") is not None
                state = "fail" if failed else "pass" if skipped is None else "todo" if skipped.get("message") == "TODO" else "skip"
                where = [child.get("file"), *suites] if child.get("file") else [child.get("classname") or ""]
                lines.append(f"({state}) " + " > ".join([*where, child.get("name") or ""]).replace("\n", " "))
    for path in """{{junit}}""".split():
        if os.path.exists(path):
            walk(ET.parse(path).getroot(), [])
        else:
            print(f"evidence: no junit file at {path}", file=sys.stderr)
    out = pathlib.Path("{{out}}")
    out.mkdir(parents=True, exist_ok=True)
    head = f"# tested revision {os.environ.get('GITHUB_SHA', 'local')}\n"
    skips = [line for line in lines if line.startswith(("(skip)", "(todo)"))]
    (out / "tests.txt").write_text(head + "".join(line + "\n" for line in lines))
    (out / "skips.txt").write_text(head + "".join(line + "\n" for line in skips))
    print(f"evidence: {len(lines)} tests, {len(skips)} skipped or todo")
    sys.exit(0 if lines else 1)

# The real-bubblewrap proof, as a REQUIRED run (COGNATE_REQUIRE_BWRAP=1: a skip is a failure). Build the pinned patched launcher and its
# attestation first (`just setup-bubblewrap`), export COGNATE_BWRAP_TEST_ATTESTATION and COGNATE_BWRAP_PATH from it, and have PostgreSQL up.
setup-bubblewrap:
    scripts/setup-bubblewrap.sh

test-containment:
    scripts/test-containment.sh

# The live SEA-Forge / RealityTrace / SWE_SEED suites as a required run (0 skips). Needs scripts/setup-sea-stack.sh's binaries in the environment.
test-authority-settlement:
    scripts/test-authority-settlement.sh

# The joined recursive proof (SEA-Forge#118) as a required run (0 skips); writes .tmp/joined-proof/*.json qualification evidence.
test-joined-proof:
    scripts/test-joined-proof.sh

verify:
    ./.tmp/pg0/pg0 start --name cognate-dev || true
    bun run verify

smoke:
    bun run test:smoke

# Zero-grant guard for the desktop shell (desktop-native-completion B2): no capability
# files may ship, and a generated capability manifest must be empty. Build the shell
# first for the full check (`bun run tauri build --debug --no-bundle`).
tauri-guards:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -d src-tauri/capabilities ] && [ -n "$(ls -A src-tauri/capabilities 2>/dev/null)" ]; then
        echo "FAIL: src-tauri/capabilities must stay empty (zero-grant posture):" >&2
        ls -la src-tauri/capabilities >&2
        exit 1
    fi
    if [ -f src-tauri/gen/schemas/capabilities.json ]; then
        bun -e 'const c = await Bun.file("src-tauri/gen/schemas/capabilities.json").json();
            if (Object.keys(c).length > 0) { console.error("FAIL: generated Tauri capability manifest is not empty:", JSON.stringify(c)); process.exit(1); }
            console.log("tauri-guards: generated capability manifest empty (zero-grant)")'
    else
        echo "tauri-guards: no generated manifest present (build the shell first for the full check)"
    fi

# Packaged-shell smoke harness (desktop-native-completion B2). Args pass through to
# scripts/qualify-tauri.sh; paths with spaces are not supported by just's interpolation —
# copy such a deb to a space-free name first (the Tauri deb's name carries the productName's
# space until B5's package-identity fix). Examples:
#   just tauri-smoke --shell src-tauri/target/debug/cognate-workbench-shell
#   just tauri-smoke --bundle /tmp/shell.deb --xvfb
#   just tauri-smoke --bundle /tmp/shell.deb --coexist /tmp/cli.deb
tauri-smoke *ARGS:
    bash scripts/qualify-tauri.sh {{ARGS}}

# Full RealityTrace integration tests require the pinned SXR CLI.
# Installs into this repository only; no global Rust packages are changed.
setup-realitytrace:
    cargo install realitytrace --version 0.7.0 --locked --root .tmp/realitytrace

# Pinned DomainForge CLI (stack lockstep version, test/support/domainforge.ts) for the SEA format fidelity test.
# This is its documented crates.io install, kept inside the checkout; scripts/setup-sea-stack.sh is the other
# source of the same 0.25.1+ CLI (GitHub release asset) used by the live suites.
setup-domainforge:
    cargo install domainforge-core --version 0.25.1 --features cli --locked --root .tmp/domainforge

# Local pg0 installation is opt-in. Workbench also supports an external PostgreSQL URL.
db-setup:
    bun scripts/setup-pg0.ts

db-up:
    ./.tmp/pg0/pg0 start --name ${COGNATE_PG0_NAME:-cognate-dev}

db-status:
    ./.tmp/pg0/pg0 info --name ${COGNATE_PG0_NAME:-cognate-dev}

db-down:
    ./.tmp/pg0/pg0 stop --name ${COGNATE_PG0_NAME:-cognate-dev}

# Convergent governed execution #205: pin the integration baseline and record the run manifest.
# Prepare the isolated workspace from the recorded refs (refuses on a ref that does not resolve),
# freeze a run manifest, then verify a built workspace against it. See integration/README.md.
integration-prepare dir=".tmp/integration":
    bun scripts/run-manifest.ts prepare --dir {{dir}}

# kind is isolated-run (may precede publication) or rollout (may not).
integration-manifest dir=".tmp/integration" kind="isolated-run" out=".tmp/integration/run-manifest.json":
    bun scripts/run-manifest.ts manifest --dir {{dir}} --kind {{kind}} --out {{out}}

integration-verify manifest dir=".tmp/integration":
    bun scripts/run-manifest.ts verify --manifest {{manifest}} --dir {{dir}}

