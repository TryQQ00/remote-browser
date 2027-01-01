#!/usr/bin/env bash
# Run only against the dedicated render-media-stack.mjs project and its
# isolated receiver container. The host interfaces and SSH are never shaped.
set -euo pipefail
project=${MEDIA_PROJECT:-rb-media-test}
case "$project" in
  rb-media-test) viewer=rb-v2-viewer ;;
  rb-astra) viewer=rb-astra-viewer ;;
  *) exit 2 ;;
esac
app=$project-app-1
test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$app")" = "$project"
pid_for() {
  local pid
  pid=$(docker inspect -f '{{.State.Pid}}' "$1")
  ((pid>1))
  test "$(readlink "/proc/$pid/ns/net")" != "$(readlink /proc/1/ns/net)"
  echo "$pid"
}
edge_ip(){ docker inspect -f '{{(index .NetworkSettings.Networks "'${project}'_edge").IPAddress}}' "$1"; }
vp=$(pid_for "$viewer")
ap=$(pid_for "$app")
vi=$(edge_ip "$viewer")
ai=$(edge_ip "$app")
test -n "$ai" && test -n "$vi" || exit 1
netdev() { nsenter -t "$1" -n ip route get "$2" | awk 'NR==1 {for(i=1;i<=NF;i++) if ($i=="dev") print $(i+1)}'; }
vd=$(netdev "$vp" "$ai")
ad=$(netdev "$ap" "$vi")
[[ $vd =~ ^eth[0-9]+$ && $ad =~ ^eth[0-9]+$ ]]
shape() {
  local pid=$1 dev=$2
  shift 2
  nsenter -t "$pid" -n tc qdisc replace dev "$dev" root netem limit 128 "$@"
}
clean() {
  if [[ $(pid_for "$app") == "$ap" ]]; then nsenter -t "$ap" -n tc qdisc del dev "$ad" root 2>/dev/null || true; fi
  if [[ $(pid_for "$viewer") == "$vp" ]]; then nsenter -t "$vp" -n tc qdisc del dev "$vd" root 2>/dev/null || true; fi
}
trap clean EXIT
if [[ ${1:-} == outage ]]; then
  for scenario in restart fallback; do
    count=1
    [[ $scenario == fallback ]] && count=2
    name=${PREFIX:-}outage-$scenario
    log=$(mktemp)
    docker exec -e LOAD_USERS=1 -e LOAD_PHASE_SECONDS=3 -e LOAD_OUT="test-results/$name" \
      -e LOAD_DEVICE=hd -e LOAD_OUTAGE_COUNT="$count" -e LOAD_OUTAGE_CLOCK=1 -e LOAD_DEBUG=1 -e LOAD_PHASES=chat -e LOAD_OUTAGE="$scenario" -e LOAD_RECONNECT=0 \
      "$viewer" node scripts/testing/viewer.mjs >"$log" 2>&1 &
    job=$!
    for ((attempt=1; attempt<=count; attempt++)); do
    for _ in {1..700}; do
      if [[ $(grep -c '"event":"outage_ready"' "$log") -ge $attempt ]]; then break; fi
      kill -0 "$job" 2>/dev/null || break
      sleep 0.1
    done
    [[ $(grep -c '"event":"outage_ready"' "$log") -ge $attempt ]] || { tail -3 "$log"; exit 1; }
    test "$(pid_for "$app")" == "$ap"
    # Only the test bridge's video datagrams are lost. Keep control TCP
    # working so the client can signal a single ICE restart and fallback.
    nsenter -t "$ap" -n tc qdisc replace dev "$ad" root handle 1: prio bands 3 \
      priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
    nsenter -t "$ap" -n tc qdisc add dev "$ad" parent 1:3 handle 30: netem loss 100%
    # Match the sender, not the initial receiver IP: an ICE restart can
    # select the test TURN relay, silently escaping a destination filter.
    for port in 42001 42002 42003; do
      nsenter -t "$ap" -n tc filter add dev "$ad" parent 1: protocol ip prio 1 u32 \
        match ip protocol 17 0xff match ip sport "$port" 0xffff flowid 1:3
    done
    if [[ $scenario == restart ]]; then sleep 5.5; else sleep 15; fi
    clean
    mark=restored
    if (( attempt > 1 )); then mark=restored$attempt; fi
    date +%s%3N >"results/$name/$mark.tmp"
    mv "results/$name/$mark.tmp" "results/$name/$mark"
    done
    wait "$job" || { tail -3 "$log"; exit 1; }
    grep -E '"event":"(outage_recovered|failure)"' "$log" || true
    unlink "$log"
  done
  exit
fi
for spec in ${SPECS:-30:0 80:0 150:0 30:0.5 30:1 30:3 30:limited}; do
  delay=$((${spec%:*}/2))
  name=${PREFIX:-}net-${spec/:/-}
  condition=${spec#*:}
  shape "$vp" "$vd" delay "${delay}ms"
  if [[ $condition == limited ]]; then
    shape "$ap" "$ad" delay "${delay}ms" rate 1200kbit
  else
    shape "$ap" "$ad" delay "${delay}ms" loss "${condition}%"
  fi
  echo "$name"
  docker exec -e LOAD_USERS="${LOAD_USERS:-1}" -e LOAD_PHASE_SECONDS="${LOAD_PHASE_SECONDS:-20}" -e LOAD_DEVICE=hd -e LOAD_ICE=direct -e LOAD_OUT="test-results/$name" \
    -e LOAD_SCREENSHOTS="${LOAD_SCREENSHOTS:-0}" -e LOAD_PHASES="${LOAD_PHASES:-animated}" \
    -e LOAD_RECONNECT=0 "$viewer" node scripts/testing/viewer.mjs || echo "$name failed"
  clean
done
