# WebRTC PoC for the headed Chrome / Xvfb session

**Status: isolated feasibility PoC, not integrated, not deployed, not pushed.**
Nothing here is referenced by `docker-compose.yml`, `apps/server`, the
browser-agent or the production browser image. It only creates resources named
`rb-webrtc-poc-*` on the local Docker host.

The analysis, architecture, signaling sketch, resource estimates, security and
rollout blockers are in [../docs/webrtc-poc-notes.md](../docs/webrtc-poc-notes.md).

## TL;DR

- A viewer Chrome rendered video from the headed Google Chrome session over
  real WebRTC at **1280x800, 15 fps**, for both **H.264 (x264 baseline,
  `42e01f`)** and **VP8 (libvpx realtime/CBR)**. Each 12 s run decoded 179
  frames with 0 dropped; ~1.4-1.5 Mbit/s; first frame ~1.0 s. A 30 fps H.264
  run also decoded 349 frames at 29.77 fps / 2.5 Mbit/s with 1 dropped frame
  (its CPU sampler was not collected).
- Capture was **Chrome window only** via `ximagesrc xid=...`: the X root window
  (1920x1080, magenta desktop + green `xlogo` + fluxbox toolbar) is visibly
  excluded from the WebRTC video (see `results/capture-root.png` vs
  `results/capture-window.png` and `results/snapshot-*.png`).
- **Follow-up (27.12.2026):**
  - **Page-aligned capture:** with CDP `Emulation.setDeviceMetricsOverride(1280x800)`
    the page occupies `(4,87)–(1283,886)` inside the 1600x1000 window; a
    `videocrop 4,87,316,113` yields a page-only 1280x800 frame. CDP clicks at
    known page coordinates land within **0.5 px** in the decoded video; the
    cropped window matches `Page.captureScreenshot` (only ticking text differs).
    A 1288x891 window (natural 1280x800 viewport) needs only `4,87,4,4`.
    Details: `results/alignment-analysis-*.json`, `snapshot-alignment-*.json`.
  - **TURN relay-only:** coturn 4.7.0 with short-lived HMAC credentials
    (`use-auth-secret`) and ICE `relay` on both sides relayed H.264 and VP8 in
    two topologies: shared bridge and **separate sender/viewer networks joined
    only by coturn**. Selected ICE pair was **relay→relay (udp)** in all runs;
    no non-relay candidates; expired/wrong credentials are rejected.
    Aggregated results: `results/turn-followup-summary.md`.
  - Plan and remaining blockers: `../docs/webrtc-integration-plan.md`.
- Measured sender cost at 1280x800@15fps H.264 (local i5-12400F, Docker
  Desktop, **not** the production Xeon): GStreamer sidecar 0.19 cores avg /
  0.29 max; sender container 0.48 cores baseline (no WebRTC) vs 0.54-0.59 cores
  steady with WebRTC (0.75 avg over the whole active window including startup);
  container memory ~316 MiB baseline peak vs ~415 MiB avg / ~425 MiB max with
  H.264 (sidecar RSS ~96 MiB). VP8@15fps: sidecar 0.26 cores avg / 0.36 max;
  container 0.63-0.73 cores steady (0.72 avg incl. startup); memory ~441 MiB
  avg / ~445 MiB max (sidecar RSS ~116 MiB).
- **Blockers after the follow-up:** TURN works locally with relay-only ICE, but
  production TURN (service, UFW/ports, `external-ip`, TLS, `denied-peer-ip`
  verification) is not deployed; page-aligned capture works for a static
  1280x800 viewport, but the UI sends dynamic `resize` messages (320–1920 ×
  240–1200) and mobile soft-keyboard changes that this PoC does not handle;
  the 4 vCPU host already runs at load ~12.6 with 5 Chrome/JPEG sessions, so 5
  concurrent WebRTC encoders are unlikely to fit without more vCPU or reduced
  fps/resolution. Real sites/Cloudflare, mobile clients, read-only
  rootfs/seccomp and popups are still unvalidated.
