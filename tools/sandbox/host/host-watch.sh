#!/usr/bin/env bash
# host-watch.sh                 looks once. The timer runs this every minute
# host-watch.sh start-gateway   starts the gateway, and only when all that filters it is in place
# host-watch.sh hook <number> <phase>   what start-check.sh runs when Proxmox starts or stops one of the two machines
# host-watch.sh timer-on        makes and starts the timer, once both machines are finished
# host-watch.sh timer-off       stops it. Do that before a machine is built again
#
# When something that keeps the sandbox closed is missing, both machines are switched off and root gets a mail. Root
# also gets one when the disk pool is over 80 percent. POOL_LIMIT=0 host-watch.sh forces that mail, to try it out.
#
# There is no set -e, and nothing is taken from another script. A check that breaks has to count as a "no",
# and so has one that hangs, which is what every timeout below is for.
set -uo pipefail
export LC_ALL=C
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
firewall=/etc/pve/firewall storage=/etc/pve/storage.cfg units=/etc/systemd/system rules=/etc/nftables.d/sandbox-host.nft
mailed=/run/sandbox-watch   # and behind it the subject, one file for each mail that went out
GATEWAY_ID=@GATEWAY_ID@ WORKER_ID=@WORKER_ID@ STORAGE=@STORAGE@ SNIPPETS=@SNIPPETS@
hook=sandbox-start-check.sh   # its name in the storage for snippets
POOL_LIMIT=${POOL_LIMIT:-80}

stop() { echo "STOP $*" >&2; exit 1; }

# By name, because the rules of an older render drop nothing of the machines in use. The file counts as well: the host
# loads the rules from it at its next start.
table_loaded() {
  local loaded card
  timeout 20 cmp -s "$here/sandbox-host.nft" "$rules" || return 1
  loaded=$(timeout 20 nft list table inet sandbox_host 2> /dev/null | sed 's/ packets [0-9]* bytes [0-9]* / /') || return 1
  # One at a time, because nft may list them in another order.
  for card in @SBX_BRIDGE@ fwbr@WORKER_ID@i0 fwbr@GATEWAY_ID@i0 fwbr@GATEWAY_ID@i1; do
    grep -q "iifname {.* \"$card\".*} counter drop$" <<< "$loaded" || return 1
  done
  grep -q 'iifname "@SBX_BRIDGE@" oifname != "@SBX_BRIDGE@" counter drop$' <<< "$loaded" &&
    grep -q 'oifname "@SBX_BRIDGE@" iifname != "@SBX_BRIDGE@" counter drop$' <<< "$loaded"
}

# For half a minute, because a change to any machine on the host shows as "pending changes" for some seconds.
firewall_runs() {
  local try
  for try in 1 2 3; do
    [ "$(timeout 20 pve-firewall status 2>&1)" != "Status: enabled/running" ] || return 0
    sleep 10
  done
  return 1
}

# has_filter <gateway | worker> <number>: the file has to be the finished one, byte for byte. The build's own file says
# "enable: 1" too, but lets more out.
has_filter() { timeout 20 cmp -s "$here/$1.fw" "$firewall/$2.fw"; }

# The folder for snippets of the storage SNIPPETS, when its content types hold them.
snippets_folder() {
  awk -v id="$SNIPPETS" '
    /^[^ \t#]/ { mine = $1 == "dir:" && $2 == id }
    mine && $1 == "path" { path = $2 }
    mine && $1 == "content" { types = "," $2 "," }
    END { if (path == "" || types !~ /,snippets,/) exit 1; print path "/snippets" }' "$storage"
}

# has_start_check <number>: Proxmox asks the unchanged start-check.sh before it starts the machine.
has_start_check() {
  local id=$1 folder
  timeout 20 qm config "$id" --current 1 2> /dev/null | grep -xF "hookscript: $SNIPPETS:snippets/$hook" > /dev/null || return 1
  folder=$(snippets_folder) && timeout 20 cmp -s "$here/start-check.sh" "$folder/$hook" && [ -x "$folder/$hook" ]
}

pool_has_room() {
  local name
  name=$(awk -v id="$STORAGE" '
    /^[^ \t#]/ { mine = $1 == "lvmthin:" && $2 == id }
    mine && $1 == "vgname" { group = $2 }
    mine && $1 == "thinpool" { pool = $2 }
    END { if (group == "" || pool == "") exit 1; print group "/" pool }' "$storage") || return 1
  timeout 20 lvs --noheadings -o data_percent,metadata_percent "$name" 2> /dev/null |
    awk -v limit="$POOL_LIMIT" 'NF == 2 { good = $1 + 0 <= limit + 0 && $2 + 0 <= limit + 0 } END { exit !good }'
}

# Past a lock too, such as the one a rollback or a backup holds.
switch_off() {
  local id off=0
  for id in "$GATEWAY_ID" "$WORKER_ID"; do
    timeout 60 qm stop "$id" --skiplock 1 > /dev/null 2>&1
    [ "$(timeout 20 qm status "$id" 2> /dev/null)" = "status: stopped" ] || off=1
  done
  return "$off"
}

# The same text goes out once an hour at most, because the watch looks every minute.
mail_root() {
  if [ -n "$(find "$mailed.$1" -mmin -60 2> /dev/null)" ] && [ "$(cat "$mailed.$1")" = "$2" ]; then return; fi
  printf 'Subject: sandbox: %s\n\n%s\n' "$1" "$2" | sendmail -i root && printf '%s\n' "$2" > "$mailed.$1"
}

look() {
  local missing="" bad=0
  table_loaded || missing+=" The host's own rule is not loaded, or is not the one of this folder."
  firewall_runs || missing+=" The firewall is off or warns."
  has_filter gateway "$GATEWAY_ID" || missing+=" The gateway's firewall file is not the finished one."
  has_filter worker "$WORKER_ID" || missing+=" The worker's firewall file is not the finished one."
  has_start_check "$GATEWAY_ID" || missing+=" Proxmox does not check the gateway at its start."
  has_start_check "$WORKER_ID" || missing+=" Proxmox does not check the worker at its start."
  if [ -n "$missing" ]; then
    bad=1
    if switch_off; then missing="The sandbox was not closed off. Its two machines were stopped, and both are off now.$missing"
    else missing="The sandbox is not closed off, and at least one of its machines is NOT off. Stop it by hand.$missing"; fi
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
  table_loaded || stop "the host's own rule is not loaded, or is not the one of this folder, so the $1 stays off"
  firewall_runs || stop "the firewall is off or warns, so the $1 stays off"
  has_filter "$1" "$2" || stop "the $1's firewall file is not the finished one, so the $1 stays off"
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
    pre-start) may_start "$role" "$1" ;;
    post-start | pre-stop | post-stop) ;;
    *) stop "Proxmox named an unknown phase" ;;
  esac
}

start_gateway() {
  may_start gateway "$GATEWAY_ID"
  has_start_check "$GATEWAY_ID" || stop "Proxmox does not check the gateway at its start, so the gateway stays off"
  qm start "$GATEWAY_ID" > /dev/null 2>&1 || stop "the gateway did not start"
  echo "OK the gateway runs"
}

timer_on() {
  has_filter gateway "$GATEWAY_ID" && has_filter worker "$WORKER_ID" && has_start_check "$GATEWAY_ID" && has_start_check "$WORKER_ID" || stop "finish both machines first"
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
    timer-off) systemctl disable --quiet --now sandbox-watch.timer && echo "OK the timer is off" || stop "the timer did not stop" ;;
  esac
}

# Sourced by vm-build.sh and the tests, run by the timer or a person as a script.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
