#requires -Version 5.1
<#
.SYNOPSIS
  Build and run the isolated WebRTC PoC suite locally with Docker Desktop.

.DESCRIPTION
  Creates only PoC-named resources (network rb-webrtc-poc, containers
  rb-webrtc-poc-*) and writes evidence into webrtc-poc/results. It never
  touches the production compose stack, images, profiles or containers.

  The suite:
    1. builds the PoC image (Ubuntu 24.04 + pinned Google Chrome 159 + GStreamer)
    2. starts Xvfb :99 + fluxbox + xlogo + headed Chrome + local signalling
    3. proves window-only capture (Chrome XID) vs the X root window
    4. measures a Chrome-animation baseline (no WebRTC viewer)
    5. runs end-to-end WebRTC tests (H.264/VP8, 15/30 fps, 2-core and 0.75-core caps)
    6. writes results/summary.{json,md}

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File webrtc-poc/scripts/run-poc.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File webrtc-poc/scripts/run-poc.ps1 -SkipBuild -KeepRunning
#>
param(
  [string]$Token = "poc-token-local",
  [switch]$SkipBuild,
  [switch]$KeepRunning,
  [switch]$Quick,
  [switch]$SkipBaseline
)

$ErrorActionPreference = "Stop"
$pocRoot = Split-Path -Parent $PSScriptRoot
$resultsDir = Join-Path $pocRoot "results"
$image = "remote-browser-webrtc-poc:local"
$network = "rb-webrtc-poc"
$senderName = "rb-webrtc-poc-sender"
$healthUrl = "http://127.0.0.1:18080/healthz"
$pocDir = "/opt/webrtc-poc"

New-Item -ItemType Directory -Force -Path $resultsDir | Out-Null

function Wait-Until {
  param(
    [Parameter(Mandatory = $true)][scriptblock]$Condition,
    [int]$TimeoutSec = 45,
    [string]$What = "condition"
  )
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    try {
      if (& $Condition) { return $true }
    } catch {
      # keep waiting
    }
    Start-Sleep -Milliseconds 500
  }
  Write-Host "TIMEOUT waiting for $What after ${TimeoutSec}s" -ForegroundColor Red
  return $false
}

function Get-Health {
  try {
    return Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
  } catch {
    return $null
  }
}

function Get-ContainerNames {
  param([string]$Filter)
  $names = & docker ps -a --filter "name=$Filter" --format "{{.Names}}" 2>$null
  if ($LASTEXITCODE -ne 0) { return @() }
  return @($names | Where-Object { $_ })
}

function Stop-PocContainers {
  foreach ($name in (Get-ContainerNames "rb-webrtc-poc-receiver")) {
    & docker rm -f $name *> $null
  }
  if (Get-ContainerNames $senderName) {
    & docker rm -f $senderName *> $null
  }
}

function Get-SignalLogTail {
  param([int]$Lines = 40)
  try {
    & docker exec $senderName sh -c "tail -$Lines /tmp/signal-server.log" 2>&1
  } catch {
    # ignore
  }
}

# ---------------------------------------------------------------------------
# 0. Clean previous PoC artifacts (only within webrtc-poc/results).
# ---------------------------------------------------------------------------
Write-Host "== Cleaning previous PoC test artifacts ==" -ForegroundColor Cyan
Get-ChildItem $resultsDir -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -match '^(report|snapshot|sdp|session|sidecar|metrics|summary)-' -or $_.Name -in @('summary.json', 'summary.md') } |
  Remove-Item -Force -ErrorAction SilentlyContinue

# ---------------------------------------------------------------------------
# 1. Build image.
# ---------------------------------------------------------------------------
if (-not $SkipBuild) {
  Write-Host "== Building $image ==" -ForegroundColor Cyan
  & docker build -t $image -f (Join-Path $pocRoot "Dockerfile") $pocRoot
  if ($LASTEXITCODE -ne 0) { throw "docker build failed" }
} else {
  Write-Host "== Skipping image build (reusing $image) ==" -ForegroundColor DarkGray
}

# ---------------------------------------------------------------------------
# 2. Network + sender.
# ---------------------------------------------------------------------------
& docker network inspect $network *> $null
if ($LASTEXITCODE -ne 0) {
  & docker network create $network | Out-Null
}

