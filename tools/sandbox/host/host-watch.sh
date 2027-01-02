#!/usr/bin/env bash
# host-watch.sh                 looks once. The timer runs this every minute
# host-watch.sh start-gateway   starts the gateway, and only when all that filters it is in place
# host-watch.sh hook <number> <phase>   what start-check.sh runs when Proxmox starts or stops one of the two machines, and
#                               vm-finish.sh with "finish" as the phase, which Proxmox never says
# host-watch.sh timer-on        makes and starts the timer, once both machines are finished
# host-watch.sh timer-off       stops it and waits for a look that is under way. Do that before a machine is built again
#
# When something that keeps the sandbox closed is missing, both machines are switched off and root gets a mail. Root
# also gets one when the disk pool is over 80 percent. POOL_LIMIT=0 host-watch.sh forces that mail, to try it out.
#
# There is no set -e, and nothing is taken from another script. A check that breaks has to count as a "no",
# and so has one that hangs, which is what limited is for. That holds for every look into the settings folder /etc/pve.
set -uo pipefail
export LC_ALL=C
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
firewall=/etc/pve/firewall storage=/etc/pve/storage.cfg units=/etc/systemd/system rules=/etc/nftables.d/sandbox-host.nft
host_firewall=/etc/pve/local/host.fw bridge_nf=/proc/sys/net/bridge
net=/sys/class/net ipv4=/proc/sys/net/ipv4/conf ipv6=/proc/sys/net/ipv6/conf
mailed=/run/sandbox-watch   # and behind it the subject, one file for each mail that went out
GATEWAY_ID=@GATEWAY_ID@ WORKER_ID=@WORKER_ID@ STORAGE=@STORAGE@ SNIPPETS=@SNIPPETS@
hook=sandbox-start-check.sh   # its name in the storage for snippets
POOL_LIMIT=${POOL_LIMIT:-80}

stop() { echo "STOP $*" >&2; exit 1; }

# limited <seconds> <command...>: timeout, which also comes back when the command cannot be killed. One that asked the settings
# folder cannot, while the service behind that folder has the question and does not answer. -k ends timeout itself then. What
# the command says goes through two files, because the one left behind would keep a pipe open. Files of an older call go first:
# when the new ones cannot be made, the command does not run, and the old words would pass for its own. That ends with 125, as
# an error of timeout itself does, because 1 is an answer of test and cmp.
limited() {
  local out=$mailed.$BASHPID code=0 lines
  rm -f "$out.1" "$out.2" || return 125
  timeout -k 1 "$@" > "$out.1" 2> "$out.2" || code=$?
  if mapfile lines < "$out.1"; then printf '%s' "${lines[@]}"; else code=125; fi
  if mapfile lines < "$out.2"; then printf '%s' "${lines[@]}" >&2; else code=125; fi
  rm -f "$out.1" "$out.2"
  return "$code"
}

# For awk: the parts of a text in order. Joined with "", because awk compares two numbers as numbers otherwise.
in_order='function in_order(text, by,   part, n, i, j, t) {
  n = split(text, part, by)
  for (i = 2; i <= n; i++) { t = part[i]; for (j = i - 1; j >= 1 && part[j] "" > t ""; j--) part[j + 1] = part[j]; part[j + 1] = t }
  text = part[1]; for (i = 2; i <= n; i++) text = text by part[i]
  return text
}'

# rule_text: the rules on stdin without what differs between two texts of the same rules: indents, empty lines and the
# order of the names in a set, which nft changes.
rule_text() {
  awk "$in_order"'
    { gsub(/^[ \t]+|[ \t]+$/, "") }
    $0 == "" { next }
    match($0, /\{ .* \}/) { $0 = substr($0, 1, RSTART + 1) in_order(substr($0, RSTART + 2, RLENGTH - 4), ", ") substr($0, RSTART + RLENGTH - 2) }
    { print }'
}

# Both tables whole, so that a rule, a chain or a switch too many counts as much as one that is missing. The file counts as
# well: the host loads the rules from it at its next start. -s leaves out the counts, -y writes a priority as a number.
table_loaded() {
  local loaded
  limited 20 cmp -s "$here/sandbox-host.nft" "$rules" || return 1
  loaded=$({ limited 20 nft -s -y list table inet sandbox_host && limited 20 nft -s -y list table arp sandbox_host; } 2> /dev/null | rule_text) || return 1
  [ "$loaded" = "$(tail -n +5 "$here/sandbox-host.nft" | rule_text)" ]
}

