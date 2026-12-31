#!/usr/bin/env bash
# worker-setup.sh <api-key | subscription>
# Turns a fresh Ubuntu 24.04 machine into the worker and shuts it down. Runs once, as root, while the machine is
# still on the build network. The argument is the kind of credential the broker holds, the same word that
# gateway-setup.sh gets. It changes nothing here: the dummy is in ANTHROPIC_AUTH_TOKEN for both kinds.
#
# Needs tools/sandbox as it is in the repository, with three more files beside this script:
#   worker.env    GATEWAY_SBX_IP, BROKER_PORT, WORKER_IP, SBX_PREFIX (a length, such as 24) and HARNESS_SHA256 (of
#                 harness.tar, taken where that file was made), one NAME=value a line.
#   runner.pub    the runner's public SSH key, without the comment behind it
#   harness.tar   git archive of agent-harness-core's master
# The build deletes the three at its end.
set -euo pipefail
umask 022
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
opt=/opt/sandbox

stop() { echo "STOP $*" >&2; exit 1; }

read_pins() {
  local name
  . "$here/pins.env"
  for name in UBUNTU_SHA256 BUN_SHA256 CLAUDE_SHA256 PWSH_SHA256 PESTER_SHA256; do
    [[ ${!name:-} =~ ^[0-9a-f]{64}$ ]] || stop "$name in pins.env is not 64 hex characters"
  done
}

# read_env <file> <name...>: NAME=value lines, one for each name. No other name may be in the file, because whatever is
# in an image can be read by whoever becomes root there. The end of a name says what its value has to look like.
read_env() {
  local file=$1 name value form most octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'; shift
  [ -s "$here/$file" ] || stop "$file is missing"
  for name in "$@"; do printf -v "$name" %s ''; done
  while IFS='=' read -r name value || [ -n "$name" ]; do
    [[ " $* " == *" $name "* ]] || stop "$file may not hold $name"
    printf -v "$name" %s "${value%$'\r'}"
  done < "$here/$file"
  for name in "$@"; do
    most=0
    case "$name" in
      *_PORT) form='[1-9][0-9]{0,4}' most=65535 ;;
      *_PREFIX) form='[1-9][0-9]?' most=32 ;;
      *_SHA256) form='[0-9a-f]{64}' ;;
      # The address of one device, as isDevice in ../broker/probe.ts has it.
      *_HOST) form="([1-9]|[1-9][0-9]|1[01][0-9]|12[0-6]|12[89]|1[3-9][0-9]|2[01][0-9]|22[0-3])(\.$octet){3}" ;;
      *) form="$octet(\.$octet){3}" ;;
    esac
    [[ ${!name} =~ ^($form)$ ]] && { [ "$most" = 0 ] || [ "${!name}" -le "$most" ]; } || stop "$name in $file is not valid"
    # The broker runs without a right to the lower ones.
    [ "$name" != BROKER_PORT ] || [ "$BROKER_PORT" -ge 1024 ] || stop "$name in $file is under 1024, where the broker may not listen"
  done
}

need_files() {
  local file
  for file in "$@"; do [ -s "$here/$file" ] || stop "$file is missing"; done
}

# files_hash <gateway | worker>: one hash over the repository's files that this machine is built from, which are on
# <machine>.files. The machine keeps it, and the runner compares it with its own checkout. ../files.ts has the same
# steps. Without the carriage returns, so that a checkout with Windows line ends gives the same, and without empty
# lines on the list.
files_hash() {
  local names name sum
  need_files "$1.files"
  mapfile -t names < <(tr -d '\r' < "$here/$1.files" | grep .)
  need_files "${names[@]/#/../}"
  for name in "${names[@]}"; do
    sum=$(tr -d '\r' < "$here/../$name" | sha256sum)
    echo "${sum%% *} $name"
  done | sha256sum | cut -d ' ' -f 1
}

# The comment behind a key may name a person or a machine, so it stays out of the image. A tab can stand before it.
key_only() { tr '\t' ' ' < "$here/$1" | tr -d '\r' | cut -d ' ' -f 1,2; }

# fingerprint <file>: of the line that key_only puts on the machine, so what is checked is what sshd will read.
fingerprint() { key_only "$1" | ssh-keygen -l -f - | cut -d ' ' -f 2; }

# grep counts a last line without a line end too. wc does not, and a second key could hide there. No comment even in this file,
# because what was deleted can stay in free blocks of the disk, and whoever becomes root in a run can read them.
need_one_key() {
  [ "$(grep -c '' "$here/$1")" = 1 ] && fingerprint "$1" > /dev/null || stop "$1 is not one public key"
  [ "$(wc -w < "$here/$1")" -eq 2 ] || stop "$1 has more in it than the key. Take that away on the workstation, destroy this machine and build it anew, because the text can stay on its disk"
}

