#!/bin/sh
# Install or update forge-metrics-agent on one host, over SSH.
#
#   deploy/install-agent.sh [--force] <ssh-target> <ingest-url> [ssh options...] </dev/null
#   printf '%s' "$token" | deploy/install-agent.sh [--force] <ssh-target> <ingest-url> ...
#
# Hosts self-identify: the agent sends the host's own /etc/hostname (mounted
# read-only) as X-Forge-Host, and the backend rejects a token that does not
# belong to that host (403), so a token copied to the wrong machine can never
# post as its owner.
#
# Hosts whose hostname is not their dashboard id (e.g. the admin droplet) set
# FORGE_HOST_ID=<id> in the operator's environment to override it explicitly.
# Token handling, on the target:
#   - no token on stdin, none on the host: a fresh one is generated ON the host;
#     only its host id and sha256 are printed, for FORGE_INGEST_TOKEN_SHA256.
#   - no token on stdin, one on the host: the existing token is kept.
#   - token on stdin: written to /var/lib/forge-metrics/token (0600, root), but
#     an existing DIFFERENT token is never overwritten without --force.
# The token itself is never echoed or passed in argv.
# The agent runs as a docker container: python:3.12-alpine, --network host so
# /proc/net/dev shows the host's interfaces, read-only root, no capabilities.
# --pid host lets it see soldr paired-worker attestation processes in /proc
# (read-only: no capabilities, so it cannot signal or trace them).
# Static hardware (CPU, RAM, disks, btrfs profiles) comes from /proc and the
# container's default read-only /sys; /dev/disk/by-label is bind-mounted
# read-only for disk labels.
# Idempotent: re-running replaces the script and restarts the container.
# FORGE_IO_STALL_SNAPSHOT=1 enables the host-side D-state sampler on systemd hosts.
# FORGE_INGEST_FORMAT=protobuf makes the agent post a Protobuf IngestEnvelope to
# /api/v2/ingest (default json; the agent falls back to JSON when the server lacks it).
set -eu

force=0
if [ "${1:-}" = --force ]; then
  force=1
  shift
fi
target=${1:?ssh target, e.g. root@192.168.1.173}
url=${2:?ingest URL, e.g. https://forge-ci-com.onrender.com/api/ingest}
shift 2

here=$(cd "$(dirname "$0")/.." && pwd)
agent="$here/agent/forge_metrics_agent.py"
agent_env="$here/agent/_env.py"
agent_gates="$here/agent/remote_gates_snapshot.py"
agent_pkg="$here/agent/forge_metrics"
image="python:3.12-alpine"
io_stalls=0
if [ "${FORGE_IO_STALL_SNAPSHOT:-0}" = 1 ]; then io_stalls=1; fi

ingest_format=${FORGE_INGEST_FORMAT:-json}
case $ingest_format in
  json|protobuf) ;;
  *) echo "FORGE_INGEST_FORMAT must be json or protobuf" >&2; exit 2 ;;
esac

host_override=${FORGE_HOST_ID:-}
case $host_override in
  *[!a-z0-9-]*) echo "FORGE_HOST_ID must be lowercase letters, digits and dashes" >&2; exit 2 ;;
esac

token=''
if [ ! -t 0 ]; then
  token=$(cat)
fi
case $token in
  *[!A-Za-z0-9._~+/=-]*) echo "token on stdin has unexpected characters" >&2; exit 2 ;;
esac