# is_filtered <number>i<slot>: the card is on its firewall bridge with nothing else but one end of a pair, and the other end is
# on the bridge that the card belongs to. On a home bridge that knows no tags, Proxmox makes one more bridge for the tag.
# What leads to the sandbox bridge has taken over from there that it remembers no sender, see net-up.sh.
is_filtered() {
  local own=$net/fwbr$1 far=fwpr${1/i/p} bridge=@SBX_BRIDGE@ ports pair
  ports=("$own/brif"/*)
  [ "${ports[*]##*/}" = "fwln$1 tap$1" ] || return 1
  if [ "$1" = "${GATEWAY_ID}i0" ]; then
    bridge=@HOME_BRIDGE@
    [ "$(cat "$net/$bridge/bridge/vlan_filtering" 2> /dev/null)" = 1 ] || bridge+=v@VLAN_TAG@
  else [ "$(cat "$own/bridge/ageing_time" 2> /dev/null)" = 0 ] || return 1; fi
  [ -e "$net/$bridge/brif/$far" ] && pair=$(cat "$net/$far/ifindex" 2> /dev/null) && [ "$(cat "$net/fwln$1/iflink" 2> /dev/null)" = "$pair" ]
}

# Each card that a running machine has now, whatever the settings say. Twice, because a card is on no bridge for a moment
# while its machine starts.
cards_are_filtered() {
  local try card open
  for try in 1 2; do
    open=""
    for card in "$net/tap$GATEWAY_ID"i* "$net/tap$WORKER_ID"i*; do
      [ ! -e "$card" ] || is_filtered "${card##*/tap}" || open=$card
    done
    [ -n "$open" ] || return 0
    sleep 2
  done
  return 1
}

# The sandbox bridge as net-up.sh made it, and nothing on it but the two machines' cards.
bridge_is_closed() {
  local port addresses
  [ -d "$net/@SBX_BRIDGE@/brif" ] || return 1
  for port in "$net/@SBX_BRIDGE@/brif"/*; do
    case "${port##*/}" in '*' | fwpr@WORKER_ID@p0 | fwpr@GATEWAY_ID@p1) ;; *) return 1 ;; esac
  done
  [ "$(cat "$ipv6/@SBX_BRIDGE@/disable_ipv6" 2> /dev/null)" = 1 ] && [ "$(cat "$ipv4/@SBX_BRIDGE@/arp_ignore" 2> /dev/null)" = 8 ] &&
    [ "$(cat "$net/@SBX_BRIDGE@/bridge/ageing_time" 2> /dev/null)" = 0 ] &&
    addresses=$(limited 20 ip -o address show dev @SBX_BRIDGE@ 2> /dev/null) && [ -z "$addresses" ]
}

# For half a minute, because a change to any machine on the host shows as "pending changes" for some seconds.
firewall_runs() {
  local try got
  for try in 1 2 3; do
    if got=$(limited 20 pve-firewall status 2>&1) && [ "$got" = "Status: enabled/running" ]; then return 0; fi
    sleep 10
  done
  return 1
}

# What "enabled/running" does not say, or says only as a change to come. With the option nftables another program filters,
# on other bridges than the host's own rule names. Without ebtables no rule on hardware addresses and protocols is
# loaded. With a 0 in the last two files, the kernel shows no rule what passes a bridge. And an accept of another program
# in front of Proxmox's own rule lets everything past it. That can only happen in this chain: an accept in another table,
# or in one of nft's, ends nothing but that table.
filter_applies() {
  local files=("$firewall/cluster.fw") tables got
  for tables in iptables ip6tables ebtables; do
    got=$(limited 20 "$tables-save" 2> /dev/null | awk '/^\*/ { table = $1 } table == "*filter" && $1 " " $2 == "-A FORWARD" && !n++') &&
      [ "$got" = "-A FORWARD -j PVEFW-FORWARD" ] || return 1
  done
  limited 20 test -e "$host_firewall"
  case $? in 0) files+=("$host_firewall") ;; 1) ;; *) return 1 ;; esac   # anything else is no answer, and not a missing file
  limited 20 awk 'tolower($0) ~ /^[ \t]*(ebtables|nftables)[ \t]*:/ && tolower($0) !~ /^[ \t]*(ebtables[ \t]*:[ \t]*1|nftables[ \t]*:[ \t]*0)[ \t]*$/ { bad = 1 } END { exit bad }' "${files[@]}" 2> /dev/null &&
    [ "$(cat "$bridge_nf/bridge-nf-call-iptables" "$bridge_nf/bridge-nf-call-ip6tables" 2> /dev/null)" = $'1\n1' ]
}

