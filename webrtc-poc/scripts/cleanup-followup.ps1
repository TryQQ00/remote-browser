# Cleanup for the WebRTC follow-up PoC resources (containers, networks and,
# optionally, the images pulled/built for it).
#
# Only resources created by this follow-up are touched:
#   containers: rb-webrtc-poc-sender, rb-webrtc-poc-receiver,
#               rb-webrtc-poc-turn, rb-porttest
#   networks:   rb-webrtc-poc-turn, rb-webrtc-poc-viewer
#   images:     coturn/coturn:4.7.0, remote-browser-webrtc-poc:local (with -RemoveImages)
#
# It never prunes global Docker build cache, volumes or unrelated images.
param(
  [switch]$RemoveImages
)

$ErrorActionPreference = 'Continue'
$containers = @('rb-webrtc-poc-receiver', 'rb-webrtc-poc-sender', 'rb-webrtc-poc-turn', 'rb-porttest')
$networks = @('rb-webrtc-poc-turn', 'rb-webrtc-poc-viewer')
$images = @('coturn/coturn:4.7.0', 'remote-browser-webrtc-poc:local', 'alpine:3.20')

foreach ($name in $containers) {
  $existing = & docker ps -a --filter "name=^/${name}$" --format '{{.Names}}'
  if ($existing -contains $name) {
    Write-Host "[cleanup] removing container $name"
    & docker rm -f $name | Out-Null
  }
}
foreach ($name in $networks) {
  $existing = & docker network ls --filter "name=^${name}$" --format '{{.Name}}'
  if ($existing -contains $name) {
    Write-Host "[cleanup] removing network $name"
    & docker network rm $name 2>&1 | Out-Null
  }
}
if ($RemoveImages) {
  foreach ($image in $images) {
    $existing = & docker images --format '{{.Repository}}:{{.Tag}}'
    if ($existing -contains $image) {
      Write-Host "[cleanup] removing image $image"
      & docker image rm $image 2>&1 | Out-Null
    }
  }
}
Write-Host '[cleanup] remaining rb-webrtc-poc resources:'
& docker ps -a --filter 'name=rb-webrtc-poc' --format 'container {{.Names}} ({{.Status}})'
& docker network ls --filter 'name=rb-webrtc-poc' --format 'network {{.Name}}'
& docker images --format '{{.Repository}}:{{.Tag}}' | Where-Object { $_ -match 'webrtc-poc|coturn' } | ForEach-Object { "image $_" }
