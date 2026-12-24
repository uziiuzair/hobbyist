#!/usr/bin/env bash
#
# Runs scripts/web-install.sh against a small local repository and checks
# where each run leaves the checkout. No network and no real install: the
# fixture's install.sh only prints a line.
#
#   scripts/test-web-install.sh
#
# It exists because the installer once moved a box that followed main back to
# the last release when it was run a second time (found in the review of PR
# #232). What an existing checkout is on decides what a re-run does, and that
# rule is easy to break without noticing, so each case is spelled out here.

set -euo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/web-install.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null

g() { git -c user.name=test -c user.email=test@example.com -c init.defaultBranch=main "$@"; }

g init -q "$WORK/repo"
cd "$WORK/repo"
printf '#!/usr/bin/env bash\necho INSTALL_REACHED\n' > install.sh
chmod +x install.sh
g add . && g commit -qm one && g tag v0.1.0
echo two > two && g add . && g commit -qm two

# install <checkout dir> [ref]: one run of the installer, ref unset when omitted.
install() {
  (cd "$WORK" && HOBBY_REPO_URL="$WORK/repo" HOBBY_SRC_DIR="$1" HOBBY_REPO_REF="${2-}" bash "$SCRIPT" >/dev/null 2>&1)
}
at() { git -C "$1" rev-parse --short HEAD; }
rev() { git -C "$WORK/repo" rev-parse --short "$1"; }

failed=0
check() {
  if [ "$2" = "$3" ]; then
    echo "ok    $1"
  else
    echo "FAIL  $1 (at $2, expected $3)"
    failed=1
  fi
}

install "$WORK/release"
check "a first install with no ref lands on the latest tag" "$(at "$WORK/release")" "$(rev v0.1.0)"

install "$WORK/main" main
check "a first install with HOBBY_REPO_REF=main lands on main" "$(at "$WORK/main")" "$(rev main)"

install "$WORK/main"
check "a re-run with no ref on a main install stays on main" "$(at "$WORK/main")" "$(rev main)"

(cd "$WORK/repo" && echo three > three && g add . && g commit -qm three)
install "$WORK/main"
check "a re-run with no ref on a main install follows main forward" "$(at "$WORK/main")" "$(rev main)"

(cd "$WORK/repo" && g tag v0.2.0)
install "$WORK/release"
check "a re-run with no ref on a tag install moves to the newest tag" "$(at "$WORK/release")" "$(rev v0.2.0)"

install "$WORK/main" v0.1.0
check "a ref given by name on a main install is obeyed" "$(at "$WORK/main")" "$(rev v0.1.0)"

install "$WORK/main"
check "a re-run with no ref after pinning to a tag moves to the newest tag" "$(at "$WORK/main")" "$(rev v0.2.0)"

exit "$failed"
