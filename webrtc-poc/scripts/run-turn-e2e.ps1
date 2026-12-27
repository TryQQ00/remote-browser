<#
.SYNOPSIS
Runs one relay-only WebRTC end-to-end session through the local coturn PoC.

.DESCRIPTION
Follow-up harness for the TURN / viewport-crop validation:

  * starts (or reuses) coturn from turn/turnserver.local-hmac.conf on the
    isolated Docker bridge;
  * generates short-lived HMAC credentials with scripts/turn_creds.py and
    passes them to the sender (GStreamer) and, via the signalling harness, to
    the browser viewer;
  * starts the sender with CDP Emulation 1280x800, a 1600x1000 window and the
    page-only crop (4,87,316,113);
  * starts the headless Chrome receiver, samples sender/TURN/receiver
    resources, clicks at known page coordinates through CDP, and waits for the
    report + snapshot;
  * leaves coturn running for the next run and removes sender/receiver unless
    -KeepRunning is set.

The script only touches local Docker resources named rb-webrtc-poc-*; it does
not modify production files, compose, profiles, secrets or VPS resources.

.EXAMPLE
pwsh -NoProfile -File .\webrtc-poc\scripts\run-turn-e2e.ps1 -Codec h264
pwsh -NoProfile -File .\webrtc-poc\scripts\run-turn-e2e.ps1 -Codec vp8
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('h264', 'vp8')]
  [string]$Codec,

  [string]$Label = '',
  [int]$Duration = 12,
  [string]$Clicks = '320,240;640,400;960,400;1200,700',
  [string]$Crop = '4,87,316,113',
  [string]$WindowSize = '1600,1000',
  [string]$EmulateViewport = '1280x800',
  [string]$Network = 'rb-webrtc-poc-turn',
  [string]$TurnHost = 'rb-webrtc-poc-turn',
  [int]$TurnPort = 3478,
  # Optional explicit browser-style TURN URL list (comma-separated), e.g. one
  # per network when running a separate viewer network with IP addresses.
  [string]$TurnUrls = '',
  # Optional TURN URL list for the GStreamer sidecar only (default: viewer list).
  [string]$SidecarTurnUrls = '',
  # Separate viewer network (production-like): sender stays on $Network, the
  # receiver joins a different bridge that only coturn also belongs to. The
  # receiver then reaches the signalling server via a host-published port.
  [string]$ViewerNetwork = '',
  [string]$SignalHost = 'rb-webrtc-poc-sender:8080',
  [string]$SenderPublish = '127.0.0.1:18080:8080',
  [string]$TurnSecret = 'rb-webrtc-poc-local-hmac-secret-20261227',
  [int]$TurnTtlSeconds = 1200,
  [switch]$KeepRunning,
  [string]$Python = ''
)

$ErrorActionPreference = 'Continue'
$scriptDir = $PSScriptRoot
$repoRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
$pocDir = Join-Path $repoRoot 'webrtc-poc'
$results = Join-Path $pocDir 'results'
$senderName = 'rb-webrtc-poc-sender'
$receiverName = 'rb-webrtc-poc-receiver'
$turnName = 'rb-webrtc-poc-turn'
$image = 'remote-browser-webrtc-poc:local'
$token = 'poc-token-local'

if (-not $Label) { $Label = "$Codec-15fps-1280x800-turn" }
if (-not $Python) {
  $bundled = 'C:\Users\11111\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe'
  if (Test-Path $bundled) { $Python = $bundled } else { $Python = 'python' }
}
New-Item -ItemType Directory -Force -Path $results | Out-Null

function Invoke-Docker {
  & docker @args
  if ($LASTEXITCODE -ne 0) { throw "docker $($args -join ' ') failed (exit $LASTEXITCODE)" }
}

function Get-Health {
  try {
    return Invoke-RestMethod -Uri 'http://127.0.0.1:18080/healthz' -TimeoutSec 2
  } catch {
    return $null
  }
}

