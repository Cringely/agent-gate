#!/usr/bin/env bash
# vm-finish.sh <gateway | worker>
# Takes a machine that its setup script has shut down off the build network: the check at each start, no cloud-init, the
# final cards, the final firewall file. The worker then gets the snapshot "clean", which every run starts from, and the runner its right to it.
# A worker that has the snapshot is not finished again. Destroy it and start over with vm-build.sh.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/vm-build.sh"   # for its functions
settings=/etc/pve/qemu-server/@WORKER_ID@.conf

main() {
  local cards said folder
  machine "$@"
  this_host
  [ "$(qm config "$id" 2>> "$log" | sed -n 's/^name: //p')" = "sandbox-$1" ] || stop "vm-build.sh did not make this machine"
  # The runner may start such a worker, and a finish that fails would leave it without a filter.
  if [ "$1" = worker ] && [ "$(grep -cxF '[clean]' "$settings" 2> /dev/null)" != 0 ]; then
    stop "the worker has the snapshot clean, or its settings cannot be read. Destroy it and build it again"
  fi
  [ "$(qm status "$id" 2>> "$log")" = "status: stopped" ] || stop "the machine is not off"

  folder=$(snippets_folder) || stop "the storage for the start check takes no snippets. README.md has the command for it"

  # First, so that from here on no start gets past the check until the final firewall file is there.
  mkdir -p "$folder"
  install -m 755 "$here/start-check.sh" "$folder/$hook" || stop "the start check could not be put in place"
  quiet qm set "$id" --hookscript "$SNIPPETS:snippets/$hook" || stop "the start check could not be set, see host.log"

  # net0 stays on the home side of the gateway, because the gateway's network file goes by the slot of the card.
  case "$1" in
    gateway) cards=(--net0 @NIC_MODEL@,bridge=@HOME_BRIDGE@,firewall=1,tag=@VLAN_TAG@ --net1 @NIC_MODEL@,bridge=@SBX_BRIDGE@,firewall=1) ;;
    worker) cards=(--net0 @NIC_MODEL@,bridge=@SBX_BRIDGE@,firewall=1) ;;
  esac
  quiet qm set "$id" --delete ide2,ciuser,ciupgrade,sshkeys,ipconfig0,nameserver "${cards[@]}" || stop "the machine could not be changed, see host.log"

  cp "$here/$1.fw" "$firewall/$id.fw"
  # A rule with a mistake is only skipped, so any warning counts. What replaces the file has no rule that could hold one,
  # for a machine that somebody starts all the same. host-watch.sh starts none with it.
  if ! said=$(pve-firewall compile 2>&1 > /dev/null) || [ -n "$said" ]; then
    echo "$said" >> "$log"
    printf '%s\n' '[OPTIONS]' 'enable: 1' 'policy_in: DROP' 'policy_out: DROP' '' '[RULES]' 'IN DROP' 'OUT DROP' > "$firewall/$id.fw"
    stop "the firewall's compiler warns, see host.log. The machine's firewall file lets nothing through now, so do not start it"
  fi
  wait_firewall || stop "the firewall did not take up the machine's file"
  # On the first machine of a host this also shows whether Proxmox writes the settings the way host-watch.sh expects them.
  FINISHING=1 quiet bash "$folder/$hook" "$id" pre-start || stop "the start check would not let this machine start, see host.log"

  if [ "$1" = worker ]; then
    # After everything above, because the snapshot also holds the hardware.
    quiet qm snapshot "$id" clean || stop "the snapshot could not be made, see host.log"
    # Last, so that the runner cannot start a worker that is not finished.
    quiet bash "$here/api-token.sh" --rule || stop "the worker is finished, but the runner's rule could not be set, see host.log. Run api-token.sh --rule"
  fi
  echo "OK the $1 is finished"
}

# Sourced by the tests, run by a person as a script.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
