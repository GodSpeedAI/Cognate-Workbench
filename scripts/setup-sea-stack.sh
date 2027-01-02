#!/usr/bin/env bash
# Provide the real SEA-Forge / RealityTrace / DomainForge / SWE_SEED binaries the live authority and settlement suites need (J-SEA-FORGE-AUTHORITY,
# J-SW01-SETTLEMENT, J-SW02-PROOF-CONTRACT) from PINNED, VERIFIED sources, into .tmp/sea-stack. Linux x86_64 (the CI runner) and aarch64
# (the ARM64 remote worker): the released RealityTrace and DomainForge assets carry one digest per architecture, selected below.
#   - SEA-Forge: downloaded from the published GitHub release asset (verified against the SHA-256 committed below) for
#     `sea-forge-server` and `sea-forge`, avoiding a cold Rust server build in CI. When `SEA_STACK_NEED_SEAMS=1` (default),
#     ONLY the `sea-forge-cli --features test-seams` binary is built from the pinned full commit SHA with `--locked`.
#   - RealityTrace, DomainForge: the published GitHub release asset, accepted only if its SHA-256 equals the digest committed below.
#   - SWE_SEED publishes no release: built from the pinned full commit SHA (the checkout is refused unless HEAD equals it) with `--locked`.
# Prints `NAME=/absolute/path` lines (SEA_FORGE_SERVER_BIN, SEA_FORGE_RECEIPT_BIN, [SEA_FORGE_RECEIPT_SEAMS_BIN], REALITYTRACE_BIN, SWE_SEED_BIN, WB_DOMAINFORGE_BIN) on stdout; progress goes to stderr.
# No credentials are used: the sources are public and fetched anonymously. To bump a pin, change the version and digest together.
set -euo pipefail

SEA_FORGE_VERSION=0.15.0
SEA_FORGE_REV=a497f00902c8c92fe75bac88583755cb1f5017e9   # SEA-Forge v0.15.0
SEA_STACK_NEED_SEAMS="${SEA_STACK_NEED_SEAMS:-1}"
REALITYTRACE_VERSION=0.7.0
DOMAINFORGE_VERSION=0.25.1                                                              # minimum compatible 0.25.x (>=0.25.1, <0.26.0)
SWE_SEED_REV=a783e87525e28514d7f79257821113f6929b47fe   # SWE_SEED 0.2.0

# One digest per architecture, from the release's SHA256SUMS (SF 0.15.0, RT 0.7.0, DF 0.25.1).
case "$(uname -m)" in
  x86_64|amd64)
    SF_ARCH=x86_64-unknown-linux-gnu
    SF_SHA256=cd3fa4468f891937ee40040599b0afa8a73e4b11a41487ce7973ee099ed9d552   # sea-forge-0.15.0-x86_64-unknown-linux-gnu.tar.gz
    RT_ARCH=x86_64-unknown-linux-gnu
    RT_SHA256=82b1c2353c6be67b075bb1f3a8933c7206c32ef476256cd71d74986f08697cda   # realitytrace-0.7.0-x86_64-unknown-linux-gnu.tar.gz
    DF_ARCH=x86_64-unknown-linux-gnu
    DF_SHA256=0593295f57855d1329cd053b8dde4a91aa36de47cd42f42dd9e96c9be2aa1047   # domainforge-0.25.1-x86_64-unknown-linux-gnu.tar.gz
    ;;
  aarch64|arm64)
    SF_ARCH=aarch64-unknown-linux-gnu
    SF_SHA256=2e356bb74dcd30fc36316fe56d751fa9197a9f03ba645a66c6f153771ab4daf4   # sea-forge-0.15.0-aarch64-unknown-linux-gnu.tar.gz
    RT_ARCH=aarch64-unknown-linux-gnu
    RT_SHA256=30de0205991cf4d9df3210424728afeeb3f26fbc25887c3249319cc7f1fe08db   # realitytrace-0.7.0-aarch64-unknown-linux-gnu.tar.gz
    DF_ARCH=aarch64-unknown-linux-gnu
    DF_SHA256=7e73ecbdaebe4f68bc8de46657e92c00fd8b19661f21024b744c08a1e12ed2a3   # domainforge-0.25.1-aarch64-unknown-linux-gnu.tar.gz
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

# SEA-Forge: download pre-built release binaries (SHA-256 verified) instead of compiling sea-forge-server from source.
sf="$(release_asset SEA-Forge "v$SEA_FORGE_VERSION" "sea-forge-$SEA_FORGE_VERSION-$SF_ARCH" "$SF_SHA256" sea-forge-server)"
sf_cli="$(dirname "$sf")/sea-forge"
[ -x "$sf_cli" ] || { say "sea-forge CLI missing from sea-forge-$SEA_FORGE_VERSION-$SF_ARCH.tar.gz"; exit 1; }
# Only joined-proof needs the test-only fault seam CLI (SEA_FORGE_RELAY_TEST_FAULT).
seams=""
if [ "$SEA_STACK_NEED_SEAMS" = "1" ]; then
  seams="$out/sea-forge-$SEA_FORGE_REV/sea-forge-seams"
  if [ ! -x "$seams" ]; then
    src="$out/sea-forge-src"
    rm -rf "$src"; mkdir -p "$src"
    say "building sea-forge-seams at $SEA_FORGE_REV"
    git -C "$src" init --quiet
    git -C "$src" fetch --quiet --depth 1 https://github.com/GodSpeedAI/SEA-Forge.git "$SEA_FORGE_REV"
    git -C "$src" checkout --quiet --detach FETCH_HEAD
    [ "$(git -C "$src" rev-parse HEAD)" = "$SEA_FORGE_REV" ] || { say "SEA-Forge checkout is not $SEA_FORGE_REV"; exit 1; }
    (cd "$src" && CARGO_TARGET_DIR="$out/sea-forge-$SEA_FORGE_REV/target" cargo build --release --locked -p sea-forge-cli --features test-seams >&2)
    mkdir -p "$(dirname "$seams")"
    cp "$out/sea-forge-$SEA_FORGE_REV/target/release/sea-forge" "$seams"
    rm -rf "$out/sea-forge-$SEA_FORGE_REV/target"
    rm -rf "$src"
  fi
fi
rt="$(release_asset RealityTrace "realitytrace-v$REALITYTRACE_VERSION" "realitytrace-$REALITYTRACE_VERSION-$RT_ARCH" "$RT_SHA256" realitytrace)"
df="$(release_asset DomainForge "v$DOMAINFORGE_VERSION" "domainforge-$DOMAINFORGE_VERSION-$DF_ARCH" "$DF_SHA256" domainforge)"
df_ver="$("$df" --version)"
echo "$df_ver" | grep -Eq '^domainforge 0\.25\.([1-9][0-9]*)$' || { say "domainforge must be >=0.25.1, <0.26.0 (got: $df_ver)"; exit 1; }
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
echo "SEA_FORGE_RECEIPT_BIN=$sf_cli"
if [ -n "$seams" ]; then echo "SEA_FORGE_RECEIPT_SEAMS_BIN=$seams"; fi
echo "REALITYTRACE_BIN=$rt"
echo "SWE_SEED_BIN=$swe"
echo "WB_DOMAINFORGE_BIN=$df"