# 1. Isolated bridge + coturn (HMAC / short-lived credentials).
$null = docker network inspect $Network 2>$null
if ($LASTEXITCODE -ne 0) {
  Write-Host "[harness] creating network $Network"
  Invoke-Docker network create $Network | Out-Null
}
if ($ViewerNetwork) {
  $null = docker network inspect $ViewerNetwork 2>$null
  if ($LASTEXITCODE -ne 0) {
    Write-Host "[harness] creating viewer network $ViewerNetwork"
    Invoke-Docker network create $ViewerNetwork | Out-Null
  }
}
$turnRunning = (& docker ps --filter "name=^/${turnName}$" --format '{{.Names}}') -contains $turnName
if (-not $turnRunning) {
  Write-Host "[harness] starting coturn ($turnName)"
  $turnConf = Join-Path $pocDir 'turn\turnserver.local-hmac.conf'
  $null = docker rm -f $turnName 2>$null
  if ($ViewerNetwork) {
    # coturn enumerates the local interfaces at startup; a network attached
    # after start is not listened on. Create the container, attach all
    # networks, then start it (docker compose does the same).
    Invoke-Docker create --name $turnName --network $Network --init `
      -v "${turnConf}:/etc/coturn/turnserver.conf:ro" `
      coturn/coturn:4.7.0 -c /etc/coturn/turnserver.conf | Out-Null
    Invoke-Docker network connect $ViewerNetwork $turnName | Out-Null
    Invoke-Docker start $turnName | Out-Null
  } else {
    Invoke-Docker run -d --name $turnName --network $Network --init `
      -v "${turnConf}:/etc/coturn/turnserver.conf:ro" `
      coturn/coturn:4.7.0 -c /etc/coturn/turnserver.conf | Out-Null
  }
  Start-Sleep -Seconds 2
} else {
  Write-Host "[harness] reusing running $turnName"
}

