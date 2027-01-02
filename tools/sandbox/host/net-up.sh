#!/usr/bin/env bash
# net-up.sh
# Makes the sandbox bridge, which has no physical port and no address, and the host's own rules for it. Nothing else on
# the host's network is touched. The first step arms net-down.sh to run in five minutes. When everything still works:
#   systemctl stop sandbox-net-undo.timer
set -euo pipefail
umask 022
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
net=/sys/class/net ipv4=/proc/sys/net/ipv4/conf ipv6=/proc/sys/net/ipv6/conf
stanza=/etc/network/interfaces.d/sandbox rules=/etc/nftables.d/sandbox-host.nft
SBX_BRIDGE=@SBX_BRIDGE@

stop() { echo "STOP $*" >&2; exit 1; }

# bridge-ageing 0: the bridge remembers no sender, so made-up ones cannot fill the host's memory. Proxmox's code gives each
# firewall bridge the value of the bridge it leads to. Without that memory a bridge sends every frame to all other ports.
stanza_file() {
  cat << 'END'
auto @SBX_BRIDGE@
iface @SBX_BRIDGE@ inet manual
    bridge-ports none
    bridge-stp off
    bridge-fd 0
    bridge-ageing 0
    pre-up /usr/sbin/nft -f /etc/nftables.d/sandbox-host.nft
    post-up /sbin/sysctl -q -w net.ipv6.conf.@SBX_BRIDGE@.disable_ipv6=1
    post-up /sbin/sysctl -q -w net.ipv4.conf.@SBX_BRIDGE@.arp_ignore=8
END
}

# ifup brings the bridge up even when one of the lines above fails, so each of them is looked at.
is_closed() {
  local addresses
  nft list table inet sandbox_host > /dev/null 2>&1 && nft list table arp sandbox_host > /dev/null 2>&1 &&
    [ -d "$net/$SBX_BRIDGE" ] &&
    [ "$(cat "$ipv6/$SBX_BRIDGE/disable_ipv6")" = 1 ] &&
    [ "$(cat "$ipv4/$SBX_BRIDGE/arp_ignore")" = 8 ] &&
    [ "$(cat "$net/$SBX_BRIDGE/bridge/ageing_time")" = 0 ] &&
    addresses=$(ip -o address show dev "$SBX_BRIDGE") && [ -z "$addresses" ]
}

main() {
  [ "$(hostname)" = "@NODE@" ] || stop "this is not the host that host.env names"
  if [ -e "$net/$SBX_BRIDGE" ] || [ -e "$stanza" ] || [ -e "$rules" ]; then stop "the bridge or one of its files is there already"; fi
  # Through bash, because a copy from Windows has lost the right to run.
  systemd-run --collect --on-active=300 --timer-property=AccuracySec=1s --unit=sandbox-net-undo /bin/bash "$here/net-down.sh" > /dev/null 2>&1 || stop "the undo could not be armed"
  mkdir -p "$(dirname "$stanza")" "$(dirname "$rules")"
  cp "$here/sandbox-host.nft" "$rules"
  stanza_file > "$stanza"
  nft -c -f "$rules" > /dev/null 2>&1 || stop "nft cannot read the rules. The files go away within five minutes"
  ifup -s "$SBX_BRIDGE" > /dev/null 2>&1 || stop "ifup cannot read the bridge. The files go away within five minutes"
  ifup "$SBX_BRIDGE" > /dev/null 2>&1 || stop "the bridge did not come up. What is there goes away within five minutes"
  is_closed || stop "the bridge is up but not closed off. It goes away within five minutes"
  echo "OK the bridge is up. It goes away in five minutes unless you run: systemctl stop sandbox-net-undo.timer"
}

# Sourced by the tests, run by a person as a script.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
