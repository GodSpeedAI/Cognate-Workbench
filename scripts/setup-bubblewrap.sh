#!/usr/bin/env bash
# Build the patched Bubblewrap the real-containment tests need (docs/bubblewrap-fixture-provenance.md) and write the host attestation
# JSON they read. Builds the official containers/bubblewrap v0.12.0 release and REFUSES unless the tag resolves to the pinned source commit,
# so the "patched" claim (GHSA-pxhw-h44j-8pfx / CVE-2026-87766 fixed in v0.12.0) is checked, not assumed. Installs nothing system-wide.
# Needs: git, meson, ninja, gcc, pkg-config, libcap headers (on Ubuntu: apt-get install meson ninja-build libcap-dev pkg-config git gcc).
#   scripts/setup-bubblewrap.sh [OUT_DIR]      default .tmp/bubblewrap ; prints OUT_DIR/attestation.json on the last line
set -euo pipefail
out="${1:-.tmp/bubblewrap}"
commit=2a76602a8c71f36c1527cf9fc3417d9149822e0c        # v0.12.0 (annotated tag 014a04330642e5c870418beb621532cb896e0002)
mkdir -p "$out"; out="$(cd "$out" && pwd)"
if [ ! -d "$out/src/.git" ]; then git clone --quiet --depth 1 --branch v0.12.0 https://github.com/containers/bubblewrap.git "$out/src"; fi
head="$(git -C "$out/src" rev-parse HEAD)"
[ "$head" = "$commit" ] || { echo "setup-bubblewrap: v0.12.0 resolves to $head, not the pinned $commit; refusing" >&2; exit 1; }
if [ ! -x "$out/build/bwrap" ]; then
  meson setup --wipe "$out/build" "$out/src" -Dtests=false -Dman=disabled -Dselinux=disabled --prefix="$out/install" >/dev/null
  ninja -C "$out/build" >/dev/null
fi
version="$("$out/build/bwrap" --version)"
[ "$version" = "bubblewrap 0.12.0" ] || { echo "setup-bubblewrap: built binary reports '$version'" >&2; exit 1; }
sha="$(sha256sum "$out/build/bwrap" | cut -d' ' -f1)"
bun_exe="$(bun -e 'console.log(process.execPath)')"
cat > "$out/attestation.json" <<JSON
{
  "executablePath": "$out/build/bwrap",
  "provenance": {
    "operatorVerified": true,
    "binarySha256": "$sha",
    "version": "bubblewrap 0.12.0 (official signed v0.12.0 source build)",
    "source": "https://github.com/containers/bubblewrap/releases/tag/v0.12.0; annotated tag 014a04330642e5c870418beb621532cb896e0002 -> commit $commit (checked by scripts/setup-bubblewrap.sh); NEWS.md identifies the fix for GHSA-pxhw-h44j-8pfx / CVE-2026-87766.",
    "patchedCve202687766": true
  },
  "runtimeRoots": ["/usr/bin", "/usr/lib", "/lib", "/lib64"],
  "bunExecutable": "$bun_exe"
}
JSON
echo "$out/attestation.json"
