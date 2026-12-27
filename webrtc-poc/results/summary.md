# WebRTC PoC measured results

Results directory: `webrtc-poc\results`  
Generated: 2026-12-27T11:18:04+0300

> **Follow-up (27.12.2026):** these are the original direct host→host runs
> (no TURN, full-window capture). The page-aligned crop and relay-only TURN
> runs — with H.264/VP8 on shared and separate sender/viewer networks — are
> summarised in [`turn-followup-summary.md`](turn-followup-summary.md)
> (`turn-followup-summary.json`). Use that for TURN-mode planning.

## Stream tests

| Test | Codec | Target | Decoded | Avg fps | Avg Mbps | First frame ms | Latency p50/p95 ms | Container CPU avg/max (cores) | GStreamer CPU avg/max | Chrome CPU avg | GStreamer RSS MiB | Container mem max MiB | Errors |
|---|---|---|---|---|---:|---:|---|---|---|---:|---:|---:|---:|
| h264-15fps-1280x800 | h264/x264 | 15 fps @ 1500 kbps | 1280x800 | 14.98 | 1.47 | 1006 | 133.5/302.5 | 0.7515/1.134 | 0.1921/0.2892 | 0.4647 | 96.3 | 425.0 | 0 |
| h264-30fps-1280x800 | h264/x264 | 30 fps @ 2500 kbps | 1280x800 | 29.77 | 2.5 | 1140 | 150/226 | None/None | None/None | None | None | None | 0 |
| vp8-15fps-1280x800 | vp8/vp8 | 15 fps @ 1500 kbps | 1280x800 | 15.01 | 1.4 | 1065 | 150/784 | 0.7168/0.9852 | 0.261/0.3587 | 0.3516 | 115.8 | 444.5 | 0 |

## Baseline (no WebRTC viewer, Chrome test page animating)

| Baseline | Container CPU avg (cores) | Chrome CPU avg | Container mem max MiB | Limit |
|---|---:|---:|---:|---:|
| baseline | 0.4835 | 0.3999 | 315.6 | 2.0 |

## Notes

- All numbers are from local Docker Desktop (WSL2) on the host CPU shown in `summary.json`; they are **not** production VPS measurements.
- `containerCores*` is the sender container's cgroup CPU usage (1.0 = one full core). `gst` is the Python/GStreamer sidecar process tree; `chrome` aggregates all Chrome processes; Xvfb is separate (`xvfbCoresAvg`).
- `chromeRssMB` sums per-process RSS, which double-counts shared pages and is not a memory budget; use `containerMemMaxMB` (cgroup memory.current) for memory planning.
- `average fps`/`Mbps` are computed from WebRTC inbound-rtp counters over the report window; the test page is a continuously animating synthetic canvas.
- Latency p50/p95 comes from a two-state marker panel toggled every 700 ms: receiver-clock detection of the decoded video pixel minus sender-clock marker timestamp, with measured clock offset applied. It includes capture/encode/network/decode/jitter-buffer but not client compositing/display scan-out.
- Receiver CPU/RAM is the local headless Chrome client, not a phone or the VPS; it is reported separately in the notes.
- Rows with `None` mean the report or metrics file was not produced. This suite was paused mid-way for an unrelated production latency baseline; after resume, baseline + H.264@15fps + VP8@15fps completed, and H.264@30fps produced a report/snapshot without a CPU sampler. VP8@30fps, 0.75-CPU and OpenH264 tests did not run. See `run-poc-interrupted.log`.
