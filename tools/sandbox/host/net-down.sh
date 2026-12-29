#!/usr/bin/env bash
# net-down.sh
# Takes away what net-up.sh made and nothing else: the bridge, its two files and the table. Can run again at any time.
set -euo pipefail
net=/sys/class/net
stanza=/etc/network/interfaces.d/sandbox rules=/etc/nftables.d/sandbox-host.nft
SBX_BRIDGE=@SBX_BRIDGE@

stop() { echo "STOP $*" >&2; exit 1; }

main() {
  [ "$(hostname)" = "@NODE@" ] || stop "this is not the host that host.env names"
  # Without its file, a bridge of that name is not ours.
  if [ -e "$stanza" ] && [ -e "$net/$SBX_BRIDGE" ]; then
    if compgen -G "$net/$SBX_BRIDGE/brif/*" > /dev/null; then stop "a machine is still attached to the bridge"; fi
    ifdown "$SBX_BRIDGE" > /dev/null 2>&1 || true
    [ ! -e "$net/$SBX_BRIDGE" ] || stop "the bridge did not go away"
  fi
  # Only now, so that the bridge was never up without the rules.
  rm -f "${stanza:?}" "${rules:?}"
  if nft list table inet sandbox_host > /dev/null 2>&1; then nft delete table inet sandbox_host; fi
  echo "OK the bridge, its files and its rules are gone"
}

# Sourced by the tests, run by a person as a script.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
