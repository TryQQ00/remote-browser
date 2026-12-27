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
- Measured sender cost at 1280x800@15fps H.264 (local i5-12400F, Docker
  Desktop, **not** the production Xeon): GStreamer sidecar 0.19 cores avg /
  0.29 max; sender container 0.48 cores baseline (no WebRTC) vs 0.54-0.59 cores
  steady with WebRTC (0.75 avg over the whole active window including startup);
  container memory ~316 MiB baseline peak vs ~415 MiB avg / ~425 MiB max with
  H.264 (sidecar RSS ~96 MiB). VP8@15fps: sidecar 0.26 cores avg / 0.36 max;
  container 0.63-0.73 cores steady (0.72 avg incl. startup); memory ~441 MiB
  avg / ~445 MiB max (sidecar RSS ~116 MiB).
- **Primary blockers:** TURN is mandatory for the internal-only browser
  network (UFW opens only 22/80/443 today); window capture includes Chrome's
  tabs/address bar and does not line up with the 1280x800 page viewport used by
  the current input mapping; and the 4 vCPU host already runs at load ~12.6
  with 5 Chrome/JPEG sessions, so 5 concurrent WebRTC encoders are unlikely to
  fit without more vCPU or reduced fps/resolution.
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

Not completed / not tested (do not assume):

- **VP8@30fps, 1920x1080, 0.75-CPU cap runs, OpenH264**: the suite was
  interrupted when the containers were paused for an unrelated
  production-latency baseline; after unpausing, baseline + H.264@15fps +
  VP8@15fps + H.264@30fps completed. The 30 fps CPU sampler was not
  collected; VP8@30fps, 0.75-CPU and OpenH264 did not run.
- **TURN / relay-only, both sides relayed**: not tested. Direct host candidates
  were used on the Docker bridge. Files and a checklist live in `turn/`.
- **Pion build/run**: a Pion comparison sidecar and custom X11-XID capture
  driver are included under `pion/` but were **not compiled or benchmarked**;
  treat them as an experimental reference, not a validated result.
- **Production VPS, 5 concurrent viewers, real Claude.ai/Cloudflare pages,
  mobile/iOS clients, long-running stability, read-only rootfs/cap_drop/seccomp
  with GStreamer, audio, CDP-JPEG comparison**: not tested here.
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
  receiver.html              WebRTC receiver: auth, offer/answer/ICE, getStats, marker latency, PNG snapshot, report POST
  webrtc_sender.py           GStreamer sidecar: ximagesrc XID -> encoder -> RTP -> webrtcbin; JSON lines on stdin/stdout
  signal_server.py           Local signalling/test harness: WS auth + SDP/ICE relay, pages, markers, reports, sidecar spawn
  scripts/
    entrypoint.sh            Dispatches sender/receiver/shell role
    sender-entrypoint.sh     Xvfb :99, fluxbox, xlogo desktop window, Chrome 1600x1000, XID discovery, readiness
    receiver-entrypoint.sh   Headless Chrome loading receiver.html
    find_chrome_window.py    Visible Chrome top-level window discovery by _NET_WM_PID/size (+JSON evidence)
    capture-isolation.sh     gst-launch PNG captures of root vs Chrome XID
    sample.py                cgroup + per-process Chrome/GStreamer/Xvfb CPU/RSS sampler
    analyze.py               Combines report-*.json + metrics-*.json -> summary.{json,md}
    run-poc.ps1              Host harness (build, capture, baseline, E2E, metrics, analysis, cleanup)
    inspect-env.sh           Versions and GStreamer element/property probe
    probe-gst.sh             Element signal/property details
    smoke-sidecar.sh         Start/stop the GStreamer sidecar without a viewer
  pion/                      Experimental Pion comparison sidecar (Go 1.25, cgo X11 XID driver, OpenH264/VP8) - NOT built/tested
  turn/                      Local coturn config, production example config, topology/security checklist - NOT tested
  results/                   Evidence from the local run (see below)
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