# settings <gateway | worker>: what "qm config" has to say about the finished machine. vm-build.sh and vm-finish.sh set
# all of it.
settings() {
  local id=$GATEWAY_ID cores=1 memory=1024 disk=8
  if [ "$1" = worker ]; then id=$WORKER_ID cores=6 memory=16384 disk=@WORKER_DISK_GB@; fi
  cat << END
agent: 0
balloon: 0
boot: order=scsi0
cores: $cores
cpu: x86-64-v3
hookscript: $SNIPPETS:snippets/$hook
machine: @MACHINE@
memory: $memory
name: sandbox-$1
onboot: 0
ostype: l26
scsi0: $STORAGE:vm-$id-disk-0,backup=0,discard=on,mbps_rd=200,mbps_wr=200,size=${disk}G
scsihw: virtio-scsi-pci
serial0: socket
vga: serial0
END
  case "$1" in
    gateway) printf '%s\n' 'net0: @NIC_MODEL@,bridge=@HOME_BRIDGE@,firewall=1,tag=@VLAN_TAG@' 'net1: @NIC_MODEL@,bridge=@SBX_BRIDGE@,firewall=1' ;;
    worker) echo 'net0: @NIC_MODEL@,bridge=@SBX_BRIDGE@,firewall=1' ;;
  esac
}

# settings_text: the settings on stdin in one order, without what Proxmox makes up or changes by itself: the machine's ids
# (meta, smbios1, vmgenid), the digest, a lock, the snapshot it stands on, the hardware address of a card and the number
# of the disk. Notes and tags are left out too, because they never reach the machine.
settings_text() {
  sed -E -e '/^(description|digest|lock|meta|parent|smbios1|tags|vmgenid): /d' \
    -e 's/^(net[0-9]+: [a-z0-9-]+)=([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}(,|$)/\1\3/' -e 's/^(scsi0: [^,]*-disk-)[0-9]+,/\1N,/' |
    awk "$in_order"'{ at = index($0, ": "); print substr($0, 1, at + 1) in_order(substr($0, at + 2), ",") }' | sort
}

# settings_apart <gateway | worker> <number>: fails when a setting is missing, other or too many, and prints the names of
# those, never a value. Asked twice: for what is set now, and for what a change that waits for the next start makes of it.
settings_apart() {
  local id=$2 expected got now
  expected=$(settings "$1" | settings_text)
  for now in 1 0; do
    got=$(limited 20 qm config "$id" --current "$now" 2> /dev/null | settings_text) || { echo "none can be read"; return 1; }
    [ "$got" != "$expected" ] || continue
    diff <(echo "$expected") <(echo "$got") | sed -n 's/^[<>] \([a-z0-9]*\): .*/\1/p' | sort -u | paste -s -d ' '
    return 1
  done
}

# has_filter <gateway | worker> <number>: the file has to be the finished one, byte for byte. The build's own file says
# "enable: 1" too, but lets more out.
has_filter() { limited 20 cmp -s "$here/$1.fw" "$firewall/$2.fw"; }