if ($ViewerNetwork) {
  $turnNetworks = ((& docker inspect --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' $turnName) -split '\s+') | Where-Object { $_ }
  if ($turnNetworks -notcontains $ViewerNetwork) {
    Write-Host "[harness] attaching coturn to $ViewerNetwork and restarting it (interface must exist at coturn startup)"
    Invoke-Docker network connect $ViewerNetwork $turnName | Out-Null
    Invoke-Docker restart $turnName | Out-Null
    Start-Sleep -Seconds 2
  }
}

# 2. Fresh state for this label.
$oldFiles = @(
  "report-$Label.json", "session-$Label.json", "sdp-$Label.txt", "metrics-$Label.json",
  "snapshot-$Label.png", "sidecar-$Label.log", "clicks-$Label.json",
  "turn-metrics-$Label.json", "receiver-metrics-$Label.json", "coturn-$Label.log",
  "alignment-analysis-$Label.json", "topology-$Label.txt"
)
foreach ($name in $oldFiles) {
  $path = Join-Path $results $name
  if (Test-Path $path) { Remove-Item -Force $path }
}

# 3. Short-lived credentials (same formula app must use in production; never
#    written to results).
$credsJson = & $Python (Join-Path $scriptDir 'turn_creds.py') `
  --secret $TurnSecret --user poc --ttl $TurnTtlSeconds
if ($LASTEXITCODE -ne 0) { throw 'turn_creds.py failed' }
$creds = $credsJson | ConvertFrom-Json
Write-Host "[harness] TURN creds generated: username=$($creds.username) ttl=$($creds.ttlSeconds)s"
$turnUrlList = if ($TurnUrls) { $TurnUrls } else { "turn:${TurnHost}:${TurnPort}?transport=udp" }

# 4. Sender: production-like 1600x1000 window, CDP 1280x800 emulation held open
#    by a persistent helper session, page-only crop, TURN relay-only.
$null = docker rm -f $senderName 2>$null
Invoke-Docker run -d --name $senderName --network $Network --init `
  --cpus 2 --memory 2g --shm-size 256m -p $SenderPublish `
  -v "${results}:/results" `
  -e "POC_TOKEN=$token" -e POC_ROLE=sender `
  -e "POC_WINDOW_SIZE=$WindowSize" -e "POC_EMULATE_VIEWPORT=$EmulateViewport" `
  -e "POC_CROP=$Crop" `
  -e 'POC_START_PAGE=sender.html?animation=1&marker=1&markerMs=700&align=1' `
  -e "POC_TURN_URLS=$turnUrlList" `
  -e "POC_SIDECAR_TURN_URLS=$SidecarTurnUrls" `
  -e "POC_TURN_USERNAME=$($creds.username)" -e "POC_TURN_PASSWORD=$($creds.credential)" `
  -e POC_ICE_TRANSPORT_POLICY=relay `
  $image | Out-Null

$ready = $false
for ($i = 0; $i -lt 100 -and -not $ready; $i++) {
  Start-Sleep -Milliseconds 400
  $health = Get-Health
  if ($health -and $health.ready) { $ready = $true }
}
if (-not $ready) {
  & docker logs --tail 40 $senderName
  throw 'sender did not become ready'
}
Write-Host "[harness] sender ready: xid=$($health.xid) turnServers=$($health.turnServerCount) icePolicy=$($health.icePolicy)"

# 5. Samplers + receiver.
$runStartedAt = Get-Date
$sampleSeconds = $Duration + 4
& docker exec -d $senderName python3 /opt/webrtc-poc/scripts/sample.py `
  --seconds $sampleSeconds --interval 1 --label $Label --out "/results/metrics-$Label.json" --cpus 2

$null = docker rm -f $receiverName 2>$null
$receiverNetwork = if ($ViewerNetwork) { $ViewerNetwork } else { $Network }
$receiverUrl = "http://${SignalHost}/receiver.html?label=$Label&codec=$Codec&width=1280&height=800&fps=15&bitrate=1500&duration=$Duration&marker=1&capture=window#token=$token"
Invoke-Docker run -d --name $receiverName --network $receiverNetwork --init `
  --cpus 1 --memory 1g --shm-size 256m `
  -e POC_ROLE=receiver -e "POC_LABEL=$Label" -e "POC_RECEIVER_URL=$receiverUrl" `
  $image | Out-Null
Write-Host "[harness] receiver started: label=$Label codec=$Codec duration=${Duration}s"
if ($ViewerNetwork) {
  $topology = & docker inspect --format '{{.Name}} networks={{range $k,$v := .NetworkSettings.Networks}}{{$k}}={{$v.IPAddress}} {{end}}' $senderName $receiverName $turnName
  $topology | Set-Content -Encoding utf8 (Join-Path $results "topology-$Label.txt")
  Write-Host "[harness] separate viewer network $ViewerNetwork; topology saved to topology-$Label.txt"
}

$sampleContainer = Join-Path $scriptDir 'sample_container.py'
$turnJob = Start-Job -ScriptBlock {
  param($py, $script, $container, $label, $seconds, $out)
  & $py $script --container $container --label $label --seconds $seconds --interval 0.5 --out $out
} -ArgumentList $Python, $sampleContainer, $turnName, "$Codec-turn", ($Duration + 4), (Join-Path $results "turn-metrics-$Label.json")
$receiverJob = Start-Job -ScriptBlock {
  param($py, $script, $container, $label, $seconds, $out)
  & $py $script --container $container --label $label --seconds $seconds --interval 0.5 --out $out
} -ArgumentList $Python, $sampleContainer, $receiverName, "$Codec-receiver", ($Duration + 4), (Join-Path $results "receiver-metrics-$Label.json")

# 6. Wait for the signalling session, then click at known page coordinates.
$session = $null
for ($i = 0; $i -lt 80 -and -not $session; $i++) {
  Start-Sleep -Milliseconds 300
  $health = Get-Health
  if ($health -and $health.activeSession -eq $Label) { $session = $health }
}
if (-not $session) {
  & docker logs --tail 20 $receiverName
  throw 'receiver session did not become active'
}
Start-Sleep -Seconds 2

$clickArgs = @()
foreach ($pair in $Clicks.Split(';')) {
  if ($pair.Trim()) { $clickArgs += '--click'; $clickArgs += $pair.Trim() }
}
$clickArgs += @('--metrics', '--json-out', "/results/clicks-$Label.json")
$clickOutput = & docker exec $senderName python3 /opt/webrtc-poc/scripts/cdp_control.py @clickArgs 2>&1
if ($LASTEXITCODE -ne 0) {
  Write-Host ($clickOutput -join "`n")
  throw 'CDP click dispatch failed'
}
Write-Host "[harness] CDP clicks dispatched: $Clicks"

# 7. Wait for the report/snapshot, collect the samplers.
$reportPath = Join-Path $results "report-$Label.json"
$report = $null
for ($i = 0; $i -lt 80 -and -not $report; $i++) {
  Start-Sleep -Milliseconds 500
  if ((Test-Path $reportPath) -and ((Get-Item $reportPath).LastWriteTime -ge $runStartedAt)) {
    try { $report = Get-Content $reportPath -Raw | ConvertFrom-Json } catch { $report = $null }
  }
}
if (-not $report) {
  & docker logs --tail 30 $receiverName
  & docker logs --tail 30 $senderName
  throw 'report was not written'
}
Write-Host '[harness] waiting for resource samplers...'
$null = Wait-Job -Job @($turnJob, $receiverJob) -Timeout 45
Receive-Job -Job @($turnJob, $receiverJob) -ErrorAction SilentlyContinue | Out-Null
Remove-Job -Job @($turnJob, $receiverJob) -Force -ErrorAction SilentlyContinue

# The in-container sender sampler writes its JSON when its interval ends; do
# not tear the container down before that happens.
$senderMetricsPath = Join-Path $results "metrics-$Label.json"
for ($i = 0; $i -lt 30 -and -not (Test-Path $senderMetricsPath); $i++) {
  Start-Sleep -Milliseconds 500
}

# 8. Coturn evidence for this run only.
$since = $runStartedAt.ToUniversalTime().AddSeconds(-5).ToString('yyyy-MM-ddTHH:mm:ssZ')
$coturnLog = & docker logs --since $since $turnName 2>&1
$coturnLog | Set-Content -Encoding utf8 (Join-Path $results "coturn-$Label.log")

# 9. Summary.
$turnMetricsPath = Join-Path $results "turn-metrics-$Label.json"
$receiverMetricsPath = Join-Path $results "receiver-metrics-$Label.json"
$turnMetrics = if (Test-Path $turnMetricsPath) { Get-Content $turnMetricsPath -Raw | ConvertFrom-Json } else { $null }
$receiverMetrics = if (Test-Path $receiverMetricsPath) { Get-Content $receiverMetricsPath -Raw | ConvertFrom-Json } else { $null }
$senderMetrics = if (Test-Path $senderMetricsPath) { Get-Content $senderMetricsPath -Raw | ConvertFrom-Json } else { $null }
$summary = [ordered]@{
  label = $Label
  codec = $Codec
  windowSize = $WindowSize
  emulateViewport = $EmulateViewport
  crop = $Crop
  viewerNetwork = if ($ViewerNetwork) { $ViewerNetwork } else { $null }
  signalHost = $SignalHost
  reason = $report.reason
  timeToFirstFrameMs = $report.timeToFirstFrameMs
  iceTransportPolicy = $report.iceTransportPolicy
  localCandidateTypes = $report.localCandidateTypes
  remoteCandidateTypes = $report.remoteCandidateTypes
  policyViolations = $report.policyViolations
  selectedCandidatePair = $report.selectedCandidatePair
  framesDecodedTotal = $report.stats.framesDecodedTotal
  framesDropped = $report.stats.framesDropped
  avgFps = $report.stats.avgFpsInWindow
  avgBitrateKbps = $report.stats.avgBitrateKbps
  markerLatencyMs = $report.markers.latencyMs
  matchedTransitions = $report.markers.matchedTransitions
  sender = if ($senderMetrics) { [ordered]@{ sampleSeconds = $senderMetrics.seconds; containerCpuAvgCores = $senderMetrics.container.avgCores; containerCpuMaxCores = $senderMetrics.container.maxCores; gstCpuAvgCores = $senderMetrics.categories.gst.avgCores; gstCpuMaxCores = $senderMetrics.categories.gst.maxCores; chromeCpuAvgCores = $senderMetrics.categories.chrome.avgCores; containerMemPeakMiB = [math]::Round($senderMetrics.maxContainerMemBytes / 1MB, 1) } } else { $null }
  turn = if ($turnMetrics) { [ordered]@{ cpuCoresAvg = $turnMetrics.cpuCoresAvg; memoryAvgMiB = $turnMetrics.memoryAvgMiB; rxMbps = $turnMetrics.rxMbps; txMbps = $turnMetrics.txMbps; totalMbps = $turnMetrics.totalMbps; durationSec = $turnMetrics.durationSec } } else { $null }
  receiver = if ($receiverMetrics) { [ordered]@{ cpuCoresAvg = $receiverMetrics.cpuCoresAvg; memoryAvgMiB = $receiverMetrics.memoryAvgMiB; memoryMaxMiB = $receiverMetrics.memoryMaxMiB; rxMbps = $receiverMetrics.rxMbps; txMbps = $receiverMetrics.txMbps } } else { $null }
  files = [ordered]@{
    report = Split-Path $reportPath -Leaf
    snapshot = "snapshot-$Label.png"
    clicks = "clicks-$Label.json"
    senderMetrics = "metrics-$Label.json"
    turnMetrics = "turn-metrics-$Label.json"
    receiverMetrics = "receiver-metrics-$Label.json"
    coturnLog = "coturn-$Label.log"
    topology = if ($ViewerNetwork) { "topology-$Label.txt" } else { $null }
  }
}
$summary | ConvertTo-Json -Depth 8

if (-not $KeepRunning) {
  $null = docker rm -f $receiverName $senderName 2>$null
  Write-Host "[harness] removed $receiverName and $senderName (coturn left running; run scripts/cleanup-followup.ps1 to remove it)"
}
