#!/usr/bin/env bash
# start-check.sh <number> <phase>
# Proxmox runs this at each start and stop of the two machines, as their hookscript, whoever asks for it. When it fails
# in the phase pre-start, the machine does not start. vm-finish.sh puts it in place.
# All it knows is where the scripts are, so it is the same on every host. Without them no machine starts. The limit is
# there because Proxmox holds a lock on the machine meanwhile. Nothing of the caller's environment gets through.
exec /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin timeout 60 /bin/bash /root/sandbox/host-watch.sh hook "$@"
