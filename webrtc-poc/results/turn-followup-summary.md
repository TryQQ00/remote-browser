# TURN / viewport-alignment follow-up — measured results

All numbers are local (Windows 11, Docker Desktop 29.10.1/WSL2, i5-12400F, 12 threads),
**not** the production VPS. Sources: `report-*.json`, `metrics-*.json`,
`turn-metrics-*.json`, `receiver-metrics-*.json`, `snapshot-alignment-*.json`,
`coturn-*.log`, `topology-*.txt`; machine-readable aggregate is `turn-followup-summary.json`.

Two topologies were tested for each codec:

- **shared** (`*-turn`): sender and receiver share the `rb-webrtc-poc-turn` bridge with
  coturn; ICE is relay-only, so host candidates must not be used even though they exist.
- **isolated** (`*-turn-isolated`): sender is on `rb-webrtc-poc-turn` (with coturn), receiver
  is on `rb-webrtc-poc-viewer` (with coturn only); signalling goes through the host-published
  port, media goes only through coturn. See `topology-*.txt`.

| Metric | shared H.264 | shared VP8 | isolated H.264 | isolated VP8 |
|---|---:|---:|---:|---:|
| Codec / format | H.264 | VP8 | H.264 | VP8 |
| Topology | shared media bridge | shared media bridge | isolated networks | isolated networks |
| Window / emulated viewport | 1600,1000 / 1280x800 | 1600,1000 / 1280x800 | 1600,1000 / 1280x800 | 1600,1000 / 1280x800 |
| Crop (l,t,r,b) | (4, 87, 316, 113) | (4, 87, 316, 113) | (4, 87, 316, 113) | (4, 87, 316, 113) |
| ICE selected pair | relay→relay (udp/udp) | relay→relay (udp/udp) | relay→relay (udp/udp) | relay→relay (udp/udp) |
| Receiver candidates (local/remote) | {'relay': 1} / {'relay': 1} | {'relay': 1} / {'relay': 1} | {'relay': 1} / {'relay': 1} | {'relay': 1} / {'relay': 1} |
| Policy violations | 0 | 0 | 0 | 0 |
| Frames decoded / dropped | 175 / 0 | 176 / 0 | 176 / 0 | 172 / 0 |
| Average fps | 14.98 | 14.95 | 14.98 | 14.91 |
| Average bitrate (kbps) | 1494.8 | 1368.1 | 1490.3 | 1300.1 |
| First decoded frame (ms) | 1207 | 1256 | 1221 | 1428 |
| Marker latency p50 / p95 (ms) | 165.5 / 1032.5 | 149 / 836 | 117 / 253 | 132.5 / 685.5 |
| Marker latency min / max (ms) | 115.5 / 1032.5 | 100 / 836 | 82 / 253 | 100.5 / 685.5 |
| Matched / detected transitions | 18 / 18 | 17 / 17 | 17 / 17 | 17 / 17 |
| Jitter buffer avg (ms) | 1.2 | 7.7 | 2.6 | 5.5 |
| Chrome decode avg (ms/frame) | 1.06 | 2.58 | 1.00 | 2.53 |
| Sender container CPU avg / max (cores) | 0.662 / 0.893 | 0.859 / 1.613 | 0.656 / 0.968 | 0.849 / 1.391 |
| GStreamer sidecar CPU avg / max (cores) | 0.111 / 0.209 | 0.196 / 0.409 | 0.127 / 0.239 | 0.210 / 0.509 |
| Chrome CPU avg (cores) | 0.430 | 0.492 | 0.428 | 0.489 |
| Sender container memory peak (MiB) | 411.2 | 442.0 | 401.5 | 446.6 |
| TURN CPU avg (cores) | 0.0676 | 0.0697 | 0.0760 | 0.0751 |
| TURN memory avg / max (MiB) | 17.6 / 18.7 | 17.8 / 19.0 | 13.6 / 15.4 | 17.6 / 18.7 |
| TURN interface RX / TX (Mbit/s) | 1.176 / 1.175 | 1.036 / 1.035 | 1.176 / 1.176 | 0.997 / 0.996 |
| TURN total (RX+TX, Mbit/s) | 2.351 | 2.070 | 2.352 | 1.993 |
| TURN container window (s) | 16.12 | 16.42 | 16.11 | 15.83 |
| Receiver CPU avg (cores) | 0.318 | 0.351 | 0.371 | 0.373 |
| Receiver memory avg / max (MiB) | 545.8 / 765.5 | 555.3 / 757.0 | 560.5 / 777.5 | 550.5 / 770.0 |
| Snapshot page-only / clicks aligned | True / True | True / True | True / True | True / True |
| Click alignment max error (px) | 0.53 | 0.52 | 0.51 | 0.56 |
| coturn ALLOCATE success / 401 challenges | 2 / 2 | 2 / 2 | 2 / 2 | 2 / 2 |
| coturn CREATE_PERMISSION / CHANNEL_BIND success | 2 / 2 | 2 / 2 | 2 / 2 | 2 / 2 |