# The folder for snippets of the storage SNIPPETS, when its content types hold them.
snippets_folder() {
  limited 20 awk -v id="$SNIPPETS" '
    /^[^ \t#]/ { mine = $1 == "dir:" && $2 == id }
    mine && $1 == "path" { path = $2 }
    mine && $1 == "content" { types = "," $2 "," }
    END { if (path == "" || types !~ /,snippets,/) exit 1; print path "/snippets" }' "$storage"
}

# The file that Proxmox runs before a start is the unchanged start-check.sh. That both machines name it is one of their settings.
has_start_check() {
  local folder
  folder=$(snippets_folder) && limited 20 cmp -s "$here/start-check.sh" "$folder/$hook" && limited 20 test -x "$folder/$hook"
}

pool_has_room() {
  local name
  name=$(limited 20 awk -v id="$STORAGE" '
    /^[^ \t#]/ { mine = $1 == "lvmthin:" && $2 == id }
    mine && $1 == "vgname" { group = $2 }
    mine && $1 == "thinpool" { pool = $2 }
    END { if (group == "" || pool == "") exit 1; print group "/" pool }' "$storage") || return 1
  limited 20 lvs --noheadings -o data_percent,metadata_percent "$name" 2> /dev/null |
    awk -v limit="$POOL_LIMIT" 'NF == 2 { good = $1 + 0 <= limit + 0 && $2 + 0 <= limit + 0 } END { exit !good }'
}

# is_other <number>: a machine that the sandbox did not make, such as a guest whose number stands in host.env by mistake. Only when
# its settings were read and show neither a name of vm-build.sh nor the start check. One that cannot be read counts as ours.
is_other() {
  local id=$1 got
  got=$(limited 20 qm config "$id" --current 1 2> /dev/null) && [ -n "$got" ] || return 1
  case $'\n'$got$'\n' in *$'\n'"name: sandbox-gateway"$'\n'* | *$'\n'"name: sandbox-worker"$'\n'* | *"$hook"*) return 1 ;; esac
}

# Past a lock too, such as the one a rollback or a backup holds. A stop that fails counts, because a machine that is just
# starting holds back the stop and still reads as stopped. Without a limit of its own, Proxmox waits a minute before it
# kills a machine that does not end. What it leaves alone is named in "others".
switch_off() {
  local id role=gateway off=0 got
  others=""
  for id in "$GATEWAY_ID" "$WORKER_ID"; do
    [ "$id" = "$GATEWAY_ID" ] || role=worker
    if is_other "$id"; then others+=" The machine with the number of the $role is not the sandbox's, so it was left as it is. Look at the number in host.env."; continue; fi
    limited 60 qm stop "$id" --skiplock 1 --timeout 20 > /dev/null 2>&1 || off=1
    got=$(limited 20 qm status "$id" 2> /dev/null) && [ "$got" = "status: stopped" ] || off=1
  done
  return "$off"
}

# The same text goes out once an hour at most, because the watch looks every minute.
mail_root() {
  if [ -n "$(find "$mailed.$1" -mmin -60 2> /dev/null)" ] && [ "$(cat "$mailed.$1")" = "$2" ]; then return; fi
  printf 'Subject: sandbox: %s\n\n%s\n' "$1" "$2" | limited 20 sendmail -i root && printf '%s\n' "$2" > "$mailed.$1"
}

look() {
  local missing="" bad=0 apart others said="Its two machines were stopped, and both are off now."
  table_loaded || missing+=" The host's own rule is not loaded, or is not the one of this folder."
  firewall_runs || missing+=" The firewall is off or warns."
  filter_applies || missing+=" The firewall runs, but its rules do not all reach the machines."
  bridge_is_closed || missing+=" The sandbox bridge is not as net-up.sh made it, or something else is attached to it."
  cards_are_filtered || missing+=" A card of a running machine does not go through its firewall bridge, or that bridge is not as it should be."
  has_filter gateway "$GATEWAY_ID" || missing+=" The gateway's firewall file is not the finished one."
  has_filter worker "$WORKER_ID" || missing+=" The worker's firewall file is not the finished one."
  apart=$(settings_apart gateway "$GATEWAY_ID") || missing+=" The gateway's settings are not the finished ones: $apart."
  apart=$(settings_apart worker "$WORKER_ID") || missing+=" The worker's settings are not the finished ones: $apart."
  has_start_check || missing+=" The file that checks each start is gone or was changed."
  if [ -n "$missing" ]; then
    bad=1
    if switch_off; then
      [ -z "$others" ] || said="What there is of its machines was stopped and is off now."
      missing="The sandbox was not closed off. $said$others$missing"
    else missing="The sandbox is not closed off, and at least one of its machines is NOT off. Stop it by hand.$others$missing"; fi
    echo "STOP $missing"
    mail_root "not closed off" "$missing"
  else rm -f "$mailed.not closed off"; fi
  if ! pool_has_room; then
    bad=1
    echo "STOP the disk pool is over the limit or cannot be read"
    mail_root "disk pool" "Data or metadata of the disk pool is over $POOL_LIMIT percent, or cannot be read. A full pool stops every machine on it."
  else rm -f "$mailed.disk pool"; fi
  [ "$bad" = 1 ] || echo "OK"
  return "$bad"
}

# may_start <gateway | worker> <number>
may_start() {
  local apart
  table_loaded || stop "the host's own rule is not loaded, or is not the one of this folder, so the $1 stays off"
  firewall_runs || stop "the firewall is off or warns, so the $1 stays off"
  filter_applies || stop "the firewall runs, but its rules do not all reach the machines, so the $1 stays off"
  bridge_is_closed || stop "the sandbox bridge is not as net-up.sh made it, or something else is attached to it, so the $1 stays off"
  has_filter "$1" "$2" || stop "the $1's firewall file is not the finished one, so the $1 stays off"
  apart=$(settings_apart "$1" "$2") || stop "the $1's settings are not the finished ones: $apart. So the $1 stays off"
}

# at_start <number> <phase>: a stop is never held up, and in those phases Proxmox would only warn.
at_start() {
  local role
  case "$1" in
    "$GATEWAY_ID") role=gateway ;;
    "$WORKER_ID") role=worker ;;
    *) stop "this number is neither the gateway nor the worker" ;;
  esac
  case "$2" in
    pre-start | finish)
      may_start "$role" "$1"
      # The gateway is needed before the worker is there, and the timer wants both. vm-finish.sh asks before the timer runs.
      [ "$role" = gateway ] || [ "$2" = finish ] || watch_runs || stop "nothing looks at the machines while they run, so the worker stays off. Run host-watch.sh timer-on"
      ;;
    post-start | pre-stop | post-stop) ;;
    *) stop "Proxmox named an unknown phase" ;;
  esac
}