- Recommendation from the lead: keep WebRTC as an experimental PoC only; do
  not integrate into production. This directory is the evidence and a
  runnable reference for a future canary.

## What was tested and what was not

Tested locally (Docker Desktop 29.10.1 / WSL2, Ubuntu 24.04 containers,
Google Chrome 159.0.8154.112-1, GStreamer 1.24.2, libnice 0.1.21):

| Test | Result |
|---|---|
| Window-only capture vs X root | Pass; XID 8388610 = 1600x1000 Chrome; root = 1920x1080 with desktop/xlogo |
| H.264 WebRTC 1280x800@15fps, 1500 kbps, 12 s | Pass; 179 decoded, 0 dropped, 14.98 fps, 1.47 Mbps, ~1.0 s first frame |
| VP8 WebRTC 1280x800@15fps, 1500 kbps, 12 s | Pass; 179 decoded, 0 dropped, 15.01 fps, 1.40 Mbps, ~1.07 s first frame |
| H.264 WebRTC 1280x800@30fps, 2500 kbps, 12 s | Pass (render only); 349 decoded, 1 dropped, 29.77 fps, 2.50 Mbps, ~1.14 s first frame, p50/p95 150/226 ms; CPU sampler missing |
| Baseline CPU/RAM (Chrome animation, no viewer) | Pass; container 0.48 cores avg; 316 MiB cgroup peak |
| H.264 sender CPU/RAM | Pass; see numbers above; details in `results/metrics-h264-15fps-1280x800.json` |
| VP8 sender CPU/RAM | Pass; container 0.72 avg / 0.99 max cores, sidecar 0.26 / 0.36, memory max ~445 MiB; `results/metrics-vp8-15fps-1280x800.json` |
| Marker latency (sender→decoded pixel) | H.264 15 fps p50 133 ms / p95 302 ms; VP8 15 fps p50 150 ms / p95 784 ms; 30 fps H.264 p50 150 / p95 226 ms. First transition is an outlier at 15 fps; steady H.264 83-167 ms, VP8 99-232 ms |
| Follow-up: viewport-aligned crop (1600x1000 + CDP 1280x800) | Pass; page rect (4,87)–(1283,886), crop 4,87,316,113; click error 0.5 px; cropped window vs CDP screenshot 0.028 % pixels >30 (`results/alignment-analysis-align-1600x1000.json`) |
| Follow-up: other viewports (1000x700; narrow 1288x891) | Pass; page starts at (4,87) and matches viewport size; crops 4,87,596,213 and 4,87,4,4; click error 0.5 px |
| Follow-up: TURN relay-only E2E (H.264/VP8; shared bridge + separate sender/viewer networks) | Pass; selected pair relay→relay (udp) in all 4 runs, no non-relay candidates, 2 allocations + 2 normal 401 challenges per run, 172–176 decoded frames / 0 dropped, ~15 fps, 1.3–1.5 Mbit/s; `results/turn-followup-summary.md` |
| Follow-up: TURN HMAC auth | Pass; valid short-lived creds relay with 0 loss; expired and wrong credentials → `Cannot complete Allocation` / 401 (`results/turn-auth-negative-tests.log`) |

Not completed / not tested (do not assume):

- **VP8@30fps, 1920x1080, 0.75-CPU cap runs, OpenH264**: the suite was
  interrupted when the containers were paused for an unrelated
  production-latency baseline; after unpausing, baseline + H.264@15fps +
  VP8@15fps + H.264@30fps completed. The 30 fps CPU sampler was not
  collected; VP8@30fps, 0.75-CPU and OpenH264 did not run.
- **Production TURN / relay-only on the VPS**: local relay-only is now tested
  (see above), but production deployment, UFW/ports, `external-ip`, TURN/TLS
  (5349/443), `denied-peer-ip` on the real relay path, CGNAT/mobile networks
  and 5 concurrent streams are still untested. Direct host candidates from the
  first PoC runs remain in `results/*` and are now superseded by the TURN runs.
- **Pion build/run**: a Pion comparison sidecar and custom X11-XID capture
  driver are included under `pion/` but were **not compiled or benchmarked**;
  treat them as an experimental reference, not a validated result.
