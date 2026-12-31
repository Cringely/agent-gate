#!/usr/bin/env bash
# gateway-setup.sh <api-key | subscription>
# Turns a fresh Ubuntu 24.04 machine into the gateway and shuts it down. Runs once, as root over SSH, while the machine
# is still on the build network. The argument is the kind of credential the broker will hold. The credential itself is
# not in here: it is put on the running gateway afterward, see README.md.
#
# Near the end it asks for a new login as root and waits five minutes for it, because this session is the last way in
# when the new SSH settings are wrong.
#
# Needs tools/sandbox as it is in the repository, with three more files beside this script:
#   gateway.env   the names in gateway_names below, one NAME=value a line. A prefix is a length, such as 24.
#   admin.pub     the administrator's public SSH key, without the comment behind it
#   runner.pub    the runner's, in the same way
# The build deletes the three at its end.
set -euo pipefail
umask 022
. "$(dirname "${BASH_SOURCE[0]}")/worker-setup.sh"   # for its functions, and for $here
opt=/opt/broker etc=/etc/sandbox-broker units=/etc/systemd/system
gateway_names=(GATEWAY_HOME_IP HOME_PREFIX ROUTER RESOLVER WORKSTATION GATEWAY_SBX_IP SBX_PREFIX WORKER_IP BROKER_PORT PROBE_HOST PROBE_PORT)

# A card's name ends in its PCI slot: ens18 on the machine type pc, enp2s18 on q35. Proxmox puts net0 in slot 18 and
# net1 in slot 19, and net1 only arrives after this script. Only the home card has a resolver and a way out.
gateway_network() {
  cat << END
network:
  version: 2
  ethernets:
    home:
      match: {name: "en*s18"}
      dhcp4: false
      dhcp6: false
      accept-ra: false
      link-local: []
      addresses: [$GATEWAY_HOME_IP/$HOME_PREFIX]
      routes: [{to: default, via: $ROUTER}]
      nameservers: {addresses: [$RESOLVER]}
    sandbox:
      match: {name: "en*s19"}
      dhcp4: false
      dhcp6: false
      accept-ra: false
      link-local: []
      addresses: [$GATEWAY_SBX_IP/$SBX_PREFIX]
END
}

# broker_config <credential kind> <hash of the files this machine is built from>
broker_config() {
  printf '{"listen":"%s","port":%s,"kind":"%s","builtAt":"%s","files":"%s"}\n' "$GATEWAY_SBX_IP" "$BROKER_PORT" "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2"
}
probe_config() { printf '{"host":"%s","port":%s}\n' "$PROBE_HOST" "$PROBE_PORT"; }

# need_probe_in_home: the probe shows the firewall only when nothing else could stop the call. A router on the way could,
# so the device has to stand in the home network. And in the sandbox network, the call would leave by the sandbox card, where
# nobody answers. ../host/render.ts has the same checks.
need_probe_in_home() {
  local size=$((1 << (32 - HOME_PREFIX))) probe home place
  probe=$(address_number "$PROBE_HOST") home=$(address_number "$GATEWAY_HOME_IP")
  place=$((probe % size))   # the first address of a network is its own, and the last one is everybody's
  if [ $((probe / size)) != $((home / size)) ] || [ "$place" = 0 ] || [ "$place" = $((size - 1)) ] ||
    [ "$PROBE_HOST" = "$GATEWAY_HOME_IP" ] || [ "$PROBE_HOST" = "$WORKSTATION" ]; then
    stop "PROBE_HOST in gateway.env is not another device in the home network"
  fi
  size=$((1 << (32 - SBX_PREFIX)))
  [ $((probe / size)) != $(($(address_number "$GATEWAY_SBX_IP") / size)) ] || stop "PROBE_HOST in gateway.env lies in the sandbox network"
}
address_number() {
  local a b c d
  IFS=. read -r a b c d <<< "$1"
  echo $(((a << 24) + (b << 16) + (c << 8) + d))
}

