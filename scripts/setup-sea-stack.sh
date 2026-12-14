#!/usr/bin/env bash
# Provide the real SEA-Forge / RealityTrace / DomainForge / SWE_SEED binaries the live authority and settlement suites need (J-SEA-FORGE-AUTHORITY,
# J-SW01-SETTLEMENT, J-SW02-PROOF-CONTRACT) from PINNED, VERIFIED sources, into .tmp/sea-stack. Linux x86_64 (the CI runner) and aarch64
# (the ARM64 remote worker): the released RealityTrace and DomainForge assets carry one digest per architecture, selected below.
#   - SEA-Forge: built from the pinned full commit SHA (the checkout is refused unless HEAD equals it) with `--locked`. It must be
#     built, not downloaded: the world-ref digest includes the DomainForge producer version, so a released server built on an older
#     domainforge-core answers `cep_world_refused: unknown world` to a world a 0.23.0 CLI derived. Building the pinned source keeps the
#     server on the same lockstep as test/support/domainforge.ts.
#   - RealityTrace, DomainForge: the published GitHub release asset, accepted only if its SHA-256 equals the digest committed below.
#   - SWE_SEED publishes no release: built from the pinned full commit SHA (the checkout is refused unless HEAD equals it) with `--locked`.
# Prints `NAME=/absolute/path` lines (SEA_FORGE_SERVER_BIN, REALITYTRACE_BIN, SWE_SEED_BIN, WB_DOMAINFORGE_BIN) on stdout; progress goes to stderr.
# No credentials are used: the sources are public and fetched anonymously. To bump a pin, change the version and digest together.
set -euo pipefail

SEA_FORGE_REV=bccaf6f58ebd7bec6196b39e6620b8a2d71d03d3   # SEA-Forge main: #249/#252/#253 (receipt attestation proof D1', actor-scoped ids, recovery)
REALITYTRACE_VERSION=0.6.1
DOMAINFORGE_VERSION=0.23.0                                                              # the stack lockstep (test/support/domainforge.ts)
SWE_SEED_REV=737f0b344591cd13a4f9008e652b02285223e0d9

# One digest per architecture, from the release's SHA256SUMS (RT 0.6.1, DF 0.23.0).
case "$(uname -m)" in
  x86_64|amd64)
    RT_ARCH=x86_64-unknown-linux-gnu
    RT_SHA256=b0e9f0b6c6d522e3d90e9ade6b1bec33caceac688ce2f7e96a0848ecc4a5bf58   # realitytrace-0.6.1-x86_64-unknown-linux-gnu.tar.gz
    DF_ARCH=x86_64-unknown-linux-gnu
    DF_SHA256=d3cfa34b3ca10dafefabcf5175af68fdd05fea33912ee562b6f5dbfc6761c114   # domainforge-0.23.0-x86_64-unknown-linux-gnu.tar.gz
    ;;
  aarch64|arm64)
    RT_ARCH=aarch64-unknown-linux-gnu
    RT_SHA256=3f432b4a058ab645826b04540a7eb6e79c6275f834291345a93ab4def7cebd9c   # realitytrace-0.6.1-aarch64-unknown-linux-gnu.tar.gz
    DF_ARCH=aarch64-unknown-linux-gnu
    DF_SHA256=bd156dc1de710321213b190b94cfcd4b2a7f4575a8f8b25e642ff7bc20e63f3d   # domainforge-0.23.0-aarch64-unknown-linux-gnu.tar.gz
    ;;
  *) echo "setup-sea-stack: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="${SEA_STACK_DIR:-$root/.tmp/sea-stack}"
mkdir -p "$out"
say() { echo "setup-sea-stack: $*" >&2; }

# release_asset <repo> <tag> <asset-base> <sha256> <binary-in-archive>  -> echoes the verified binary path
release_asset() {
  local repo="$1" tag="$2" base="$3" sha="$4" bin="$5" dir="$out/$3"
  if [ ! -x "$dir/$base/$bin" ]; then
    rm -rf "$dir"; mkdir -p "$dir"
    say "downloading $base.tar.gz"
    # --fail: an HTTP error is an error, not a saved error page. The digest check below is the trust anchor, not the transport.
    curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 3 -o "$dir/$base.tar.gz" "https://github.com/GodSpeedAI/$repo/releases/download/$tag/$base.tar.gz"
    echo "$sha  $dir/$base.tar.gz" | sha256sum -c - >&2 || { say "SHA-256 mismatch for $base.tar.gz; refusing it"; rm -rf "$dir"; exit 1; }
    tar -xzf "$dir/$base.tar.gz" -C "$dir"
  fi
  [ -x "$dir/$base/$bin" ] || { say "$bin missing from $base.tar.gz"; exit 1; }
  echo "$dir/$base/$bin"
}