Stop-PocContainers

$senderCpus = 2.0
Write-Host "== Starting sender container ($senderName, cpus=$senderCpus) ==" -ForegroundColor Cyan
$senderArgs = @(
  "run", "-d", "--name", $senderName, "--network", $network, "--init",
  "--cpus", "$senderCpus", "--memory", "2g", "--shm-size", "256m",
  "-p", "127.0.0.1:18080:8080",
  "-v", "${resultsDir}:/results",
  "-e", "POC_TOKEN=$Token", "-e", "POC_ROLE=sender",
  $image
)
& docker @senderArgs | Out-Null
if ($LASTEXITCODE -ne 0) { throw "failed to start sender container" }

$ready = Wait-Until -TimeoutSec 45 -What "sender readiness" -Condition {
  $h = Get-Health
  return ($null -ne $h -and $h.ready -eq $true)
}
if (-not $ready) {
  & docker logs $senderName 2>&1 | Select-Object -Last 30
  throw "sender did not become ready"
}
$health = Get-Health
Write-Host ("sender ready: xid={0} uptime={1}s" -f $health.xid, $health.uptimeSec)

# ---------------------------------------------------------------------------
# 3. Capture isolation proof.
# ---------------------------------------------------------------------------
Write-Host "== Capture isolation test (Chrome window XID vs X root) ==" -ForegroundColor Cyan
& docker exec $senderName /opt/webrtc-poc/scripts/capture-isolation.sh
if ($LASTEXITCODE -ne 0) { throw "capture isolation script failed" }
foreach ($required in @("capture-window.png", "capture-root.png", "window-tree.txt", "chrome-window-candidates.json")) {
  if (-not (Test-Path (Join-Path $resultsDir $required))) { throw "missing capture artifact $required" }
}

# ---------------------------------------------------------------------------
# 4. Baseline (no viewer).
# ---------------------------------------------------------------------------
if (-not $SkipBaseline) {
  Write-Host "== Baseline: Chrome test page animating, no WebRTC viewer ==" -ForegroundColor Cyan
  & docker update --cpus $senderCpus $senderName | Out-Null
  $baselineSeconds = 12
  Remove-Item (Join-Path $resultsDir "metrics-baseline.json") -Force -ErrorAction SilentlyContinue
  & docker exec -d $senderName python3 $pocDir/scripts/sample.py `
    --seconds $baselineSeconds --interval 1 --label baseline `
    --out "/results/metrics-baseline.json" --cpus $senderCpus
  $ok = Wait-Until -TimeoutSec ($baselineSeconds + 15) -What "baseline metrics" -Condition {
    Test-Path (Join-Path $resultsDir "metrics-baseline.json")
  }
  if (-not $ok) { throw "baseline metrics were not written" }
  Start-Sleep -Seconds 1
}

# ---------------------------------------------------------------------------
# 5. End-to-end WebRTC tests.
# ---------------------------------------------------------------------------
$tests = @(
  [pscustomobject]@{ Label = "h264-15fps-1280x800"; Codec = "h264"; Encoder = ""; Fps = 15; Bitrate = 1500; Width = 1280; Height = 800; Duration = 12; Cpus = 2.0 },
  [pscustomobject]@{ Label = "vp8-15fps-1280x800"; Codec = "vp8"; Encoder = ""; Fps = 15; Bitrate = 1500; Width = 1280; Height = 800; Duration = 12; Cpus = 2.0 },
  [pscustomobject]@{ Label = "h264-30fps-1280x800"; Codec = "h264"; Encoder = ""; Fps = 30; Bitrate = 2500; Width = 1280; Height = 800; Duration = 12; Cpus = 2.0 },
  [pscustomobject]@{ Label = "vp8-30fps-1280x800"; Codec = "vp8"; Encoder = ""; Fps = 30; Bitrate = 2500; Width = 1280; Height = 800; Duration = 12; Cpus = 2.0 },
  [pscustomobject]@{ Label = "h264-15fps-cap075"; Codec = "h264"; Encoder = ""; Fps = 15; Bitrate = 1500; Width = 1280; Height = 800; Duration = 12; Cpus = 0.75 },
  [pscustomobject]@{ Label = "vp8-15fps-cap075"; Codec = "vp8"; Encoder = ""; Fps = 15; Bitrate = 1500; Width = 1280; Height = 800; Duration = 12; Cpus = 0.75 }
)
if (-not $Quick) {
  $tests += [pscustomobject]@{ Label = "h264-openh264-15fps"; Codec = "h264"; Encoder = "openh264"; Fps = 15; Bitrate = 1500; Width = 1280; Height = 800; Duration = 12; Cpus = 2.0 }
}