start_gateway() {
  may_start gateway "$GATEWAY_ID"
  has_start_check || stop "the file that checks each start is gone or was changed, so the gateway stays off"
  qm start "$GATEWAY_ID" > /dev/null 2>&1 || stop "the gateway did not start"
  if watch_runs; then echo "OK the gateway runs"; else echo "OK the gateway runs, but nothing looks at it yet. Run host-watch.sh timer-on once the worker is finished"; fi
}

watch_runs() { limited 20 systemctl is-active --quiet sandbox-watch.timer; }

timer_on() {
  has_filter gateway "$GATEWAY_ID" && has_filter worker "$WORKER_ID" && has_start_check &&
    settings_apart gateway "$GATEWAY_ID" > /dev/null && settings_apart worker "$WORKER_ID" > /dev/null || stop "finish both machines first"
  cat > "$units/sandbox-watch.service" << END || stop "the service could not be written"
[Unit]
Description=Look whether the sandbox machines are closed off
[Service]
Type=oneshot
ExecStart=/bin/bash $here/host-watch.sh
TimeoutStartSec=600
END
  cat > "$units/sandbox-watch.timer" << 'END' || stop "the timer could not be written"
[Timer]
OnCalendar=*:*
AccuracySec=1s
[Install]
WantedBy=timers.target
END
  systemctl daemon-reload && systemctl enable --quiet --now sandbox-watch.timer || stop "the timer did not start"
  echo "OK the timer runs"
}

# A look that is under way may be stopping the machines, so it is never ended here. The commands of a look have limits that add
# up to 765 seconds. But a check ends at its first command that hangs, so hanging ones make a look and its mails 534 seconds
# long at most. Systemd ends one after 600 and gives it 90 more to go. Without the timer's file no timer was ever made, as
# after a first build that failed.
timer_off() {
  local end=$((SECONDS + 700)) said=""
  # By the word as well, because systemctl ends with an error both for no timer and when it gives no answer.
  if [ ! -e "$units/sandbox-watch.timer" ]; then
    case "$(limited 20 systemctl is-active sandbox-watch.timer 2> /dev/null)" in
      inactive | failed) echo "OK there is no timer"; return ;;
      active) ;;
      *) stop "the timer's file is gone, and systemd does not say whether the timer runs" ;;
    esac
  fi
  systemctl disable --quiet --now sandbox-watch.timer || stop "the timer did not stop"
  # One that found something wrong ends as "failed". Any other word, or none, does not show an end. Only the word counts here,
  # because systemctl says both of these with an exit code of its own that is not 0.
  while :; do
    case "$(limited 20 systemctl is-active sandbox-watch.service 2> /dev/null)" in inactive | failed) break ;; esac
    [ "$SECONDS" -lt "$end" ] || stop "the timer is off, but a look did not end. See whether both machines are off"
    [ -n "$said" ] || echo "A look is under way and may be stopping the machines, so this waits for its end" >&2
    said=1
    sleep 5
  done
  echo "OK the timer is off"
}

main() {
  if [ "${1:-}" = hook ] && [ $# = 3 ]; then at_start "$2" "$3"; return; fi
  case "$*" in
    "") look; return ;;
    start-gateway | timer-on | timer-off) ;;
    *) echo "usage: host-watch.sh [start-gateway | hook <number> <phase> | timer-on | timer-off]" >&2; exit 2 ;;
  esac
  [ "$(hostname)" = "@NODE@" ] || stop "this is not the host that host.env names"
  case "$1" in
    start-gateway) start_gateway ;;
    timer-on) timer_on ;;
    timer-off) timer_off ;;
  esac
}

# Sourced by vm-build.sh and the tests, run by the timer or a person as a script.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
