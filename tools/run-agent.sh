#!/usr/bin/env bash
# Drive an arm agent: call its /tick over and over, one tile per call.
#
# A mim has no loop of its own, so something has to do this. On a robot box the
# ROS skill server is already running and can do it; this script is the simple
# way to do it by hand, and for demos.
#
#   tools/run-agent.sh                                  # localhost:8101
#   tools/run-agent.sh http://192.168.1.42:8083/api/arm-agent/v1 0.4
set -euo pipefail
URL="${1:-http://localhost:8101}"
EVERY="${2:-0.4}"

echo "Ticking $URL every ${EVERY}s. Ctrl+C to stop."
while true; do
  OUT=$(curl -s -X POST "$URL/tick" -H 'content-type: application/json' || echo '{"did":"error","reason":"agent unreachable"}')
  DID=$(printf '%s' "$OUT" | sed -n 's/.*"did":"\([a-z]*\)".*/\1/p')
  case "$DID" in
    placed) printf '%s\n' "$OUT" | sed -n 's/.*"row":\([0-9]*\),"col":\([0-9]*\).*/  placed r\1c\2/p' ;;
    failed|error) printf '  %s\n' "$OUT" ;;
  esac
  sleep "$EVERY"
done
