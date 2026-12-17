# shellcheck shell=bash
# The fleet half of install.sh (ADR 0024; F1 "Installing" in
# docs/fleet/specs/2026-11-23-mesh-and-membership-design.md). Sourced, never
# run: install.sh calls fleet_install after its own steps, and
# scripts/fleet-f0/70-authority-in-docker.sh calls the same function in a
# container, so the test installs exactly what a real box gets.
#
#   fleet_install authority   Headscale (.deb), etcd, tailscale, the etcd unit
#                             and the daemon's unit without docker
#   fleet_install node        etcd and tailscale, and the etcd unit or plist
#
# Versions and checksums come from packages/cli/src/daemon/fleet/releases.ts,
# and the unit and plist from service-files.ts, both through install-files.ts
# run with bun, so they have one source the unit tests also read. A download
# whose SHA-256 does not match is deleted and the install stops.
#
# Needs from the caller: REPO_DIR, and step, note, ok, die and have as
# install.sh defines them. Runs as root. Re-running is safe: a tool already
# at its pinned version is left alone.

FLEET_INSTALL_FILES="packages/cli/src/daemon/fleet/install-files.ts"

fleet_files() { bun "$REPO_DIR/$FLEET_INSTALL_FILES" "$@"; }

fleet_sha256() {
  if have sha256sum; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# fleet_fetch <url> <file> <sha256>: downloads into $FLEET_DL and refuses a
# file whose checksum is not the pinned one.
#
# FLEET_CACHE, when set, is a directory that may already hold the file (the
# Docker checks mount one, so a flaky network does not fail a run). A file
# taken from it is checked against the same pinned checksum as a download.
fleet_fetch() {
  local url="$1" file="$2" want="$3" got
  [ -n "$url" ] || die "there is no pinned build of $file for this box." "See packages/cli/src/daemon/fleet/releases.ts."
  if [ -n "${FLEET_CACHE:-}" ] && [ -f "$FLEET_CACHE/$file" ]; then
    note "taking $file from $FLEET_CACHE"
    cp "$FLEET_CACHE/$file" "$FLEET_DL/$file"
  else
    note "downloading $file"
    curl -fsSL --retry 3 -o "$FLEET_DL/$file" "$url" || die "downloading $url failed." "Check this box can reach it and run this again."
  fi
  got="$(fleet_sha256 "$FLEET_DL/$file")"
  if [ "$got" != "$want" ]; then
    rm -f "$FLEET_DL/$file"
    die "the checksum of $file does not match the pinned one." "Expected $want
got      $got

Nothing from it was installed. A changed release file is a reason to stop,
not to retry: report it at https://github.com/uziiuzair/hobbyist/issues."
  fi
  ok "$file matches its pinned sha256"
}

# version_at_least <v> <min>, by sort -V as install.sh compares bun. A build
# suffix (1.104.7-t1234abcd) is dropped first.
version_at_least() {
  local v="${1%%-*}"
  [ "$(printf '%s\n%s\n' "$2" "$v" | sort -V | head -n1)" = "$2" ]
}

# fleet_tailscale_verdict <v>: supported, newer-than-tested, too-old or
# unknown, as checkTailscaleVersion in releases.ts decides it.
fleet_tailscale_verdict() {
  local v="${1%%-*}"
  case "$v" in
    [0-9]*.[0-9]*.[0-9]*) ;;
    *) echo unknown; return ;;
  esac
  if ! version_at_least "$v" "$TAILSCALE_MIN"; then echo too-old
  elif [ "$v" != "$TAILSCALE_TESTED" ] && version_at_least "$v" "$TAILSCALE_TESTED"; then echo newer-than-tested
  else echo supported; fi
}

