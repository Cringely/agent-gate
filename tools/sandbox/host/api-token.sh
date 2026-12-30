#!/usr/bin/env bash
# api-token.sh            makes the runner's role, user and token, and writes the token's value to the file token here
# api-token.sh --rule     only sets the two access rules again. Destroying the worker takes them away
# api-token.sh --forget   deletes the file token
# The first two work only on a worker that vm-finish.sh has finished, because the rules let the runner start it.
# The value is never printed. The last lines show what the token may do: one path and three permissions.
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
users=/etc/pve/user.cfg settings=/etc/pve/qemu-server/@WORKER_ID@.conf
log=$here/host.log
user=@RUNNER_USER@@pve name=@RUNNER_TOKEN_NAME@
role=SandboxRunner privileges="VM.Audit VM.PowerMgmt VM.Snapshot.Rollback"

stop() { echo "STOP $*" >&2; exit 1; }
quiet() { "$@" >> "$log" 2>&1; }
known() { cut -d : -f 1,2 "$users" | grep -xF "$1" > /dev/null; }

# The token can never do more than its user, so both need the rule.
set_rule() {
  quiet pveum acl modify /vms/@WORKER_ID@ --users "$user" --roles "$role" --propagate 0 &&
    quiet pveum acl modify /vms/@WORKER_ID@ --tokens "$user!$name" --roles "$role" --propagate 0 ||
    stop "the access rules could not be set, see host.log"
}

make_token() {
  local verb=add
  [ ! -e "$here/token" ] || stop "the file token is still here"
  ! known "token:$user!$name" || stop "the token is there already, and its value cannot be read again. Delete it first"
  if known "role:$role"; then verb=modify; fi
  quiet pveum role "$verb" "$role" --privs "$privileges" || stop "the role could not be set, see host.log"
  known "user:$user" || quiet pveum user add "$user" || stop "the user could not be made, see host.log"
  # No log here, not even for an error, because the value could be in it.
  pveum user token add "$user" "$name" --privsep 1 --output-format json 2> /dev/null |
    sed -n 's/.*"value" *: *"\([0-9a-f-]\{36\}\)".*/\1/p' > "$here/token" || true
  if [ ! -s "$here/token" ]; then
    rm -f "${here:?}/token"
    stop "Proxmox gave no token. Delete it there if it was made"
  fi
  set_rule
  echo "OK the value is in the file token. The token may do this:"
  pveum user token permissions "$user" "$name"
}

main() {
  case "$*" in "" | --rule | --forget) ;; *) echo "usage: api-token.sh [--rule | --forget]" >&2; exit 2 ;; esac
  [ "$(hostname)" = "@NODE@" ] || stop "this is not the host that host.env names"
  if [ "$*" = --forget ]; then
    rm -f "${here:?}/token"
    echo "OK the file token is gone"
    return
  fi
  [ -r "$users" ] || stop "the list of users cannot be read"
  grep -qxF '[clean]' "$settings" 2> /dev/null || stop "the worker is not finished, or its settings cannot be read"
  if [ "$*" = "" ]; then
    make_token
  elif known "token:$user!$name"; then
    set_rule
    echo "OK the access rules are set"
  else
    echo "OK there is no token yet, so there is no rule to set"
  fi
}

# Sourced by the tests, run by a person as a script.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