# shellcheck disable=SC2029  # $url, $ingest_format and $image are expanded locally on purpose
{
  printf '%s\n' "$token"
  base64 < "$agent_env" | tr -d '\n'
  printf '\n'
  base64 < "$agent_gates" | tr -d '\n'
  printf '\n'
  tar -czf - -C "$(dirname "$agent_pkg")" --exclude='__pycache__' --exclude='*.pyc' "$(basename "$agent_pkg")" | base64 | tr -d '\n'
  printf '\n'
  cat "$agent"
} | ssh "$@" "$target" "
  set -eu
  install -d -m 0700 /var/lib/forge-metrics
  IFS= read -r token || token=''
  IFS= read -r env_b64
  IFS= read -r gates_b64
  IFS= read -r pkg_b64
  umask 077
  tf=/var/lib/forge-metrics/token
  host_id='$host_override'
  [ -n \"\$host_id\" ] || host_id=\$(tr -d '[:space:]' < /etc/hostname)
  [ -n \"\$host_id\" ] || { echo 'target has an empty /etc/hostname' >&2; exit 3; }
  existing=''
  [ -s \"\$tf\" ] && existing=\$(tr -d '[:space:]' < \"\$tf\")
  if [ -z \"\$token\" ]; then
    if [ -z \"\$existing\" ]; then
      od -An -tx1 -N32 /dev/urandom | tr -d ' \\n' > \"\$tf\"
      echo \"generated a fresh token on \$host_id\"
    fi
  elif [ -n \"\$existing\" ] && [ \"\$existing\" != \"\$token\" ] && [ $force != 1 ]; then
    echo \"refusing: \$host_id already has a different token (re-run with --force to replace it)\" >&2
    exit 4
  else
    printf '%s' \"\$token\" > \"\$tf\"
  fi
  chmod 0600 \"\$tf\"
  echo \"host=\$host_id token_sha256=\$(tr -d '[:space:]' < \"\$tf\" | sha256sum | cut -d' ' -f1)\"
  printf '%s' \"\$env_b64\" | base64 -d > /var/lib/forge-metrics/_env.py
  chmod 0644 /var/lib/forge-metrics/_env.py
  printf '%s' \"\$gates_b64\" | base64 -d > /var/lib/forge-metrics/remote_gates_snapshot.py
  chmod 0755 /var/lib/forge-metrics/remote_gates_snapshot.py
  rm -rf /var/lib/forge-metrics/forge_metrics.new
  mkdir -m 0755 /var/lib/forge-metrics/forge_metrics.new
  printf '%s' \"\$pkg_b64\" | base64 -d | tar -xzf - -C /var/lib/forge-metrics/forge_metrics.new
  rm -rf /var/lib/forge-metrics/forge_metrics
  mv /var/lib/forge-metrics/forge_metrics.new/forge_metrics /var/lib/forge-metrics/forge_metrics
  rmdir /var/lib/forge-metrics/forge_metrics.new
  chmod 0755 /var/lib/forge-metrics/forge_metrics
  chmod 0644 /var/lib/forge-metrics/forge_metrics/*.py
  cat > /var/lib/forge-metrics/agent.py
  chmod 0644 /var/lib/forge-metrics/agent.py
  docker pull -q $image >/dev/null
  if [ $io_stalls = 1 ]; then
    mkdir -p -m 0755 /run/forge
    install -m 0644 /var/lib/forge-metrics/_env.py /usr/local/lib/_env.py.new
    mv /usr/local/lib/_env.py.new /usr/local/lib/_env.py
    install -m 0755 /var/lib/forge-metrics/remote_gates_snapshot.py /usr/local/lib/remote_gates_snapshot.py.new
    mv /usr/local/lib/remote_gates_snapshot.py.new /usr/local/lib/remote_gates_snapshot.py
    rm -rf /usr/local/lib/forge_metrics.new
    cp -a /var/lib/forge-metrics/forge_metrics /usr/local/lib/forge_metrics.new
    rm -rf /usr/local/lib/forge_metrics
    mv /usr/local/lib/forge_metrics.new /usr/local/lib/forge_metrics
    install -m 0644 /var/lib/forge-metrics/agent.py /usr/local/lib/forge-metrics-agent.py.new
    mv /usr/local/lib/forge-metrics-agent.py.new /usr/local/lib/forge-metrics-agent.py
    cat > /etc/systemd/system/forge-io-stall-snapshot.service <<'UNIT'
[Unit]
Description=Snapshot Linux D-state stall attribution for Forge Metrics

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I /usr/local/lib/forge-metrics-agent.py --snapshot-io-stalls
DynamicUser=yes
AmbientCapabilities=CAP_SYS_PTRACE CAP_DAC_READ_SEARCH
CapabilityBoundingSet=CAP_SYS_PTRACE CAP_DAC_READ_SEARCH
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadOnlyPaths=/proc
PrivateTmp=yes
PrivateNetwork=yes
RestrictAddressFamilies=AF_UNIX
SystemCallFilter=~@network-io ptrace process_vm_readv process_vm_writev
RestrictNamespaces=yes
SystemCallArchitectures=native
LockPersonality=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RuntimeDirectory=forge/forge-io-stalls
RuntimeDirectoryMode=0755
RuntimeDirectoryPreserve=yes
MemoryMax=32M
CPUQuota=5%
TimeoutStartSec=8
UNIT
    cat > /etc/systemd/system/forge-io-stall-snapshot.timer <<'UNIT'
[Unit]
Description=Refresh Linux D-state stall attribution

[Timer]
OnActiveSec=1s
OnUnitActiveSec=5s
AccuracySec=100ms

[Install]
WantedBy=timers.target
UNIT
    chmod 0644 /etc/systemd/system/forge-io-stall-snapshot.service /etc/systemd/system/forge-io-stall-snapshot.timer
    systemctl daemon-reload
    systemctl enable --now forge-io-stall-snapshot.timer
  fi
  # Rotation options exist only for json-file; journald (NixOS hosts) rotates itself.
  logopts=''
  if [ \"\$(docker info --format '{{.LoggingDriver}}')\" = json-file ]; then
    logopts='--log-opt max-size=1m --log-opt max-file=2'
  fi
  runner_mount=''
  if [ -d /run/forge ]; then
    runner_mount='--mount type=bind,src=/run/forge,dst=/run/forge,readonly'
  fi
  # Filesystem labels (e.g. forge-build) for the static hardware summary; the
  # symlinks only name devices, so this exposes no device nodes.
  label_mount=''
  if [ -d /dev/disk/by-label ]; then
    label_mount='--mount type=bind,src=/dev/disk/by-label,dst=/run/forge-host/disk-by-label,readonly'
  fi
  # Host cgroup v2 hierarchy (read-only) for exact per-workload CPU accounting
  # (CI jobs vs paired/gate attestations vs system) across container cgroupns.
  cgroup_mount=''
  if [ -d /sys/fs/cgroup ]; then
    cgroup_mount='--mount type=bind,src=/sys/fs/cgroup,dst=/run/forge-host/cgroup,readonly -e FORGE_CGROUP_ROOT=/run/forge-host/cgroup'
  fi
  nginx_log_mount=''
  if [ -d /var/log/nginx ]; then
    nginx_log_mount='--mount type=bind,src=/var/log/nginx,dst=/var/log/nginx,readonly'
    nginx_gid=\$(getent group nginx 2>/dev/null | cut -d: -f3 || true)
    case \"\$nginx_gid\" in
      ''|*[!0-9]*) ;;
      *) nginx_log_mount=\"\$nginx_log_mount --group-add \$nginx_gid\" ;;
    esac
  fi
  fleet_mount=''
  case \"\$host_id\" in
    dell-*)
      mkdir -p -m 0755 /run/gh-runner /var/lib/gh-runner-deploy /run/forge-attestation
      fleet_mount='--mount type=bind,src=/run/gh-runner,dst=/run/gh-runner,readonly --mount type=bind,src=/var/lib/gh-runner-deploy,dst=/var/lib/gh-runner-deploy,readonly --mount type=bind,src=/run/forge-attestation,dst=/run/forge-attestation,readonly'
      ;;
  esac
  jobs_mount=''
  if [ \"\$host_id\" = admin-droplet ]; then
    # Query systemd as an unprivileged host user and expose only the snapshot.
    # The container never receives either the system bus or the Docker socket.
    install -m 0644 /var/lib/forge-metrics/_env.py /usr/local/lib/_env.py.new
    mv /usr/local/lib/_env.py.new /usr/local/lib/_env.py
    install -m 0755 /var/lib/forge-metrics/remote_gates_snapshot.py /usr/local/lib/remote_gates_snapshot.py.new
    mv /usr/local/lib/remote_gates_snapshot.py.new /usr/local/lib/remote_gates_snapshot.py
    rm -rf /usr/local/lib/forge_metrics.new
    cp -a /var/lib/forge-metrics/forge_metrics /usr/local/lib/forge_metrics.new
    rm -rf /usr/local/lib/forge_metrics
    mv /usr/local/lib/forge_metrics.new /usr/local/lib/forge_metrics
    install -m 0644 /var/lib/forge-metrics/agent.py /usr/local/lib/forge-metrics-agent.py.new
    mv /usr/local/lib/forge-metrics-agent.py.new /usr/local/lib/forge-metrics-agent.py
    cat > /etc/systemd/system/metrics-admin-snapshot.service <<'UNIT'
[Unit]
Description=Snapshot Forge admin jobs for the metrics agent

[Service]
Type=oneshot
User=nobody
RuntimeDirectory=forge-metrics-admin
RuntimeDirectoryPreserve=yes
ExecStart=/usr/bin/python3 /usr/local/lib/forge-metrics-agent.py --snapshot-admin-jobs
TimeoutStartSec=10
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
UNIT
    cat > /etc/systemd/system/metrics-admin-snapshot.timer <<'UNIT'
[Unit]
Description=Refresh the Forge admin jobs snapshot

[Timer]
OnActiveSec=5s
OnUnitInactiveSec=5s
AccuracySec=1s

[Install]
WantedBy=timers.target
UNIT
    chmod 0644 /etc/systemd/system/metrics-admin-snapshot.service /etc/systemd/system/metrics-admin-snapshot.timer
    systemctl daemon-reload
    systemctl start metrics-admin-snapshot.service
    systemctl enable --now metrics-admin-snapshot.timer
    jobs_mount='--mount type=bind,src=/run/forge-metrics-admin,dst=/run/forge-metrics-admin,readonly'
  fi
  docker rm -f forge-metrics-agent >/dev/null 2>&1 || true
  # shellcheck disable=SC2086
  docker run -d --name forge-metrics-agent \
    --restart unless-stopped \
    --network host --pid host \
    --read-only --cap-drop ALL --security-opt no-new-privileges \
    --memory 64m --cpus 0.2 --pids-limit 32 \
    \$logopts \$runner_mount \$label_mount \$cgroup_mount \$nginx_log_mount \$jobs_mount \$fleet_mount \
    -v /var/lib/forge-metrics:/etc/forge-metrics:ro \
    -v /etc/hostname:/etc/forge-host/hostname:ro \
    -e FORGE_INGEST_URL=$url \
    -e FORGE_INGEST_FORMAT=$ingest_format \
    -e FORGE_HOST_ID=\$host_id \
    -e FORGE_INGEST_TOKEN_FILE=/etc/forge-metrics/token \
    $image python /etc/forge-metrics/agent.py >/dev/null
  sleep 8
  docker ps --filter name=forge-metrics-agent --format '{{.Names}} {{.Status}}'
  docker logs --tail 5 forge-metrics-agent 2>&1
"
