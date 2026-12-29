#!/usr/bin/env bash
# net-down.sh
# Takes away what net-up.sh made and nothing else: the bridge, its two files and the table. Can run again at any time.
set -euo pipefail
net=/sys/class/net
stanza=/etc/network/interfaces.d/sandbox rules=/etc/nftables.d/sandbox-host.nft
SBX_BRIDGE=@SBX_BRIDGE@

stop() { echo "STOP $*" >&2; exit 1; }

main() {
  local bridge
  [ "$(hostname)" = "@NODE@" ] || stop "this is not the host that host.env names"
  # The bridge that was made. This folder may have been rendered again with another name.
  bridge=$(sed -n 's/^iface \([^ ]*\) .*/\1/p' "$stanza" 2> /dev/null) || true
  bridge=${bridge:-$SBX_BRIDGE}
  if [ -e "$net/$bridge" ]; then
    if compgen -G "$net/$bridge/brif/*" > /dev/null; then stop "a machine is still attached to the bridge"; fi
    # Without its file, a bridge of that name is not ours.
    [ -e "$stanza" ] || stop "the bridge is there without its file, so it stays, and so do the rules"
    ifdown "$bridge" > /dev/null 2>&1 || true
    [ ! -e "$net/$bridge" ] || stop "the bridge did not go away"
  fi
  # Only now, so that the bridge is never up without the rules.
  rm -f "${stanza:?}" "${rules:?}"
  if nft list table inet sandbox_host > /dev/null 2>&1; then nft delete table inet sandbox_host; fi
  echo "OK the bridge, its files and its rules are gone"
}

# Sourced by the tests, run by a person as a script.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