- **Production VPS, 5 concurrent viewers, real Claude.ai/Cloudflare pages,
  mobile/iOS clients, long-running stability, read-only rootfs/cap_drop/seccomp
  with GStreamer, audio, CDP-JPEG comparison**: not tested here.
- **Dynamic viewport (`resize` 320–1920 × 240–1200, soft keyboard), viewport
  larger than the 1600x1000 window, touch input, native popups/menus, real
  pages**: not tested. The PoC only validates a static 1280x800 viewport
  (plus 1000x700 geometry) with mouse clicks; see the plan's blockers.
- **Production browser flags**: the PoC runs Chrome as root with
  `--no-sandbox --test-type` (to suppress the unsupported-flag infobar) in an
  isolated local container. Production keeps its user-namespace sandbox and
  seccomp profile; do not copy these flags.

## Quick start (Windows / Docker Desktop)

Requires Docker Desktop with Linux containers and ~3 GB free disk. The local
run used Windows PowerShell 5.1; PowerShell 7 also works.

```powershell
# Builds webrtc-poc/Dockerfile, runs capture-isolation, baseline, E2E tests,
# writes webrtc-poc/results/*.json|png|md and removes the PoC containers.
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-poc.ps1

# Faster / inspection-friendly variants:
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-poc.ps1 -SkipBuild -Quick
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-poc.ps1 -SkipBuild -KeepRunning
```