fleet_install_etcd() {
  if have etcd && etcd --version 2>/dev/null | grep -q "etcd Version: $ETCD_VERSION\$"; then
    ok "etcd $ETCD_VERSION already installed"
    return
  fi
  fleet_fetch "$ETCD_URL" "$ETCD_FILE" "$ETCD_SHA256"
  local dir="$FLEET_DL/etcd"
  mkdir -p "$dir"
  case "$ETCD_FILE" in
    *.tar.gz) tar -xzf "$FLEET_DL/$ETCD_FILE" -C "$dir" --strip-components 1 ;;
    *.zip) unzip -q -o "$FLEET_DL/$ETCD_FILE" -d "$dir" && mv "$dir"/etcd-*/* "$dir"/ ;;
  esac
  mkdir -p /usr/local/bin
  local bin
  for bin in etcd etcdctl etcdutl; do install -m 0755 "$dir/$bin" "/usr/local/bin/$bin"; done
  ok "etcd $ETCD_VERSION installed in /usr/local/bin"
}

# A tailscale already on the box is refused below the minimum the pinned
# Headscale takes, and kept otherwise: above the newest tested version with a
# warning, since newer is untested rather than known to fail (F8, and the
# spec's amendment of 2026-12-15). With none, Linux gets Tailscale's pinned
# static build with Tailscale's own tailscaled.service.
fleet_install_tailscale() {
  if have tailscale; then
    local v
    v="$(tailscale version 2>/dev/null | head -n1)"
    case "$(fleet_tailscale_verdict "$v")" in
      supported)
        ok "tailscale $v already installed, from $TAILSCALE_MIN to $TAILSCALE_TESTED"
        return ;;
      newer-than-tested)
        ok "tailscale $v already installed"
        note "warning: tailscale $v is newer than $TAILSCALE_TESTED, the newest checked against Headscale $HEADSCALE_VERSION. It is kept; if a join fails, install $TAILSCALE_TESTED."
        return ;;
    esac
    die "tailscale $v is installed, and the fleet's Headscale $HEADSCALE_VERSION takes $TAILSCALE_MIN or newer." \
      "Update tailscale, or remove it and run this again to get $TAILSCALE_VERSION."
  fi
  if [ "$(uname -s)" = Darwin ]; then
    die "tailscale is not installed." "A fleet node on macOS needs Tailscale's open-source tailscaled, $TAILSCALE_MIN or newer ($TAILSCALE_TESTED is the newest checked):

  brew install tailscale
  sudo tailscaled install-system-daemon

Then run this again."
  fi
  fleet_fetch "$TAILSCALE_URL" "$TAILSCALE_FILE" "$TAILSCALE_SHA256"
  local dir="$FLEET_DL/tailscale"
  mkdir -p "$dir"
  tar -xzf "$FLEET_DL/$TAILSCALE_FILE" -C "$dir" --strip-components 1
  install -m 0755 "$dir/tailscale" /usr/bin/tailscale
  install -m 0755 "$dir/tailscaled" /usr/sbin/tailscaled
  # Tailscale's own unit and defaults, as its packages install them.
  install -m 0644 "$dir/systemd/tailscaled.service" /etc/systemd/system/tailscaled.service
  [ -f /etc/default/tailscaled ] || install -m 0644 "$dir/systemd/tailscaled.defaults" /etc/default/tailscaled
  ok "tailscale $TAILSCALE_VERSION installed, with Tailscale's tailscaled.service"
}

# Headscale's .deb ships headscale.service, its user and its config. Its
# postinst starts it on the example config; fleet init rewrites the config.
fleet_install_headscale() {
  have dpkg || die "Headscale is installed from its .deb, and this box has no dpkg." "The fleet authority is a Debian or Ubuntu box."
  if [ "$(dpkg-query -W -f '${Version}' headscale 2>/dev/null || true)" = "$HEADSCALE_VERSION" ]; then
    ok "headscale $HEADSCALE_VERSION already installed"
    return
  fi
  fleet_fetch "$HEADSCALE_URL" "$HEADSCALE_FILE" "$HEADSCALE_SHA256"
  dpkg -i "$FLEET_DL/$HEADSCALE_FILE" >/dev/null || die "dpkg could not install $HEADSCALE_FILE." "Its output is above."
  ok "headscale $HEADSCALE_VERSION installed, with its headscale.service"
}

# Where the root daemon keeps its state, which is where etcd's settings live.
fleet_hobby_home() {
  if [ -n "${HOBBY_HOME:-}" ]; then printf '%s' "$HOBBY_HOME"
  elif [ "$(uname -s)" = Darwin ]; then printf '/var/root/.hobby'
  else printf '/root/.hobby'; fi
}

fleet_write_services() {
  local role="$1" config
  config="$(fleet_hobby_home)/fleet/etcd/etcd.env"
  if [ "$(uname -s)" = Darwin ]; then
    fleet_files etcd-plist /usr/local/bin/etcd "$config" /var/log/hobby-etcd.log > /Library/LaunchDaemons/sh.hobbyist.etcd.plist
    chmod 0644 /Library/LaunchDaemons/sh.hobbyist.etcd.plist
    ok "wrote /Library/LaunchDaemons/sh.hobbyist.etcd.plist (disabled until this box votes)"
    return
  fi
  fleet_files etcd-unit /usr/local/bin/etcd "$config" > /etc/systemd/system/hobby-etcd.service
  ok "wrote /etc/systemd/system/hobby-etcd.service (started once this box votes)"
  if [ "$role" = authority ]; then
    fleet_files authority-unit "${FLEET_HOBBY_BIN:-/usr/local/bin/hobby}" > /etc/systemd/system/hobby.service
    ok "wrote /etc/systemd/system/hobby.service, without docker"
  fi
  # A container or a chroot has no running systemd. The files are still
  # written; there is nothing to reload or start.
  if [ -d /run/systemd/system ]; then
    systemctl daemon-reload
    systemctl enable --now tailscaled.service >/dev/null
    if [ "$role" = authority ]; then systemctl enable --now hobby.service >/dev/null; fi
    ok "systemd reloaded, tailscaled running"
  else
    note "systemd is not running here, so nothing was started"
  fi
}

# fleet_install authority|node
fleet_install() {
  local role="$1" platform
  [ "$(id -u)" = 0 ] || die "installing a fleet node needs root." "Run it again with sudo."
  have bun || die "bun is not on PATH." "install.sh installs it before this step."
  eval "$(fleet_files pins "$(uname -s)" "$(uname -m)")" || die "there is no fleet build for $(uname -s) $(uname -m)."
  platform="$(uname -s)"
  if [ "$role" = authority ] && [ "$platform" != Linux ]; then
    die "a fleet's authority runs Headscale, which runs on Linux, and this is $platform." "Make the authority a small Linux box of its own."
  fi
  FLEET_DL="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$FLEET_DL'" EXIT
  step "Installing the fleet's tools ($role)"
  fleet_install_tailscale
  fleet_install_etcd
  if [ "$role" = authority ]; then fleet_install_headscale; fi
  fleet_write_services "$role"
  mkdir -p /etc/hobby
  printf '%s\n' "$role" > /etc/hobby/fleet-role
  rm -rf "$FLEET_DL"
}
