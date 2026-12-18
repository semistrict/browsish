#!/usr/bin/env bash
# Moves browsish onto cladefs release TAG, all at once, so that the collector reads the bucket
# layout the daemon writes:
#   - pins cladefsd-linux-amd64 and cladefsctl-linux-amd64 in every Dockerfile that ADDs them
#     (browsish's runtime and boot images, and cladefs-probe), by the release's SHA256SUMS;
#   - vendors the release's collector (cladefs-gc-collector.tar.gz) into cladefs-gc/vendor and
#     records the tag and the archive's SHA-256 in cladefs-gc/vendor/RELEASE.
#
#   scripts/update-cladefs.sh TAG     (a cladefs release, such as cladefs-1a2b3c4d)
set -euo pipefail

tag=${1:?usage: update-cladefs.sh TAG (a cladefs release, such as cladefs-1a2b3c4d)}
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
base="https://github.com/semistrict/cladefs/releases/download/$tag"

tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT

curl -fsSL "$base/SHA256SUMS" -o "$tmp/SHA256SUMS"
sum_of() {
  local sum
  sum=$(awk -v a="$1" '$2 == a { print $1 }' "$tmp/SHA256SUMS")
  [[ -n $sum ]] || { echo "update-cladefs.sh: release $tag's SHA256SUMS names no $1" >&2; exit 1; }
  printf '%s' "$sum"
}

# The collector: checked against SHA256SUMS before anything is replaced.
asset=cladefs-gc-collector.tar.gz
curl -fsSL "$base/$asset" -o "$tmp/$asset"
want=$(sum_of "$asset")
have=$(shasum -a 256 "$tmp/$asset" | awk '{ print $1 }')
[[ $want == "$have" ]] || { echo "update-cladefs.sh: $asset is $have, SHA256SUMS says $want" >&2; exit 1; }
mkdir "$tmp/vendor"
tar -xzf "$tmp/$asset" -C "$tmp/vendor"
find "$tmp/vendor" -type d -exec chmod 0755 {} +
find "$tmp/vendor" -type f -exec chmod 0644 {} +
for f in collector.ts r2-bridge.ts wasm/gc_wasm.js wasm/gc_wasm_bg.wasm; do
  [[ -f $tmp/vendor/$f ]] || { echo "update-cladefs.sh: $asset holds no $f" >&2; exit 1; }
done
printf '%s %s\n' "$tag" "$have" > "$tmp/vendor/RELEASE"

# The binaries: each `ADD --checksum=sha256:... .../releases/download/TAG/ASSET` block rewritten.
pins=()
for bin in cladefsd-linux-amd64 cladefsctl-linux-amd64; do
  pins+=("$bin=$(sum_of "$bin")")
done
python3 - "$tag" "${pins[@]}" "$root/Dockerfile" "$root/Dockerfile.boot" "$root/cladefs-probe/Dockerfile" <<'EOF'
import re, sys
tag, rest = sys.argv[1], sys.argv[2:]
pins = dict(a.split("=", 1) for a in rest if "=" in a and not a.startswith("/"))
files = [a for a in rest if a.startswith("/")]
block = re.compile(
    r"ADD --checksum=sha256:[0-9a-f]{64}( \\\n\s+https://github\.com/semistrict/cladefs/releases/download/)"
    r"cladefs-[0-9a-z]+/([a-z0-9-]+)")
for path in files:
    text = open(path).read()
    def pin(m):
        asset = m.group(2)
        if asset not in pins:
            sys.exit(f"update-cladefs.sh: {path} ADDs {asset}, which this script does not pin")
        return f"ADD --checksum=sha256:{pins[asset]}{m.group(1)}{tag}/{asset}"
    new, n = block.subn(pin, text)
    if n == 0:
        sys.exit(f"update-cladefs.sh: {path} ADDs no cladefs release binary")
    open(path, "w").write(new)
    print(f"{path}: {n} binaries pinned to {tag}")
EOF

dir="$root/cladefs-gc/vendor"
rm -rf "$dir"
mv "$tmp/vendor" "$dir"
echo "cladefs-gc/vendor: $tag ($have)"