# SEA-Forge: the cache key in CI is this revision, so a hit means the binary was built from exactly it.
sf="$out/sea-forge-$SEA_FORGE_REV/target/release/sea-forge-server"
# Reuse only a complete set: the server, the regular CLI AND the seams CLI. Any missing one rebuilds all three.
if [ ! -x "$sf" ] || [ ! -x "$out/sea-forge-$SEA_FORGE_REV/sea-forge" ] || [ ! -x "$out/sea-forge-$SEA_FORGE_REV/sea-forge-seams" ]; then
  src="$out/sea-forge-src"
  rm -rf "$src"; mkdir -p "$src"
  say "building sea-forge-server at $SEA_FORGE_REV"
  git -C "$src" init --quiet
  git -C "$src" fetch --quiet --depth 1 https://github.com/GodSpeedAI/SEA-Forge.git "$SEA_FORGE_REV"
  git -C "$src" checkout --quiet --detach FETCH_HEAD
  [ "$(git -C "$src" rev-parse HEAD)" = "$SEA_FORGE_REV" ] || { say "SEA-Forge checkout is not $SEA_FORGE_REV"; exit 1; }
  (cd "$src" && CARGO_TARGET_DIR="$out/sea-forge-$SEA_FORGE_REV/target" cargo build --release --locked -p sea-forge-server -p sea-forge-cli >&2)
  # The CLI again with the test-only fault seam (SEA_FORGE_RELAY_TEST_FAULT), kept as a separate file: only the receipt-recovery qualification uses it.
  cp "$out/sea-forge-$SEA_FORGE_REV/target/release/sea-forge" "$out/sea-forge-$SEA_FORGE_REV/sea-forge"
  (cd "$src" && CARGO_TARGET_DIR="$out/sea-forge-$SEA_FORGE_REV/target" cargo build --release --locked -p sea-forge-cli --features test-seams >&2)
  cp "$out/sea-forge-$SEA_FORGE_REV/target/release/sea-forge" "$out/sea-forge-$SEA_FORGE_REV/sea-forge-seams"
  rm -rf "$src"
fi
rt="$(release_asset RealityTrace "realitytrace-v$REALITYTRACE_VERSION" "realitytrace-$REALITYTRACE_VERSION-$RT_ARCH" "$RT_SHA256" realitytrace)"
df="$(release_asset DomainForge "v$DOMAINFORGE_VERSION" "domainforge-$DOMAINFORGE_VERSION-$DF_ARCH" "$DF_SHA256" domainforge)"
[ "$("$df" --version)" = "domainforge $DOMAINFORGE_VERSION" ] || { say "domainforge --version is not $DOMAINFORGE_VERSION"; exit 1; }
[ "$("$rt" --version)" = "realitytrace $REALITYTRACE_VERSION" ] || { say "realitytrace --version is not $REALITYTRACE_VERSION"; exit 1; }

# SWE_SEED: the cache key in CI is this revision, so a hit means the binary was built from exactly it.
swe="$out/swe-seed-$SWE_SEED_REV/swe-seed"
if [ ! -x "$swe" ]; then
  src="$out/swe-seed-src"
  rm -rf "$src"; mkdir -p "$src"
  say "building swe-seed at $SWE_SEED_REV"
  git -C "$src" init --quiet
  git -C "$src" fetch --quiet --depth 1 https://github.com/GodSpeedAI/swe_seed.git "$SWE_SEED_REV"
  git -C "$src" checkout --quiet --detach FETCH_HEAD
  [ "$(git -C "$src" rev-parse HEAD)" = "$SWE_SEED_REV" ] || { say "swe_seed checkout is not $SWE_SEED_REV"; exit 1; }
  (cd "$src" && cargo build --release --locked -p swe-seed >&2)
  mkdir -p "$(dirname "$swe")"; cp "$src/target/release/swe-seed" "$swe"
  rm -rf "$src"
fi
"$swe" --help >/dev/null 2>&1 || { say "swe-seed does not run"; exit 1; }

echo "SEA_FORGE_SERVER_BIN=$sf"
echo "SEA_FORGE_RECEIPT_BIN=$out/sea-forge-$SEA_FORGE_REV/sea-forge"
echo "SEA_FORGE_RECEIPT_SEAMS_BIN=$out/sea-forge-$SEA_FORGE_REV/sea-forge-seams"
echo "REALITYTRACE_BIN=$rt"
echo "SWE_SEED_BIN=$swe"
echo "WB_DOMAINFORGE_BIN=$df"