sshd_file() {
  local text name
  text=$(< "$here/sshd-gate.conf")
  for name in "${gateway_names[@]}"; do text=${text//"@$name@"/${!name}}; done
  if [[ $text =~ @[A-Z_]+@ ]]; then stop "sshd-gate.conf has a name without a value"; fi
  echo "$text"
}

# write_keys <folder>: one file for each user that may log in.
write_keys() {
  key_only admin.pub > "$1/root"
  key_only runner.pub > "$1/gate"
}

# broker needs no shell. gate needs one, because sshd starts the forced command through it. gate's home is empty and
# belongs to root, so Bun finds no settings of its own there.
add_gateway_users() {
  id broker > /dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin broker
  id gate > /dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /home/gate --shell /bin/sh gate
  install -d /home/gate
}

# check_broker <empty folder>: the broker cannot start yet, so this shows at least that all its parts are here.
check_broker() {
  local said
  bun build --target=bun --outdir="$1" "$opt/main.ts" > /dev/null || stop "the broker is not complete"
  said=$(cd /home/gate && runuser -u gate -- env SSH_ORIGINAL_COMMAND=x bun "$opt/gatectl.ts") || true
  [ "$said" = '{"error":"unknown"}' ] || stop "gatectl.ts does not work"
}

install_broker() {
  local file files dir hash
  hash=$(files_hash gateway)
  dir=$(mktemp -d -p /var/tmp)
  install_bun "$dir"
  install -d "$opt" "$etc"
  # By the list and not by the folder, because the hash covers nothing else that lies there. Bun would load a server.tsx in place of
  # server.ts.
  mapfile -t files < <(tr -d '\r' < "$here/gateway.files" | grep '^broker/')
  for file in "${files[@]}"; do install -m 644 "$here/../$file" "$opt/"; done
  install -m 644 "$here/../json.ts" "$opt/../json.ts"
  broker_config "$1" "$hash" > "$etc/config.json"
  probe_config > "$etc/probe.json"
  check_broker "$dir/built"
  rm -rf "$dir"
  install -m 644 "$here/broker.service" "$units/"
  systemctl enable broker
}

# A crash dump of the broker would put the credential on the disk. LimitCORE=0 in broker.service stops one only while
# core_pattern names a file. Ubuntu's apport would make it a program again at the next boot.
# set_kernel <sysctl file>
set_kernel() {
  systemctl mask --quiet apport.service
  printf '%s\n' net.ipv4.ip_forward=0 net.ipv6.conf.all.disable_ipv6=1 kernel.core_pattern=core > "$1"
  sysctl --quiet --load="$1"
}

# Ubuntu's sshd gets its port from ssh.socket, which reads ListenAddress only when systemd reloads. A reload of sshd
# would leave it listening everywhere. Open sessions stay.
restart_ssh() { systemctl daemon-reload && systemctl stop ssh.socket ssh.service && systemctl start ssh.socket; }

# admin_came_back <time>: a login as root since then, from the workstation. sshd also logs a refused user name word for
# word, so the text counts only at the start of a message.
admin_came_back() {
  local try
  echo "LOGIN needed now: log in as root in a second session. Leave this one open."
  for try in {1..100}; do
    if journalctl --quiet --output=cat --identifier=sshd --since="@$1" | grep "^Accepted publickey for root from $WORKSTATION port " > /dev/null; then return 0; fi
    sleep 3
  done
  return 1
}

# switch_ssh <sshd file> <keys folder> <sshd's run folder>
switch_ssh() {
  install -d "$2" "$3"
  write_keys "$2"
  sshd_file > "$1"
  if sshd -t && restart_ssh && sleep 1 && admin_came_back "$(date +%s)"; then return; fi
  rm -f "$1"
  restart_ssh
  stop "no new login as root worked, so the old SSH settings are back"
}

main() {
  if [ $# != 1 ] || { [ "$1" != api-key ] && [ "$1" != subscription ]; }; then
    echo "usage: gateway-setup.sh <api-key | subscription>" >&2
    exit 2
  fi
  read_pins
  read_env gateway.env "${gateway_names[@]}"
  need_probe_in_home
  need_files admin.pub runner.pub sshd-gate.conf broker.service ../broker/main.ts ../broker/gatectl.ts ../json.ts
  need_one_key admin.pub
  need_one_key runner.pub
  # Not by their text, because one key can be written in more than one way.
  [ "$(fingerprint admin.pub)" != "$(fingerprint runner.pub)" ] || stop "admin.pub and runner.pub hold the same key"
  [ "$(id -u)" = 0 ] || stop "this needs root"
  install_packages curl unzip ca-certificates
  add_gateway_users
  install_broker "$1"
  set_kernel /etc/sysctl.d/99-sandbox.conf
  gateway_network | set_network
  # The file name sorts first, because sshd keeps the first value it reads and cloud-init may have written its own.
  switch_ssh /etc/ssh/sshd_config.d/00-sandbox.conf /etc/ssh/authorized_keys.d /run/sshd
  rm -f /root/.ssh/authorized_keys   # the build's own, which sshd no longer reads
  clean_up
  echo "OK the gateway is built and shuts down now"
  shutdown -h now
}

# Sourced by the tests for its functions, run by a person as a script.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