$failed = @()
foreach ($test in $tests) {
  $label = $test.Label
  Write-Host "== E2E test $label ==" -ForegroundColor Cyan
  & docker update --cpus $test.Cpus $senderName | Out-Null
  Start-Sleep -Milliseconds 500

  # Wait for the previous session to release the single-viewer slot.
  $idle = Wait-Until -TimeoutSec 10 -What "previous session to stop" -Condition {
    $h = Get-Health
    return ($null -ne $h -and $null -eq $h.activeSession)
  }
  if (-not $idle) { Write-Host "warning: previous session still active" -ForegroundColor Yellow }

  $reportPath = Join-Path $resultsDir "report-$label.json"
  $metricsPath = Join-Path $resultsDir "metrics-$label.json"
  Remove-Item $reportPath, $metricsPath -Force -ErrorAction SilentlyContinue

  $sampleSeconds = $test.Duration + 8
  & docker exec -d $senderName python3 $pocDir/scripts/sample.py `
    --seconds $sampleSeconds --interval 1 --label $label `
    --out "/results/metrics-$label.json" --cpus $test.Cpus

  $query = "label=$label&codec=$($test.Codec)&width=$($test.Width)&height=$($test.Height)&fps=$($test.Fps)&bitrate=$($test.Bitrate)&duration=$($test.Duration)"
  if ($test.Encoder) { $query += "&encoder=$($test.Encoder)" }
  $url = "http://${senderName}:8080/receiver.html?$query#token=$Token"
  $receiverName = "rb-webrtc-poc-receiver-$label"
  & docker rm -f $receiverName *> $null
  $receiverArgs = @(
    "run", "-d", "--name", $receiverName, "--network", $network, "--init",
    "--cpus", "1", "--memory", "1g", "--shm-size", "256m",
    "-e", "POC_ROLE=receiver", "-e", "POC_LABEL=$label", "-e", "POC_RECEIVER_URL=$url",
    $image
  )
  & docker @receiverArgs | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "failed to start receiver for $label" }

  $reportOk = Wait-Until -TimeoutSec 45 -What "report-$label.json" -Condition { Test-Path $reportPath }
  $metricsOk = Wait-Until -TimeoutSec 20 -What "metrics-$label.json" -Condition { Test-Path $metricsPath }
  if (-not $reportOk) {
    Write-Host "receiver logs for ${label}:" -ForegroundColor Yellow
    & docker logs $receiverName 2>&1 | Select-Object -Last 20
    Write-Host "sender signal log tail:" -ForegroundColor Yellow
    Get-SignalLogTail -Lines 30
    $failed += $label
  }
  if (-not $metricsOk) { Write-Host "warning: metrics missing for $label" -ForegroundColor Yellow }
  & docker rm -f $receiverName *> $null
  Start-Sleep -Milliseconds 700
}

# Restore the profiler CPU limit.
& docker update --cpus 2.0 $senderName | Out-Null

# ---------------------------------------------------------------------------
# 6. Analyse.
# ---------------------------------------------------------------------------
Write-Host "== Analysing results ==" -ForegroundColor Cyan
& docker exec $senderName python3 $pocDir/scripts/analyze.py /results
if ($LASTEXITCODE -ne 0) { throw "analysis failed" }

Write-Host "== Done ==" -ForegroundColor Green
Write-Host "Results: $resultsDir"
Write-Host "Summary: $(Join-Path $resultsDir 'summary.md')"
if ($failed.Count -gt 0) {
  Write-Host ("Failed/missing reports: {0}" -f ($failed -join ", ")) -ForegroundColor Red
}

if (-not $KeepRunning) {
  Stop-PocContainers
  Write-Host "PoC containers removed. Re-run with -KeepRunning to inspect the sender."
} else {
  Write-Host "Sender left running as $senderName (http://127.0.0.1:18080/healthz)."
}
