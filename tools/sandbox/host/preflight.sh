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
ROUTER_CARD=@ROUTER_CARD@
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

# from_router <card> <address>: the address has a lifetime, as the kernel gives to each one from a router's announcement,
# and ip says that the kernel made it so. An ip that does not say who made an address cannot tell it from one that somebody
# set by hand with a lifetime. That passes only on the card for which the operator has said so in host.env.
from_router() {
  local vouched=0
  [ "$1" != "$ROUTER_CARD" ] || vouched=1
  ip -6 -o addr show dev "$1" < /dev/null | awk -v address="$2" -v vouched="$vouched" '
    $3 == "inet6" && $4 == address {
      for (i = 5; i <= NF; i++) { if ($i == "dynamic") found = 1; if ($i == "proto") { named = 1; if ($(i + 1) != "kernel_ra") other = 1 } }
    }
    END {
      if (found && !named && !vouched) print "ip does not say who made an address, see ROUTER_CARD in host.env"
      exit !(found && !other && (named || vouched))
    }'
}

# ifquery also fails a card that is set to "manual" and took an IPv6 address from a router by itself. That alone is no
# drift. A line in any other form is, and so is a failed card without such an address, because it may not be there.
network_as_written() {
  local out line code=0 card="" open="" explained=0
  local failed_card='^iface ([^ ]+) inet manual +\[fail\]$' failed_address='^[[:blank:]]+address ([0-9a-f:]+/[0-9]+) +\[fail\]$'
  out=$(ifquery --check -a 2>&1) || code=$?
  [ "$code" != 0 ] || return 0
  [ "$code" = 1 ] || return 1
  while IFS= read -r line; do
    if [[ $line =~ $failed_card ]]; then
      [ -z "$open" ] || return 1
      card=${BASH_REMATCH[1]} open=1
    elif [[ $line =~ $failed_address ]]; then
      [ -n "$card" ] && from_router "$card" "${BASH_REMATCH[1]}" || return 1
      open="" explained=1
    else
      case "$line" in [[:blank:]]*) ;; "" | "auto "* | "iface "* | "vlan "*) card="" ;; *) return 1 ;; esac
      case "$line" in *"[fail"*) return 1 ;; *" [pass]" | *" []") ;; *"]") return 1 ;; esac
    fi
  done <<< "$out"
  [ -z "$open" ] && [ "$explained" = 1 ]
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
  check "network" "the network is not what its files say" network_as_written
  check "firewall" "the firewall is not on, warns, or has changes to come" firewall
  check "disk pool" "the disk pool could pass 80 percent" pool
  check "snippets" "the storage for the start check does not take snippets" snippets
  check "memory" "less than $BOTH_MEMORY_GB GB of memory is free" memory
  return "$failed"
}

# Sourced by the tests, run by a person as a file or from stdin, where there is no BASH_SOURCE.
if [ -z "${BASH_SOURCE[0]:-}" ] || [ "${BASH_SOURCE[0]}" = "$0" ]; then main; fi
