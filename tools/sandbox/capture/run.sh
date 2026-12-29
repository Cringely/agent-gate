#!/usr/bin/env bash
# run.sh <claude binary> <model> <out dir> <scenario> <variable that holds the dummy> [home to copy] [work folder to copy]
# Runs Claude Code against the capture server with no route out, as an ordinary user. The home is empty unless
# one is given. TURNS sets the turn limit. The exit code goes to <out dir>/exit.
# <out dir> must be new and stays root's own, because root writes into it. Only its requests folder belongs to the
# capture user, who could otherwise swap a file there for a link and have root write through it.
set -euo pipefail
claude=$1 model=$2 out=$3 scenario=$4 var=$5 home= work= code=0
# The script changes to a folder of the capture user's, where root would write to a path that is not full.
for path in "$claude" "$out" "${6:-/}" "${7:-/}"; do
  [[ $path == /* ]] || { echo "run.sh: every path must start with /" >&2; exit 2; }
done
here=$(cd "$(dirname "$0")" && pwd)
bun=/usr/local/bin/bun   # must be readable by the capture user
mkdir "$out"; mkdir "$out/requests"
id capture >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin capture
stop() {
  pkill -TERM -u capture -f capture/server.ts || true
  ip netns del sbxcap 2>/dev/null || true
  [ -z "$home" ] || rm -rf "$home"
  [ -z "$work" ] || rm -rf "$work"
}
trap stop EXIT
home=$(mktemp -d /tmp/capture-home.XXXXXX)
work=$(mktemp -d /tmp/capture-work.XXXXXX)
[ -z "${6:-}" ] || cp -a "$6/." "$home/"
[ -z "${7:-}" ] || cp -a "$7/." "$work/"
chown -R capture: "$home" "$work" "$out/requests"
ip netns del sbxcap 2>/dev/null || true
ip netns add sbxcap
ip -n sbxcap link set lo up
inside() { ip netns exec sbxcap runuser -u capture -- env -i HOME="$home" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 "$@"; }
inside "$bun" "$here/server.ts" --out "$out/requests" --port 8787 --scenario "$scenario" > "$out/shape.json" &
sleep 1
vars=$(grep -v '^ANTHROPIC_AUTH_TOKEN=' "$here/../image/claude.env")   # on its own, so that a failure stops the script
mapfile -t vars <<< "$vars"
mapfile -t args < "$here/../image/claude.args"
cd "$work"
echo 'Run the command the tool asks for, then say done.' |
  inside "${vars[@]}" "$var=sandbox-dummy" ANTHROPIC_BASE_URL=http://127.0.0.1:8787 \
    strace -f -qq -e trace=connect -o "$out/requests/connect.log" \
    "$claude" "${args[@]}" --model "$model" --max-turns "${TURNS:-6}" > "$out/claude.jsonl" 2> "$out/claude.err" || code=$?
echo "$code" > "$out/exit"
pkill -TERM -u capture -f capture/server.ts
sleep 1
