#!/usr/bin/env bash
# vm-build.sh <gateway | worker>
# Makes the machine from the pinned Ubuntu image, on the home network behind build.fw, and starts it. Then run
# gateway-setup.sh or worker-setup.sh in it, and vm-finish.sh here.
#
# Needs the whole folder that render.ts wrote, with one more file in it:
#   admin.pub   the administrator's public SSH key, without the comment behind it
# The text of the first boot goes to gateway.console or worker.console. It has the machine's SSH host keys.
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
. "$here/host-watch.sh"   # for its checks, and for LC_ALL=C
firewall=/etc/pve/firewall users=/etc/pve/user.cfg
log=$here/host.log

stop() { echo "STOP $*" >&2; exit 1; }
# What Proxmox prints names machines and addresses, so it goes to a file.
quiet() { "$@" >> "$log" 2>&1; }

# machine <gateway | worker>
machine() {
  case "$*" in
    gateway) id=@GATEWAY_ID@ cores=1 memory=1024 disk=8 address=@GATEWAY_HOME_IP@ ;;
    worker) id=@WORKER_ID@ cores=6 memory=16384 disk=@WORKER_DISK_GB@ address=@BUILD_IP@ ;;
    *) echo "usage: $(basename "${BASH_SOURCE[-1]}") <gateway | worker>" >&2; exit 2 ;;
  esac
}
this_host() { [ "$(hostname)" = "@NODE@" ] || stop "this is not the host that host.env names"; }

# The service takes up a new file within some seconds. A warning is not "enabled/running" either.
wait_firewall() {
  local try
  for try in {1..12}; do
    [ "$(pve-firewall status 2>&1)" != "Status: enabled/running" ] || return 0
    sleep 5
  done
  return 1
}

# The image is checked every time, also when it was here already.
get_image() {
  . "$here/pins.env"
  [[ ${UBUNTU_SHA256:-} =~ ^[0-9a-f]{64}$ ]] || stop "UBUNTU_SHA256 in pins.env is not 64 hex characters"
  if [ ! -e "$here/ubuntu.img" ]; then
    quiet wget -nv --https-only -O "$here/ubuntu.img" "https://cloud-images.ubuntu.com/releases/noble/$UBUNTU_RELEASE/ubuntu-24.04-server-cloudimg-amd64.img" || true
  fi
  echo "$UBUNTU_SHA256  $here/ubuntu.img" | quiet sha256sum --check - || stop "ubuntu.img is not the pinned image. Delete it and try again"
}

# first_boot <file>: the serial console up to the host keys, for five minutes at most.
first_boot() {
  timeout 300 socat -u "UNIX-CONNECT:/var/run/qemu-server/$id.serial0" - 2>> "$log" | sed '/-----END SSH HOST KEY KEYS-----/q' > "$1" || true
  grep -q -e '-----END SSH HOST KEY KEYS-----' "$1"
}

# Nothing else asks for the result of preflight.sh. Its reasons name no machine but by number.
host_is_fit() {
  local said
  said=$(bash "$here/preflight.sh") && return
  grep '^STOP ' <<< "$said" >&2 || true
  stop "the host is not fit, see above"
}

# Proxmox takes the rights to a machine away with the machine, by its code. One that stayed would let the
# runner start this machine while it is still on the home network.
# The runner's own user and token may have a right to the worker and to nothing else, also not through a group.
nobody_has_a_right() {
  [ -r "$users" ] || stop "the list of rights cannot be read"
  awk -F : -v user=@RUNNER_USER@@pve -v token='@RUNNER_USER@@pve!@RUNNER_TOKEN_NAME@' -v worker=/vms/@WORKER_ID@ '
    function names(list) { list = "," list ","; return index(list, "," user ",") || index(list, "," token ",") }
    $1 == "acl" && $3 != worker && names($4) || $1 == "group" && names($3) { bad = 1 }
    END { exit bad }' "$users" || stop "the runner has a right to more than the worker, or is in a group. Take that away first"
  ! grep -q "^acl:[01]:/vms/$id:" "$users" || stop "somebody still has a right to this number. Take it away with pveum acl delete"
}

main() {
  machine "$@"
  this_host
  [ "$disk" -le 60 ] || stop "WORKER_DISK_GB is over 60"
  [ -s "$here/admin.pub" ] || stop "admin.pub is missing"
  # It lands on the machine's disk, and the comment can name a person or a machine. image/worker-setup.sh says more.
  [ "$(wc -w < "$here/admin.pub")" -eq 2 ] || stop "admin.pub has to hold one key and nothing behind it"
  # A look of the watch reads as "activating" from its start to its end.
  if systemctl is-active --quiet sandbox-watch.timer || [ "$(systemctl is-active sandbox-watch.service)" = activating ]; then stop "the watch would switch this machine off. Run host-watch.sh timer-off first"; fi
  if systemctl is-active --quiet sandbox-net-undo.timer; then stop "the undo of net-up.sh is still armed and would take the host's own rule away"; fi
  table_loaded || stop "the host's own rule is not loaded, or is not the one of this folder. Run net-down.sh and then net-up.sh"
  quiet pvesh get /cluster/nextid --vmid "$id" || stop "a machine with this number is there already"
  nobody_has_a_right
  host_is_fit
  get_image
  filter_applies || stop "the firewall runs, but its rules do not all reach the machines. README.md says what can be in the way"

  # Before the machine, so that it is never without a filter.
  cp "$here/build-$1.fw" "$firewall/$id.fw"
  quiet qm create "$id" --name "sandbox-$1" --ostype l26 --machine @MACHINE@ --cpu x86-64-v3 --cores "$cores" --memory "$memory" \
    --balloon 0 --agent 0 --onboot 0 --serial0 socket --vga serial0 --scsihw virtio-scsi-pci --boot order=scsi0 \
    --scsi0 "@STORAGE@:0,import-from=$here/ubuntu.img,backup=0,discard=on,mbps_rd=200,mbps_wr=200" \
    --ide2 @STORAGE@:cloudinit --ciupgrade 0 --ciuser root --sshkeys "$here/admin.pub" \
    --ipconfig0 "ip=$address/@HOME_PREFIX@,gw=@ROUTER@" --nameserver @RESOLVER@ \
    --net0 @NIC_MODEL@,bridge=@HOME_BRIDGE@,firewall=1,tag=@VLAN_TAG@ || stop "the machine could not be made, see host.log"
  quiet qm disk resize "$id" scsi0 "${disk}G" || stop "the disk could not be made larger, see host.log"
  # A resize that fails can still end with 0.
  [[ $(qm config "$id" 2>> "$log") == *",size=${disk}G"* ]] || stop "the disk could not be made larger, see host.log"
  wait_firewall || stop "the firewall did not take up the machine's file, so the machine stays off"
  # Again, because the download and the disk can take minutes.
  filter_applies || stop "the firewall runs, but its rules do not all reach the machines, so the machine stays off"
  quiet qm start "$id" || stop "the machine did not start, see host.log"
  first_boot "$here/$1.console" || stop "the machine runs, but its first boot showed no host keys. Read them from its disk while it is off"
  echo "OK the $1 runs, and $1.console has its host keys"
}

# Sourced by vm-finish.sh and the tests, run by a person as a script.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
