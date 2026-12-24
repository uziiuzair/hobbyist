#!/usr/bin/env bash
#
# This is what gets served at https://hobby.sh/install.
#
#   curl -fsSL https://hobby.sh/install | bash
#
# It does as little as it possibly can: check for git, clone the repository,
# and hand over to the install.sh inside it. Everything real lives there, so
# what this file does and what `git clone && ./install.sh` does are the same
# install, and a reader who does not want to pipe a URL into a shell loses
# nothing by cloning instead.
#
# Keeping it small is the point rather than a style preference. This is the one
# file people are asked to trust sight unseen, so it should be short enough to
# read in full in the time it takes to decide.
#
# Deploying: this file is the artifact. Serve it verbatim at hobby.sh/install
# as text/plain. It is in the repository so the served copy has a source of
# truth and a history, and so changes to it are reviewed like any other change.

set -euo pipefail

REPO_URL="${HOBBY_REPO_URL:-https://github.com/uziiuzair/hobbyist.git}"
# Empty means "the latest release", resolved below once git is known to exist.
REPO_REF="${HOBBY_REPO_REF:-}"
SRC_DIR="${HOBBY_SRC_DIR:-$HOME/.hobby/src}"

if [ -t 1 ]; then
  BOLD="$(printf '\033[1m')"; RED="$(printf '\033[31m')"; RESET="$(printf '\033[0m')"
else
  BOLD=""; RED=""; RESET=""
fi

die() {
  printf '\n%serror:%s %s\n' "$RED" "$RESET" "$1" >&2
  if [ $# -gt 1 ]; then printf '\n%s\n' "$2" >&2; fi
  exit 1
}

# Checked here rather than left to install.sh, because otherwise the first
# failure a Windows user sees is a build error rather than an answer. Wording
# matches install.sh's so the two halves read as one program.
case "$(uname -s)" in
  Linux|Darwin) ;;
  *) die "hobby runs on Linux and macOS, and this is $(uname -s)." \
         "One box, one daemon, docker underneath. There is no Windows path today." ;;
esac

command -v git >/dev/null 2>&1 || die "git is not installed." \
  "Install git and run this again:

  Debian/Ubuntu:  sudo apt install git
  Fedora/RHEL:    sudo dnf install git
  macOS:          xcode-select --install"

# Do not redirect stdin here. It is tempting, because piping into bash means
# stdin is the pipe rather than the terminal, so a later prompt would read
# script text instead of a human's answer. Redirecting is the wrong cure:
# bash reads THIS SCRIPT from stdin, one chunk at a time, because a pipe
# cannot be seeked. Replacing fd 0 mid-script means bash looks for the next
# line of the script on the terminal, so every line below is never read and
# never runs. The user sees nothing at all, and gets either a hang or a
# silent exit 0 with nothing installed, depending on the terminal's state.
#
# That bug shipped here and was live on hobby.sh/install. It was not caught
# because the test that "proved" it worked ran with no controlling terminal,
# which is the one case where the guard correctly does nothing. Reproducing
# it needs a real PTY: script -q /dev/null bash -c 'curl ... | bash'
#
# Nothing in the install path reads stdin. install.sh contains no `read` and
# no /dev/tty, and the only prompts in the CLI are hobby rm, hobby queue
# purge, hobby queue rm and hobby studio passwd, none of which the installer
# runs; it runs hobby init, which never prompts.
#
# If a prompt is ever genuinely needed here, use a separate descriptor
# (exec 3</dev/tty, then read -u 3), or do it in install.sh, which bash
# executes from a file and where fd 0 is free.

# A fresh install lands on the latest release tag, the same place
# `hobby update` moves an existing one to, not on whatever main happens to be
# this minute: main moves with every merge, and this install ends up running
# as root on somebody's box. HOBBY_REPO_REF=main still asks for main by name.
# A repository with no release tags (a fork, a local mirror) falls back to it.
#
# An existing install that follows a branch keeps following it. Without this,
# a box installed from main and updated by running this script again was
# moved back to the last release, below a store its newer code had already
# migrated. `hobby update` and a tag install both leave the checkout on no
# branch at all, so being on one means somebody asked for it by name.
if [ -z "$REPO_REF" ] && [ -d "$SRC_DIR/.git" ]; then
  REPO_REF="$(git -C "$SRC_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
