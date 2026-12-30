#!/usr/bin/env bash
# preflight.sh
# Looks whether the host is fit for the two sandbox machines, and changes nothing. Send the rendered file to root's
# shell on stdin, so that nothing is written on the host:
#   ssh <host> bash -s < preflight.sh
# Prints "OK <check>" or "STOP <reason>" for each check, and exits 1 when one says STOP. What cannot be read is a STOP.
set -uo pipefail
export LC_ALL=C
proc=/proc boot=/boot network=/etc/network storage=/etc/pve/storage.cfg
NIC_MODEL=@NIC_MODEL@ STORAGE=@STORAGE@ SNIPPETS=@SNIPPETS@ WORKER_DISK_GB=@WORKER_DISK_GB@
GATEWAY_DISK_GB=8 BOTH_MEMORY_GB=17
# What the snapshot "clean" holds. An estimate, meant to be too high: the image, three runtimes and a checkout.
CLEAN_GB=10

# check <name> <reason> <command...>: what the command prints goes behind the reason.
failed=0
check() {
  local name=$1 reason=$2 detail; shift 2
  if detail=$("$@" 2> /dev/null); then echo "OK $name"; return; fi
  echo "STOP $reason${detail:+: $detail}"
  failed=1
}
quiet() { "$@" > /dev/null; }

at_least() { dpkg --compare-versions "$1" ge "$2"; }   # to dpkg, no version is older than any
qemu_version() { dpkg-query -W -f '${Version}' pve-qemu-kvm; }

# The guest-to-host escape that these versions fix needs a virtio card.
release() { [ "$NIC_MODEL" = e1000e ] || at_least "$(pveversion | sed -n 's|^pve-manager/\([^/]*\)/.*|\1|p')" 9; }
qemu() { [ "$NIC_MODEL" = e1000e ] || at_least "$(qemu_version)" 11.1.3-7; }

# Prints the machines that still run an older QEMU. running-qemu has no package revision, so 11.1.3-5 looks like
# 11.1.3-7 there. A program file that was replaced since the start shows that difference.
guests() {
  local installed list id pid running program old=()
  installed=$(qemu_version) && list=$(qm list) || return 1
  while read -r id pid; do
    running=$(qm status "$id" --verbose < /dev/null | sed -n 's/^running-qemu: //p')
    program=$(readlink "$proc/$pid/exe")
    if at_least "$running" "${installed%-*}" && [ -n "$program" ] && [[ $program != *' (deleted)' ]]; then continue; fi
    old+=("$id")
  done < <(awk 'NR > 1 && $NF != 0 { print $1, $NF }' <<< "$list")   # by process, because a paused one is not "running"
  echo "${old[*]}"
  [ "${#old[@]}" = 0 ]
}

kernel() {
  local running newest
  running=$(uname -r)
  newest=$(printf '%s\n' "$boot"/vmlinuz-* | sed 's|.*/vmlinuz-||' | sort -V | tail -n 1)
  [ "$running" = "$newest" ] || return 1
  case "$running" in 6.8.*) at_least "${running%-pve}" 6.8.12-33 ;; esac
}

firewall() { [ "$(pve-firewall status 2>&1)" = "Status: enabled/running" ]; }

# The volume group and pool behind STORAGE.
pool_name() {
  awk -v id="$STORAGE" '
    /^[^ \t#]/ { mine = $1 == "lvmthin:" && $2 == id }
    mine && $1 == "vgname" { group = $2 }
    mine && $1 == "thinpool" { pool = $2 }
    END { if (group == "" || pool == "") exit 1; print group "/" pool }' "$storage"
}

# What is used now, the snapshot, one full worker disk and the gateway's disk. For metadata the kernel's guide is 48
# bytes for each block. 64 is used here.
pool() {
  local name
  name=$(pool_name) || return 1
  lvs --noheadings --nosuffix --units b -o lv_size,data_percent,lv_metadata_size,metadata_percent,chunk_size "$name" |
    awk -v new="$((CLEAN_GB + WORKER_DISK_GB + GATEWAY_DISK_GB))" '
      NF == 5 && $1 > 0 && $3 > 0 && $5 > 0 {
        new *= 1024 ^ 3
        data = $2 + 100 * new / $1
        meta = $4 + 100 * new / $5 * 64 / $3
        printf "data %.1f percent, metadata %.1f percent\n", data, meta
        good = data <= 80 && meta <= 80
      }
      END { exit !good }'
}

# As in host-watch.sh, which is not on the host yet when this runs from stdin.
snippets() {
  awk -v id="$SNIPPETS" '
    /^[^ \t#]/ { mine = $1 == "dir:" && $2 == id }
    mine && $1 == "path" { path = $2 }
    mine && $1 == "content" { types = "," $2 "," }
    END { exit path == "" || types !~ /,snippets,/ }' "$storage"
}

memory() { awk -v need="$BOTH_MEMORY_GB" '$1 == "MemAvailable:" { free = $2 } END { exit !(free >= need * 1024 ^ 2) }' "$proc/meminfo"; }

main() {
  check "Proxmox VE release" "Proxmox VE is below 9" release
  check "QEMU package" "pve-qemu-kvm is below 11.1.3-7" qemu
  check "running guests" "guests on an older QEMU have to be stopped and started" guests
  check "kernel" "the newest installed kernel does not run, or a 6.8 kernel before 6.8.12-33 does" kernel
  check "processor" "the processor has no AVX2" grep -qw avx2 "$proc/cpuinfo"
  check "staged network change" "interfaces.new holds a network change that nobody applied" test ! -e "$network/interfaces.new"
  check "network" "the network is not what its files say" quiet ifquery --check -a
  check "firewall" "the firewall is not on, warns, or has changes to come" firewall
  check "disk pool" "the disk pool could pass 80 percent" pool
  check "snippets" "the storage for the start check does not take snippets" snippets
  check "memory" "less than $BOTH_MEMORY_GB GB of memory is free" memory
  return "$failed"
}

# Sourced by the tests, run by a person as a file or from stdin, where there is no BASH_SOURCE.
if [ -z "${BASH_SOURCE[0]:-}" ] || [ "${BASH_SOURCE[0]}" = "$0" ]; then main; fi
