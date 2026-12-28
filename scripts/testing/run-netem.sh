#!/usr/bin/env bash
# Run only against the dedicated render-media-stack.mjs project and its
# isolated receiver container. The host interfaces and SSH are never shaped.
set -euo pipefail
viewer=rb-v2-viewer
app=rb-media-test-app-1
test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$app")" = rb-media-test
pid_for() {
  local pid
  pid=$(docker inspect -f '{{.State.Pid}}' "$1")
  ((pid>1))
  test "$(readlink "/proc/$pid/ns/net")" != "$(readlink /proc/1/ns/net)"
  echo "$pid"
}
edge_ip(){ docker inspect -f '{{(index .NetworkSettings.Networks "rb-media-test_edge").IPAddress}}' "$1"; }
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
for spec in 30:0 80:0 150:0 30:0.5 30:1 30:3 30:limited; do
  delay=$((${spec%:*}/2))
  name=net-${spec/:/-}
  condition=${spec#*:}
  shape "$vp" "$vd" delay "${delay}ms"
  if [[ $condition == limited ]]; then
    shape "$ap" "$ad" delay "${delay}ms" rate 1200kbit
  else
    shape "$ap" "$ad" delay "${delay}ms" loss "${condition}%"
  fi
  echo "$name"
  docker exec -e LOAD_USERS=1 -e LOAD_PHASE_SECONDS=20 -e LOAD_OUT="test-results/$name" \
    -e LOAD_PHASES=animated -e LOAD_RECONNECT=0 "$viewer" node scripts/testing/viewer.mjs || echo "$name failed"
  clean
done