`-Quick` skips only the OpenH264 run; the 30 fps and 0.75-CPU-cap tests remain.
`-SkipBaseline` omits the no-viewer baseline. `-KeepRunning` leaves
`rb-webrtc-poc-sender` (and its pages at <http://127.0.0.1:18080/>) up.

Manual inspection of the running sender:

```powershell
docker logs -f rb-webrtc-poc-sender
curl.exe -s http://127.0.0.1:18080/healthz
docker exec rb-webrtc-poc-sender /opt/webrtc-poc/scripts/capture-isolation.sh
docker exec rb-webrtc-poc-sender /opt/webrtc-poc/scripts/smoke-sidecar.sh h264
```

### Follow-up experiments (page-aligned crop + relay-only TURN)

The follow-up harnesses are incremental and leave the original `run-poc.ps1`
unchanged:

```powershell
# H.264 / VP8 relay-only E2E using coturn + short-lived HMAC credentials.
# Starts/reuses coturn on rb-webrtc-poc-turn, samples sender/TURN/receiver,
# clicks at known page coordinates through CDP and waits for report/snapshot.
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-turn-e2e.ps1 -Codec h264
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-turn-e2e.ps1 -Codec vp8

# Production-like topology: sender and receiver on different bridges, joined
# only by coturn; signalling through the host-published port. Per-network TURN
# IPs are a local emulation of the one public TURN IP in production.
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-turn-e2e.ps1 -Codec h264 `
  -Label 'h264-15fps-1280x800-turn-isolated' `
  -ViewerNetwork 'rb-webrtc-poc-viewer' -SignalHost 'host.docker.internal:18080' `
  -SenderPublish '18080:8080' `
  -TurnUrls 'turn:172.19.0.2:3478?transport=udp' `
  -SidecarTurnUrls 'turn:172.18.0.2:3478?transport=udp'

# Snapshot-alignment check + aggregate results (Pillow + numpy; use the bundled
# DSH Python or any Python with Pillow).
& $py .\webrtc-poc\scripts\analyze_snapshot_alignment.py --label h264-15fps-1280x800-turn
& $py .\webrtc-poc\scripts\summarize_followup.py

# Remove PoC containers/networks (and with -RemoveImages the PoC/coturn images).
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\cleanup-followup.ps1 -RemoveImages
```

Alignment probes are run inside the sender container with
`POC_EMULATE_VIEWPORT=1280x800`, `POC_START_PAGE='sender.html?animation=0&marker=0&align=1'`
and `docker exec rb-webrtc-poc-sender /opt/webrtc-poc/scripts/alignment-probe.sh`;
then `scripts/analyze_alignment.py --label <label>` on the host. See
`../docs/webrtc-integration-plan.md` for the measured geometry, findings and
remaining blockers.

### Linux / manual equivalent

The PoC image and sidecar are Linux-native; the host harness is PowerShell only
because the local workstation is Windows. On Linux, run the same steps:

```bash
cd webrtc-poc
docker build -t remote-browser-webrtc-poc:local -f Dockerfile .
docker network create rb-webrtc-poc 2>/dev/null || true
docker run -d --name rb-webrtc-poc-sender --network rb-webrtc-poc --init \
  --cpus 2 --memory 2g --shm-size 256m -p 127.0.0.1:18080:8080 \
  -v "$PWD/results:/results" -e POC_TOKEN=poc-token-local -e POC_ROLE=sender \
  remote-browser-webrtc-poc:local
until curl -fsS http://127.0.0.1:18080/healthz | grep -q '"ready": true'; do sleep 0.5; done
docker exec rb-webrtc-poc-sender /opt/webrtc-poc/scripts/capture-isolation.sh

# One receiver test (token travels in the URL fragment, not the HTTP request):
LABEL=h264-15fps-1280x800
URL="http://rb-webrtc-poc-sender:8080/receiver.html?label=$LABEL&codec=h264&width=1280&height=800&fps=15&bitrate=1500&duration=12#token=poc-token-local"
docker exec -d rb-webrtc-poc-sender python3 /opt/webrtc-poc/scripts/sample.py \
  --seconds 20 --interval 1 --label "$LABEL" --out "/results/metrics-$LABEL.json" --cpus 2
docker run -d --name rb-webrtc-poc-receiver --network rb-webrtc-poc --init \
  --cpus 1 --memory 1g --shm-size 256m \
  -e POC_ROLE=receiver -e POC_LABEL="$LABEL" -e "POC_RECEIVER_URL=$URL" \
  remote-browser-webrtc-poc:local
# wait for results/report-$LABEL.json, then:
docker rm -f rb-webrtc-poc-receiver
docker exec rb-webrtc-poc-sender python3 /opt/webrtc-poc/scripts/analyze.py /results
```

## File map

```text
webrtc-poc/
  Dockerfile                 Ubuntu 24.04 + Chrome 159 + Xvfb/fluxbox + GStreamer 1.24 + Python/PyGObject + aiohttp
  sender.html                Synthetic sender page: red/blue marker panel, clock, animated canvas
  receiver.html              WebRTC receiver: auth, offer/answer/ICE, getStats, marker latency, PNG snapshot, report POST; logs redact TURN credentials; counts candidate types/policy violations
  webrtc_sender.py           GStreamer sidecar: ximagesrc XID -> encoder -> RTP -> webrtcbin; JSON lines on stdin/stdout
  signal_server.py           Local signalling/test harness: WS auth + SDP/ICE relay, pages, markers, reports, sidecar spawn
  scripts/
    entrypoint.sh            Dispatches sender/receiver/shell role
    sender-entrypoint.sh     Xvfb :99, fluxbox, xlogo desktop window, Chrome 1600x1000, XID discovery, readiness
    receiver-entrypoint.sh   Headless Chrome loading receiver.html
    find_chrome_window.py    Visible Chrome top-level window discovery by _NET_WM_PID/size (+JSON evidence)
    capture-isolation.sh     gst-launch PNG captures of root vs Chrome XID
    alignment-probe.sh       Page-alignment probe: root/window PNGs, fiducial page, CDP clicks/screenshot
    cdp_control.py           CDP helper: Emulation.setDeviceMetricsOverride (held open), clicks, screenshot, metrics
    analyze_alignment.py     Host-side: page rectangle from fiducials, click-dot errors, CDP-vs-crop diff
    analyze_snapshot_alignment.py  Host-side: decoded WebRTC frame is page-only and clicks are aligned
    sample.py                cgroup + per-process Chrome/GStreamer/Xvfb CPU/RSS sampler
    sample_container.py      Host-side cgroup/network sampler for TURN/receiver containers
    turn_creds.py            Short-lived HMAC TURN credential generator (same formula as production)
    run-turn-e2e.ps1         Relay-only TURN harness (shared or separate viewer network)
    summarize_followup.py    Aggregates reports/metrics/coturn logs into turn-followup-summary.{json,md}
    cleanup-followup.ps1     Removes rb-webrtc-poc-* containers/networks and (optionally) images
    analyze.py               Combines report-*.json + metrics-*.json -> summary.{json,md}
    run-poc.ps1              Host harness (build, capture, baseline, E2E, metrics, analysis, cleanup)
    inspect-env.sh           Versions and GStreamer element/property probe
    probe-gst.sh             Element signal/property details
    smoke-sidecar.sh         Start/stop the GStreamer sidecar without a viewer
  pion/                      Experimental Pion comparison sidecar (Go 1.25, cgo X11 XID driver, OpenH264/VP8) - NOT built/tested
  turn/                      Local coturn HMAC config (+ original static config), production example, results/checklist - tested locally
  results/                   Evidence from the local runs (see below)
```

## Evidence in `results/`

- `capture-root.png` (1920x1080) and `capture-window.png` (1600x1000): the
  isolation proof. `window-tree.txt`, `chrome-window-candidates.json`,
  `chrome-window-geometry.txt`, `captured-xid.txt` record how the XID was
  chosen (PID 34, `_NET_WM_PID`, visible, 1600x1000 at 0,0).
- `snapshot-h264-15fps-1280x800.png` and `snapshot-vp8-15fps-1280x800.png`:
  frames drawn from the received `<video>` element. They contain Chrome's
  tabs/address bar and the page, but no desktop/xlogo.
  `snapshot-h264-30fps-1280x800.png` is the corresponding 30 fps frame.
- `report-*.json`: rendered size, decoded frames, fps, bitrate, dropped
  packets, jitter, jitter-buffer delay, selected ICE candidate pair, marker
  latency, SDP, logs. `sdp-*.txt` holds the offer/answer exchange.
- `metrics-*.json`, `summary.json`, `summary.md`: CPU/RAM and the combined
  table. `environment.txt` records exact OS/Chrome/GStreamer/library versions.
- `run-poc-interrupted.log`: what the interrupted suite printed before/while it
  was paused for the unrelated baseline. Some files (VP8 metrics, H.264@30fps
  report) were completed after the pause by the already-running processes; the
  30 fps CPU sampler and later tests are absent. It is kept for transparency,
  not as a passing test log.
- **Follow-up evidence (27.12.2026):**
  - `turn-followup-summary.md` / `.json`: all four relay-only TURN runs
    (H.264/VP8 × shared/isolated topology), CPU/memory/bandwidth, coturn
    allocation counts, alignment verdicts.
  - `report-*-turn*.json`, `session-*-turn*.json`, `sdp-*-turn*.txt`,
    `sidecar-*-turn*.log`, `snapshot-*-turn*.png`, `clicks-*-turn*.json`,
    `metrics-*-turn*.json` (sender), `turn-metrics-*-turn*.json`,
    `receiver-metrics-*-turn*.json`, `coturn-*-turn*.log`,
    `topology-*-turn-isolated.txt`.
  - `snapshot-alignment-*-turn*.json`: the decoded 1280x800 frame is page-only
    (fiducial strips on all edges) and click dots match CDP coordinates within
    ~0.5 px.
  - `alignment-analysis-align-1600x1000.json`, `...-align-1288x891.json`,
    `...-align-1000x700.json` + `win-align-*.png`, `cdp-page-align-*.png`,
    `capture-root-align-*.png`: page rectangle, crop, click alignment and
    isolation evidence for three window/viewport combinations.
  - `turn-auth-negative-tests.log`: valid vs expired vs wrong TURN credentials.
  - `turn-followup-summary.md` supersedes the direct (non-TURN) numbers for
    relay-mode planning; the earlier direct runs above remain for comparison.

## Key findings / pitfalls discovered

1. **ICE candidates need the offer's `a=mid`, not `"0"`.** webrtcbin used
   `a=mid:video0`; sending `sdpMid: "0"` made Chrome reject every candidate
   ("Mid 0 specified but no media section with that mid found"). The harness
   extracts the first `a=mid` from the offer.
2. **libnice cannot resolve mDNS `.local` host candidates** from Chrome. The
   local receiver Chrome is started with
   `--disable-features=WebRtcHideLocalIpsWithMdns`; production relay-only must
   ignore non-relay candidates (production mobile browsers may still send
   mDNS host candidates).
3. **`ximagesrc xid` works for the window-only capture**, but the captured
   window includes Chrome UI and the emulated 1280x800 page viewport does not
   fill the 1600x1000 window. Input coordinate mapping and page-only capture
   are unresolved integration decisions (see the notes).
4. **`webrtcsink` is not available** in Ubuntu 24.04 packages; only
   `webrtcbin` (gst-plugins-bad) is. Building gst-plugins-rs would add Rust to
   the image/build chain and its built-in signaller does not fit the existing
   authenticated app WebSocket.
5. **Pion's bundled screen driver captures the X root only.** A real Pion
   window capture needs custom X11 XID code (included in `pion/`, unvalidated).
6. **Chrome under Docker as root prints an "unsupported flag" infobar** for
   `--no-sandbox`; `--test-type` suppresses it for the PoC. This is a local
   artifact; production does not use `--no-sandbox`.
7. **Local Docker disk**: a 3.8 GB browser image + 1.9 GB PoC image + build
   cache filled the Windows system drive during this work; `docker image rm`
   freed images but not the WSL vhdx. Keep an eye on disk before building.
8. **`Emulation.setDeviceMetricsOverride` is scoped to the CDP session.** When
   the session that set it closes, Chrome reverts to the natural 1592x909
   viewport. Production keeps a Playwright `CDPSession` per tab; the PoC holds
   a helper session open (`cdp_control.py --hold-seconds -1`). A dropped
   agent session with a stale 1280x800 crop would misalign capture and input.
9. **Dynamic `resize` exists in production.** `WorkspacePage.tsx` sends
   `{type:"resize", width, height}` from the viewport element (320–1920 ×
   240–1200); the PoC only validates a static 1280x800 page (plus geometry for
   1000x700). WebRTC must pin the viewport, renegotiate/restart on resize, or
   fall back to JPEG. Viewports larger than the natural window area (1592x909)
   are untested.
10. **GStreamer TURN URI vs browser URL.** Browsers use
    `turn:host:port?transport=udp`; `webrtcbin` needs
    `turn(s)://user:pass@host:port?transport=udp` with percent-escaped `:` in
    the time-limited username and escaped base64 credential. Passing the
    browser form caused `Turn server has no host` and no relay candidate.
11. **coturn binds interfaces at startup.** A network attached to a running
    coturn via `docker network connect` is not listened on; create the
    container with all networks first (compose `networks:`) or restart it.
12. **coturn 4.7.0 config names.** `no-loopback-peers`, `no-tlsv1`,
    `no-tlsv1_1` are not recognised (only a warning); loopback peers are denied
    by default, `no-tlsv1_2` is the only TLS-minimum switch. Local relay tests
    must allow private peers because relay candidates are Docker IPs;
    production `denied-peer-ip` on the public relay path still needs VPS
    verification.
13. **Headless receiver background traffic / logging.** Chrome fetches Google
    endpoints during a run (~20–25 Mbit/s RX), so receiver container RX is not
    media bandwidth; the original receiver also logged the local TURN
    credential in `report.logs` (now redacted).

## Safety

- Do not run these containers on the production VPS or with production
  `.env`/secrets/profiles. The PoC uses a fixed local token `poc-token-local`,
  a fixed TURN password in `turnserver.local.conf`, `--no-sandbox` Chrome, and
  test-only HTTP endpoints (`/api/report`, `/api/marker`, `/api/markers`).
- No production files, compose files, profiles, volumes or containers were
  modified. Production containers are not touched by `run-poc.ps1` (it filters
  only `rb-webrtc-poc-*` resources).
- Do not commit results that contain real session data; current results are
  synthetic test pages only.