# check_cpu <cpuinfo file>: the host must not pass on its virtualization support, and Bun needs AVX2.
check_cpu() {
  if grep -qwE 'vmx|svm' "$1"; then stop "this machine could run virtual machines of its own"; fi
  grep -qw avx2 "$1" || stop "the processor type has no AVX2"
}

# fetch <address> <sha256> <file>: the only way anything is downloaded, apart from apt, which checks signatures.
fetch() {
  curl --fail --silent --show-error --location --proto '=https' --retry 3 --output "$3" "$1"
  echo "$2  $3" | sha256sum --check --quiet - || stop "$1 is not the pinned file"
}

# managed_settings <broker address>
# The dummy stays in ANTHROPIC_AUTH_TOKEN, where claude.env has it. With CLAUDE_CODE_OAUTH_TOKEN the client sends the
# OAuth beta itself, and the broker refuses that from the worker.
managed_settings() {
  jq -n --rawfile env "$here/claude.env" --arg base "$1" '
    [$env | splits("\n") | select(. != "") | capture("^(?<name>[A-Z0-9_]+)=(?<value>.*)$") // error("claude.env has a line that is no NAME=value")]
    | from_entries
    | .ANTHROPIC_BASE_URL = $base
    | {env: ., allowedProviders: ["customEndpoint"], skipWebFetchPreflight: true}'
}

# The payload turns on plugins and marketplaces that would have to come from GitHub.
quiet_settings() {
  jq '.enabledPlugins |= map_values(false) | del(.extraKnownMarketplaces, .statusLine) | .outputStyle = "default"'
}

# The final card has a new hardware address, and its name is not the one seen here: cloud-init calls the build's card
# eth0 through a netplan file that is gone afterward. So the match is on how udev's own names for a wired card
# begin. The worker has one card. No resolver and no default route.
network_file() {
  cat << EOF
network:
  version: 2
  ethernets:
    sandbox:
      match: {name: "en*"}
      dhcp4: false
      dhcp6: false
      accept-ra: false
      link-local: []
      addresses: [$WORKER_IP/$SBX_PREFIX]
EOF
}

# install_packages <package...>, and no others: what is not needed goes.
install_packages() {
  local unwanted
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
  apt-get update -q -o APT::Update::Error-Mode=any   # without it, a list with a bad signature is only a warning
  apt-get install -y -q --no-install-recommends "$@"
  mapfile -t unwanted < <(dpkg-query -W -f '${Package} ${db:Status-Status}\n' snapd unattended-upgrades qemu-guest-agent 2>/dev/null | sed -n 's/ installed$//p')
  [ "${#unwanted[@]}" = 0 ] || apt-get purge -y -q "${unwanted[@]}"
  apt-get clean
}

# install_bun <folder for the download>
install_bun() {
  fetch "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip" "$BUN_SHA256" "$1/bun.zip"
  unzip -q "$1/bun.zip" -d "$1"
  install -m 755 "$1/bun-linux-x64/bun" /usr/local/bin/
}

install_tools() {
  local dir modules=/usr/local/share/powershell/Modules/Pester
  dir=$(mktemp -d -p /var/tmp)   # over 400 MB, and /tmp can be in memory
  install_bun "$dir"
  fetch "https://downloads.claude.ai/claude-code-releases/$CLAUDE_VERSION/linux-x64/claude" "$CLAUDE_SHA256" "$dir/claude"
  fetch "https://github.com/PowerShell/PowerShell/releases/download/v$PWSH_VERSION/powershell-$PWSH_VERSION-linux-x64.tar.gz" "$PWSH_SHA256" "$dir/pwsh.tar.gz"
  fetch "https://www.powershellgallery.com/api/v2/package/Pester/$PESTER_VERSION" "$PESTER_SHA256" "$dir/pester.zip"
  install -m 755 "$dir/claude" /usr/local/bin/
  install -d /opt/powershell "$modules/$PESTER_VERSION"
  tar -xzf "$dir/pwsh.tar.gz" -C /opt/powershell --no-same-owner
  chmod 755 /opt/powershell/pwsh
  ln -sf /opt/powershell/pwsh /usr/local/bin/pwsh
  unzip -q "$dir/pester.zip" -d "$modules/$PESTER_VERSION" -x '_rels/*' 'package/*' '*Content_Types*' '*.nuspec'
  chmod -R a+rX "$modules"
  rm -rf "$dir"
}

# Neither has a password or sudo. sbx relies on nothing outliving the unit it runs them in, so the two ways around
# that are closed: cron with at, and the user manager that anyone may ask logind to keep running.
add_users() {
  local user
  echo root | tee /etc/cron.allow > /etc/at.allow
  for user in agent check; do
    id "$user" > /dev/null 2>&1 || useradd --create-home --shell /bin/bash "$user"
    systemctl --quiet mask "user@$(id -u "$user").service"
  done
}

record_files() { files_hash worker > "$opt/files.sha256"; }

install_job() {
  local file
  install -d "$opt"
  install -m 755 "$here/sbx" "$opt/"
  for file in claude.args preamble.txt ../broker/probe.ts; do install -m 644 "$here/$file" "$opt/"; done
  echo "$GATEWAY_SBX_IP $BROKER_PORT" > "$opt/probe.target"
  record_files
  # Nothing listens on port 1 here, so a refusal comes back. Shows that Bun runs and probe.ts stands on its own.
  [ "$(cd "$opt" && bun "$opt/probe.ts" 127.0.0.1 1)" = refused ] || stop "probe.ts does not work"
}

# The harness and its account layer. Its look at the tools is skipped: it would start Claude Code here, on a network
# that reaches the internet, and this script has just installed the tools itself.
install_payload() {
  local home=/home/agent settings=/home/agent/.claude/settings.json text
  as_agent() { (cd "$home" && runuser -u agent -- env -i HOME="$home" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 POWERSHELL_TELEMETRY_OPTOUT=1 "$@"); }
  as_agent mkdir "$home/agent-harness-core"
  as_agent tar -xf - -C "$home/agent-harness-core" < "$here/harness.tar"
  as_agent pwsh -NoProfile -File "$home/agent-harness-core/install/Install-Account.ps1" -SkipPreflight
  text=$(quiet_settings < "$settings")
  as_agent tee "$settings" <<< "$text" > /dev/null
}

write_settings() {
  local text
  text=$(managed_settings "http://$GATEWAY_SBX_IP:$BROKER_PORT")
  install -d /etc/claude-code
  echo "$text" > /etc/claude-code/managed-settings.json
}

worker_sshd_file() {
  cat << 'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
AllowUsers root
AllowAgentForwarding no
AllowTcpForwarding no
X11Forwarding no
EOF
}

# lock_ssh <sshd file> <root's key folder> <sshd's run folder>: only the runner's key.
lock_ssh() {
  install -d -m 700 "$2"
  key_only runner.pub > "$2/authorized_keys"
  chmod 600 "$2/authorized_keys"
  worker_sshd_file > "$1"
  install -d "$3"
  sshd -t
}

# set_network, the netplan file on stdin: it is written and checked here but starts with the next boot.
set_network() {
  rm -f /etc/netplan/*.yaml
  cat > /etc/netplan/60-sandbox.yaml
  chmod 600 /etc/netplan/60-sandbox.yaml
  netplan generate
}

# What somebody put beside the two scripts. The machine keeps what it needs of it elsewhere.
forget_inputs() { (cd "$here" && rm -f worker.env gateway.env admin.pub runner.pub harness.tar); }

clean_up() {
  forget_inputs
  dpkg -l > "$opt/packages.txt"
  touch /etc/cloud/cloud-init.disabled
  rm -rf /var/lib/cloud/instances /var/lib/cloud/instance /var/lib/apt/lists/* /root/.bash_history /home/*/.bash_history
  journalctl --quiet --rotate --vacuum-time=1s
  find /var/log -type f -exec truncate -s 0 {} +
  find /tmp /var/tmp -mindepth 1 -delete 2>/dev/null || true
}

main() {
  if [ $# != 1 ] || { [ "$1" != api-key ] && [ "$1" != subscription ]; }; then
    echo "usage: worker-setup.sh <api-key | subscription>" >&2
    exit 2
  fi
  read_pins
  read_env worker.env GATEWAY_SBX_IP BROKER_PORT WORKER_IP SBX_PREFIX HARNESS_SHA256
  need_files runner.pub harness.tar ../broker/probe.ts sbx claude.args claude.env preamble.txt
  # It ends up beside the agent and shapes what it does, and it came here by hand.
  echo "$HARNESS_SHA256  $here/harness.tar" | sha256sum --check - > /dev/null 2>&1 || stop "harness.tar is not the file that worker.env names"
  need_one_key runner.pub
  [ "$(id -u)" = 0 ] || stop "this needs root"
  check_cpu /proc/cpuinfo
  # libicu74 is what PowerShell needs and its archive does not hold.
  install_packages "git=$GIT_VERSION" jq curl unzip ca-certificates gnupg libicu74
  install_tools
  add_users
  install_job
  write_settings
  install_payload
  # The file name sorts first, because sshd keeps the first value it reads and cloud-init may have written its own.
  lock_ssh /etc/ssh/sshd_config.d/00-sandbox.conf /root/.ssh /run/sshd
  network_file | set_network
  clean_up
  echo "OK the worker is built and shuts down now"
  shutdown -h now
}

# Sourced by gateway-setup.sh and the tests for its functions, run by a person as a script.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