## Notes

- `localCandidateTypes` / `remoteCandidateTypes` are counted by the receiver from the
  trickled ICE candidates; `selectedCandidatePair` comes from `getStats()`
  (`transport.selectedCandidatePairId`). Both sides were configured with
  `iceTransportPolicy=relay` (`webrtcbin ice-transport-policy=relay` + GStreamer
  `turn-server` / browser `iceTransportPolicy: relay`). No host/srflx candidates were
  gathered or exchanged (`policyViolations` is empty).
- `coturn` sees the GStreamer allocation(s) and the browser allocation(s); the two
  `error 401` challenges per run are coturn's normal long-term-credential nonce challenge
  (the clients retry with the HMAC credential and succeed).
- The first decoded frame is measured from receiver page start; marker latency is
  sender page paint → decoded pixel (capture, encode, TURN relay, RTP/jitter buffer, decode).
  Marker p95 is sensitive to the first transition (startup/keyframe) and to local Docker
  Desktop scheduling; p50 and min/max are shown separately. At 15 fps a frame interval is
  ~67 ms, so the observed latencies include roughly 1–2 frame intervals of sampling.
- Sender CPU is the in-container `sample.py` window (`Duration+4` s, includes startup/idle);
  the TURN sampler window includes ~2–3 s of startup before media flows, so the per-direction
  TURN average is slightly below the media bitrate (e.g. 1.49 Mbit/s media → 1.17–1.18 Mbit/s
  averaged over 16 s).
- TURN container RX/TX are `eth0` counters (loopback excluded). In these relay-to-relay
  tests coturn relays between its own allocations, so part of the traffic also crosses its
  loopback interface; `eth0` RX/TX still shows one media stream in each direction (~2.1–2.4
  Mbit/s combined at a 1.5 Mbit/s target).
- The receiver container's RX counter is dominated by headless Chrome's own background
  fetches to Google endpoints (≈20–25 Mbit/s for ~16 s; verified with `ss`), not by media;
  use the report bitrate and TURN counters for media bandwidth. Receiver CPU/memory are the
  headless test client's cost, not a phone's.
- Isolated topology used per-network TURN URLs (`POC_TURN_URLS` for the viewer,
  `POC_SIDECAR_TURN_URLS` for GStreamer) and a host-published signalling port
  (`host.docker.internal:18080`). Production uses one public TURN hostname for both sides.
- Snapshot alignment: snapshots are 1280x800 page-only frames (fiducial strips on all four
  edges, no Chrome UI/desktop); magenta click dots land within 0.53 px of the CDP click
  coordinates (320,240), (640,400), (960,400), (1200,700).

## Files

- `report-<label>.json`, `sdp-<label>.txt`, `session-<label>.json`, `sidecar-<label>.log`
- `snapshot-<label>.png`, `clicks-<label>.json`, `snapshot-alignment-<label>.json`
- `metrics-<label>.json` (sender), `turn-metrics-<label>.json`, `receiver-metrics-<label>.json`
- `coturn-<label>.log`, `topology-<label>.txt` (isolated only)

