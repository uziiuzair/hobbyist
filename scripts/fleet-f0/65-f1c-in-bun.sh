#!/usr/bin/env bash
#
# The libraries F1c added, in a compiled Bun binary (ADR 0024 decision 12:
# "whether two libraries work inside the compiled Bun binary is checked").
# The sibling of 60-x509-in-bun.sh, through the daemon's own code:
#
#   jose            the fleet document, EdDSA with the Ed25519 fleet CA key
#                   (packages/cli/src/daemon/fleet/document.ts)
#   age-encryption  the recovery key and an encrypted export (recovery.ts)
#   bun:sqlite      Headscale's database copied with VACUUM INTO (export.ts)
#   node:tls        the fleet listener's client certificates (listener.ts)
#
#   1. bun build --compile bun/f1c-check.ts with the host's Bun ($BUN,
#      default ~/.bun/bin/bun), run from a folder with no node_modules.
#   2. The same inside each image in BUN_IMAGES (default oven/bun:1.3.14,
#      the version install.sh pins), as a Linux binary. BUN_IMAGES= skips it.
#   3. The `age` command (Ubuntu's package) opens what the binary encrypted,
#      with the recovery key file it wrote: the format is age's own.
#
# Needs a built tree (`npx tsc --build`) for @hobby.sh/core and
# @hobby.sh/proxy, and Docker for steps 2 and 3.

F0_SUITE=f1c
. "$(dirname "$0")/lib.sh"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
BUN="${BUN:-$HOME/.bun/bin/bun}"
BUN_IMAGES="${BUN_IMAGES-oven/bun:1.3.14}"
UBUNTU_IMAGE="${UBUNTU_IMAGE:-ubuntu:24.04}"

[ -f "$ROOT/packages/proxy/dist/src/index.js" ] || { echo "build the tree first: npx tsc --build" >&2; exit 2; }

# report <label> <output>: one PASS or FAIL per line the binary printed.
report() {
  local label="$1" out="$2" line
  while IFS= read -r line; do
    case "$line" in
      ok\ *) pass "[$label] ${line#ok }" ;;
      FAIL\ *) fail "[$label] ${line#FAIL }" ;;
    esac
  done <<< "$out"
}

setup

hdr "1. host Bun: $("$BUN" --version 2>/dev/null || echo missing)"
if ! "$BUN" --version >/dev/null 2>&1; then
  fail "no Bun at $BUN"
elif out="$("$BUN" build --compile "$HERE/bun/f1c-check.ts" --outfile "$WORK/f1c-check" 2>&1)"; then
  pass "bun build --compile :: $(printf '%s' "$out" | tail -n 1)"
  # See 60-x509-in-bun.sh: macOS 27 kills a binary from Bun 1.3.5 until it
  # is signed again ad hoc.
  if [ "$(uname -s)" = Darwin ]; then codesign --force -s - "$WORK/f1c-check" >/dev/null 2>&1 && note "macOS: re-signed the binary ad hoc"; fi
  out="$(cd "$WORK" && ./f1c-check "$WORK/host" 2>&1)" || true
  report host "$out"
else
  fail "bun build --compile :: $out"
fi

for image in $BUN_IMAGES; do
  hdr "2. $image, compiled and run as a Linux binary"
  label="${image##*:}"
  mkdir -p "$WORK/img-$label"
  out="$(docker run --rm --name "$(cname "bun-$RANDOM")" -u "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$ROOT:/repo:ro" -v "$WORK/img-$label:/out" -w /out "$image" \
    sh -c "cd /tmp && bun build --compile /repo/scripts/fleet-f0/bun/f1c-check.ts --outfile /tmp/f1c-check >/dev/null && ./f1c-check /out" 2>&1)" || true
  if printf '%s' "$out" | grep -q '^ok '; then report "$label" "$out"; else fail "[$label] $(printf '%s' "$out" | tail -n 3 | tr '\n' ' ')"; fi
done

hdr "3. the age command opens what the binary encrypted"
for dir in "$WORK"/host "$WORK"/img-*; do
  [ -f "$dir/sealed.age" ] || continue
  label="$(basename "$dir")"
  expect_ok "[$label] age -d -i recovery.key sealed.age" \
    docker run --rm --name "$(cname "age-$RANDOM")" -v "$dir:/x:ro" "$UBUNTU_IMAGE" \
    sh -c 'apt-get update -qq >/dev/null && apt-get install -y -qq age >/dev/null 2>&1 && age -d -i /x/recovery.key /x/sealed.age | grep -qx "the authority, in one archive"'
done

summary