fi
if [ -z "$REPO_REF" ]; then
  REPO_REF="$(git -c versionsort.suffix=- ls-remote --tags --refs --sort=v:refname "$REPO_URL" 'v*' 2>/dev/null \
    | tail -n 1 | sed 's|.*refs/tags/||')" || REPO_REF=""
  [ -n "$REPO_REF" ] || REPO_REF="main"
fi

if [ -d "$SRC_DIR/.git" ]; then
  # Already installed: this is an upgrade. Fetch and hard-reset rather than
  # pull, because a merge conflict in a directory the user never edits on
  # purpose is a dead end they did not ask to be in.
  printf '%s==>%s Updating %s\n' "$BOLD" "$RESET" "$SRC_DIR"
  # The hard reset below is safe only if this is actually our checkout. On an
  # unrelated repository that someone happens to keep at this path, it would
  # destroy their work without asking.
  ORIGIN_URL="$(git -C "$SRC_DIR" remote get-url origin 2>/dev/null || true)"
  # Matched whole, not by substring: this branch ends in `reset --hard`, and
  # "any URL with hobbyist in it" is not proof the checkout is ours.
  case "$ORIGIN_URL" in
    "$REPO_URL"|"${REPO_URL%.git}"|"${REPO_URL%.git}.git") ;;
    git@github.com:uziiuzair/hobbyist|git@github.com:uziiuzair/hobbyist.git) ;;
    ssh://git@github.com/uziiuzair/hobbyist|ssh://git@github.com/uziiuzair/hobbyist.git) ;;
    *) die "$SRC_DIR is a git checkout, but its origin is not hobbyist." \
           "origin is: ${ORIGIN_URL:-(none)}

  Refusing to touch it. Install somewhere else:

    HOBBY_SRC_DIR=~/somewhere-else bash <(curl -fsSL https://hobby.sh/install)" ;;
  esac
  # A ref can be a branch or a tag (the docs promise both). `origin/<ref>`
  # only ever exists for a branch, so a tag re-run used to die with
  # "ambiguous argument 'origin/v0.1.0'" (issue #135). Fetch tags too, then
  # reset to the tag if that is what the ref names.
  git -C "$SRC_DIR" fetch --quiet --tags origin "$REPO_REF" || die "could not fetch from $REPO_URL."
  #
  # A tag leaves the checkout on no branch and a branch leaves it on that
  # branch, which is what the check above reads on the next run. A plain
  # `reset --hard` to a tag kept the old branch name pointing at it, so an
  # install pinned to a release looked like one following main. --force
  # discards local edits to tracked files, as the reset did.
  if git -C "$SRC_DIR" rev-parse --quiet --verify "refs/tags/$REPO_REF^{commit}" >/dev/null 2>&1; then
    git -C "$SRC_DIR" -c advice.detachedHead=false checkout --quiet --force --detach "refs/tags/$REPO_REF" \
      || die "could not update $SRC_DIR."
  else
    git -C "$SRC_DIR" checkout --quiet --force -B "$REPO_REF" "origin/$REPO_REF" || die "could not update $SRC_DIR."
  fi
else
  [ -e "$SRC_DIR" ] && die "$SRC_DIR exists and is not a git checkout." \
    "Move it aside, or set HOBBY_SRC_DIR to install somewhere else."
  printf '%s==>%s Cloning into %s\n' "$BOLD" "$RESET" "$SRC_DIR"
  mkdir -p "$(dirname "$SRC_DIR")"
  git -c advice.detachedHead=false clone --quiet --branch "$REPO_REF" "$REPO_URL" "$SRC_DIR" \
    || die "could not clone $REPO_URL." "Check the network and try again."
fi

[ -x "$SRC_DIR/install.sh" ] || die "$SRC_DIR/install.sh is missing or not executable." \
  "This should not happen with a clean clone. Remove $SRC_DIR and try again."

# exec, not call: the installer becomes this process, so its exit status is the
# one the user's shell sees and nothing here can swallow a failure.
exec "$SRC_DIR/install.sh"
