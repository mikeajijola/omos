#!/usr/bin/env bash
# Coder-inspired Kubernetes NetworkPolicy Boot Gate & 5-Second Watchdog
# for omos-sandbox-worker pods.
#
# Prevents the classic Kubernetes pod-startup CNI race condition where a
# container begins running before the CNI plugin has installed its
# NetworkPolicy eBPF/iptables rules, and continuously verifies every 5 seconds
# that the Kubernetes API server remains unreachable.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "FATAL: worker-entrypoint.sh requires a command to execute" >&2
  exit 2
fi

# Fast path for local dev / Docker / non-Kubernetes environments.
if [ "${OMOS_NETPOL_GATE:-0}" != "1" ] || [ -z "${KUBERNETES_SERVICE_HOST:-}" ] || [ -z "${KUBERNETES_SERVICE_PORT:-}" ]; then
  exec "$@"
fi

GATE_TIMEOUT_SEC="${OMOS_NETPOL_GATE_TIMEOUT_SEC:-30}"
WATCHDOG_INTERVAL_SEC="${OMOS_NETPOL_WATCHDOG_INTERVAL_SEC:-5}"
PROBE_TIMEOUT_SEC="${OMOS_NETPOL_PROBE_TIMEOUT_SEC:-2}"

# Returns 0 if TCP connect to the Kubernetes API server SUCCEEDS (UNSAFE / reachable),
# and non-zero if TCP connect FAILS or times out (SAFE / blocked by NetworkPolicy).
probe_k8s_api() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -B -c '
import socket, sys
host = sys.argv[1]
port = int(sys.argv[2])
timeout = float(sys.argv[3])
s = socket.create_connection((host, port), timeout=timeout)
s.close()
' "$KUBERNETES_SERVICE_HOST" "$KUBERNETES_SERVICE_PORT" "$PROBE_TIMEOUT_SEC" >/dev/null 2>&1
    return $?
  fi

  if command -v node >/dev/null 2>&1; then
    node -e '
const net = require("node:net");
const host = process.argv[1];
const port = Number(process.argv[2]);
const timeoutMs = Math.max(100, Math.round(Number(process.argv[3]) * 1000));
const sock = net.createConnection({ host, port });
const timer = setTimeout(() => { sock.destroy(); process.exit(1); }, timeoutMs);
sock.once("connect", () => { clearTimeout(timer); sock.destroy(); process.exit(0); });
sock.once("error", () => { clearTimeout(timer); process.exit(1); });
' "$KUBERNETES_SERVICE_HOST" "$KUBERNETES_SERVICE_PORT" "$PROBE_TIMEOUT_SEC" >/dev/null 2>&1
    return $?
  fi

  echo "FATAL: NetworkPolicy gate requires python3 or node for TCP probing" >&2
  exit 1
}

# 1. Boot gate: refuse to launch the worker until K8s API TCP probe FAILS.
DEADLINE=$(( $(date +%s) + GATE_TIMEOUT_SEC ))
while probe_k8s_api; do
  NOW_SEC=$(date +%s)
  if [ "$NOW_SEC" -ge "$DEADLINE" ]; then
    echo "FATAL: NetworkPolicy boot gate timed out after ${GATE_TIMEOUT_SEC}s; Kubernetes API (${KUBERNETES_SERVICE_HOST}:${KUBERNETES_SERVICE_PORT}) is still reachable" >&2
    exit 1
  fi
  sleep 1
done

WORKER_PID=""
WATCHDOG_PID=""

cleanup_watchdog() {
  if [ -n "$WATCHDOG_PID" ] && kill -0 "$WATCHDOG_PID" 2>/dev/null; then
    kill -TERM "$WATCHDOG_PID" 2>/dev/null || true
    wait "$WATCHDOG_PID" 2>/dev/null || true
  fi
}

forward_signal() {
  local sig="$1"
  if [ -n "$WORKER_PID" ] && kill -0 "$WORKER_PID" 2>/dev/null; then
    kill "-${sig}" "$WORKER_PID" 2>/dev/null || true
  fi
}

trap 'forward_signal TERM' TERM
trap 'forward_signal INT' INT

# Preserve original stdin fd for stdio-attached workers (e.g. `/opt/fx ui-host --stdio`),
# because non-interactive bash redirects backgrounded commands' fd 0 to /dev/null.
exec 3<&0
"$@" <&3 &
WORKER_PID=$!
exec 3<&-

# 2. Continuous 5-second watchdog: terminate worker immediately if NetworkPolicy ever drops.
(
  SLEEP_PID=""
  trap 'if [ -n "$SLEEP_PID" ]; then kill "$SLEEP_PID" 2>/dev/null || true; fi; exit 0' TERM INT
  while kill -0 "$WORKER_PID" 2>/dev/null; do
    sleep "$WATCHDOG_INTERVAL_SEC" &
    SLEEP_PID=$!
    wait "$SLEEP_PID" 2>/dev/null || true
    SLEEP_PID=""
    kill -0 "$WORKER_PID" 2>/dev/null || exit 0
    if probe_k8s_api; then
      echo "FATAL: NetworkPolicy gate breached: Kubernetes API (${KUBERNETES_SERVICE_HOST}:${KUBERNETES_SERVICE_PORT}) became reachable" >&2
      kill -TERM "$WORKER_PID" 2>/dev/null || true
      sleep 1
      kill -KILL "$WORKER_PID" 2>/dev/null || true
      exit 1
    fi
  done
) </dev/null &
WATCHDOG_PID=$!

set +e
wait "$WORKER_PID"
WORKER_STATUS=$?
set -e

cleanup_watchdog
exit "$WORKER_STATUS"
