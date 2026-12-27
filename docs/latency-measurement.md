# Latency and FPS measurement

Baseline for Remote Browser's JPEG-over-WebSocket screen stream at commit
**`d7f2f88`** (`feat: add admin-only Telegram login link`), measured locally on
**2026-12-27** with the test-only E2E stack (`docker-compose.e2e.yml`). No
production code, compose file, or VPS was touched; everything here is new test
tooling and local Docker measurements.

> **TL;DR (clean baseline run 1 at `d7f2f88`, `balanced` preset, 1440×804 remote viewport; container averages from run 2)**
>
> - **Animated page** (continuous change, so the stream is always encoding):
>   input→display **p50 164.5 ms / p95 266.5 ms / p99 278.5 ms**;
>   **10.02 fps**, 101 frames in 10.08 s, mean **87.9 KiB** / max **90.0 KiB** per
>   frame, **7.21 Mbit/s** payload throughput. `browser-1` saturates its 0.75 CPU
>   quota (`74.7–75.0 %` average, **100 % of CPU periods throttled**; run 2).
> - **Static page** (`?anim=0`, no background animation; frames only on input):
>   input→display **p50 29.15 ms / p95 36.2 ms / p99 42.6 ms**; one frame per
>   key press.
> - Control path on localhost is small: HTTP RTT p50 **2.30 ms**, WS ping/pong
>   (app→agent→app) p50 **1.80 ms** in the clean run.
> - **Input→display is frame-quantised under animation**: 38/50 probes needed
>   2 delivered frames, 10/50 needed 3, 2/50 needed 1; 50/50 static probes
>   needed exactly 1. Most of the animated latency is waiting for the next
>   encoded frame (`send→last frame arrival` p50 159.9 ms), not decode/draw
>   (`arrival→draw` p50 4.6 ms) or the control path.

## 1. What is measured, and how

### Test page

[`scripts/testing/test-site/latency.html`](../scripts/testing/test-site/latency.html)
is served by the E2E `page` nginx container as `http://page.test/latency.html`.
It is fully self-contained (inline CSS/JS, no network requests, deterministic).

- A centred **`42vmin` solid-colour tile** (capped at 320 px; 320×320 at the
  observed 1440×804 remote viewport) is the detection target. The rest of the
  page is a content-dense, dark dashboard with cards/text, a moving scanline, a
  moving runner and a rotating ring — this makes the JPEG frame sizes realistic
  and keeps the stream busy in animated mode.
- Keys **`a`–`h`** repaint the tile **synchronously in the `keydown` handler**
  to a fixed palette (`#e6194b`, `#3cb44b`, `#ffe119`, `#4363d8`, `#f58231`,
  `#911eb4`, `#46f0f0`, `#f032e6`). The palette is kept in sync with
  [`scripts/testing/latency/constants.mjs`](../scripts/testing/latency/constants.mjs);
  a mismatch is caught by warm-up probes.
- Initial tile colour is `#1e3a8a` (`[30, 58, 138]`), distinct from the page
  background and from every palette colour.
- Key **`r`** resets the tile to `#1e3a8a` and bumps a visible reset counter
  (`reset 1`, `reset 2`, …), so every press produces fresh damage. The harness
  uses it to make the static scenario's readiness deterministic (see §4.6).
- `?anim=1` (default) runs a `requestAnimationFrame` loop moving the scanline,
  runner and ring; `?anim=0` disables it, so the page emits no frames unless
  input causes a repaint. The title is `rb-latency-anim` / `rb-latency-static`
  and is reported through the tab metadata.

### Input-to-display definition

For each deterministic key press the harness records:

1. `sendAt` — `performance.now()` inside the **local workspace page** at the
   moment the UI calls `WebSocket.send()` with the `{type:"key", action:"down"}`
   JSON message (the client send timestamp);
2. frame arrival timestamps and byte lengths in the local page's WebSocket
   `message` handler (binary messages);
3. `drawAt` — `performance.now()` immediately after the real
   `CanvasRenderingContext2D.drawImage()` call on the remote-screen canvas
   (`canvas.browser-canvas`), for the **first draw whose centre pixel matches
   the pressed key's tile colour** (Euclidean RGB ≤ 60; measured colour distance
   was ≤ 2.24 in every probe in every run);
4. the local DOM `keydown` timestamp to separate local UI handling
   (`sendAt − domKeydownAt`).

`input→display = drawAt − sendAt` (ms). It is a **canvas draw timestamp**, not
physical scan-out; see Limitations.

### Scenarios

| Scenario | URL | Purpose |
|---|---|---|
| `animated` | `/latency.html?anim=1` | Continuous visual change (moving scanline/runner/ring) keeps the CDP screencast producing frames. Measures FPS, throughput, frame sizes and input latency while the encoder is saturated. |
| `static` | `/latency.html?anim=0` | No background animation. A key press is the only damage, so the changed frame is produced immediately. Measures damage-driven input latency and container cost without continuous encoding. FPS here is input-driven, not idle stream FPS. |

Each scenario has:

- **3 warm-up probes** (`a`, `b`, `c`), discarded from latency statistics;
- a **WS ping/pong RTT block**: 16 pings, 250 ms apart, sent from the local page
  through the app relay to the browser agent and back (`pong` is handled in the
  agent's WebSocket message handler before its command queue);
- an **animation phase** (10 s, no key presses) in the `animated` scenario only,
  used for FPS/frame-size/throughput and container averages. The app-side
  frame-pump statistics are polled every 500 ms during this phase on commits
  that expose them;
- a **probes phase**: 50 measured key presses, starting at key `d` (so the
  target differs from the last warm-up key) and cycling `d,e,f,g,h,a,b,c`,
  spaced 750 ms apart (measured from arm to next arm; actual gaps are in the
  raw probe rows), with an 8 s timeout per probe. Measured keys stay on the
  same target colour until the frame is seen; in animated mode that means a
  dropped frame is eventually observed on a later frame, while static mode
  relies on >70 ms spacing and the reset-key settle to avoid the throttle (a
  probe with no matching draw within 8 s fails; the harness does not treat a
  non-matching frame as success). Warm-ups abort the run on any failure;
  measured probes abort after more than 3 failures (none occurred in run 1 or
  run 2).

The remote viewport settles at **1440×804** (local Playwright viewport
1440×900; the local workspace canvas area is resized by the UI). A transient
1440×741 layout appears for the first ~0.7 s of the local page and is outside
the animation and probes phases.

### Metrics and how they are computed

- **Delivered frames**: binary WebSocket messages received by the local page
  (1-byte frame type prefix + JPEG). **Drawn frames**: `drawImage()` calls on
  the remote-screen canvas. `deliveredFps = delivered / phaseDuration`;
  `drawnFps = drawn / phaseDuration`.
- **Frame size**: binary message length (JPEG + 1-byte prefix), mean/min/max/p50/p95.
- **Throughput**: payload bytes per second of the phase; reported as MiB/s and
  Mbit/s. It excludes WebSocket framing and TCP/TLS overhead.
- **Frame interval**: inter-arrival time between consecutive delivered frames
  in the phase.
- **Client buffered state**: `WebSocket.bufferedAmount` samples every 100 ms
  (outgoing buffer of the local UI) plus before/after each send. This is the
  only queue the local page can see; server-side frame-pump buffering is
  reported separately when the commit exposes `frameStats`.
- **Server frame-pump stats**: `/api/admin/connections` → `frameStats`
  (`received`, `sent`, `coalesced`, `dropped`, `bytesReceived`, `bytesSent`,
  `bufferedBytes`). Available on commits after `d7f2f88`; the baseline commit
  does **not** expose them (the harness records `available: false` and continues).
- **Container CPU/RAM** for `app`, `browser-1`, `egress-proxy`:
  - **CPU average**: cgroup v2 `cpu.stat` `usage_usec` delta between two
    snapshots around the phase, divided by wall time; 100 % = one full CPU core
    (so `browser-1` is capped at 75 %). `nr_periods` / `nr_throttled` deltas
    give the percentage of throttled periods; `throttled_usec` delta is included.
  - **CPU sample**: one `docker stats --no-stream` sample (~1 s) taken at the
    start of the phase (this is the same view as `docker stats`; the cgroup
    delta is the phase average and is preferred).
  - **RAM**: `docker stats` memory usage/limit (excludes inactive file cache)
    plus cgroup `memory.current` start/end and `memory.max` (includes cache).
    `memory.current` is typically 20–35 MB higher than the `docker stats` value
    for these containers.
- **Network separation**:
  - HTTP RTT: 20 `GET /healthz` requests from the local page to the app
    (3 warm-ups discarded) — local network + app HTTP stack.
  - WS ping/pong RTT: local UI → app relay → browser agent → back — the same
    relay path as key commands, but without CDP input dispatch, frame capture,
    JPEG encode or frame transport.
  - `pipelineEstimate = inputToDraw − ping/pong` (p50 and p95 differences);
    explicitly a rough split, not a strict component sum.
  - `send→last frame arrival` and `arrival→draw` are approximate: the last
    frame arrival before the matching draw is used as the changed-frame
    arrival. Under the local page's latest-frame-wins decode loop it is an
    upper bound on the changed frame's arrival and a lower bound on
    arrival→draw; in the static scenario there is exactly one arrival per
    probe, so the split is exact there.

### Phase boundaries

Timestamps `t0`/`t1` are `performance.now()` in the local page taken just
before/after the phase action. Frames/draws are filtered to `[t0, t1]`;
container snapshots are taken just outside `t0`/`t1` (the cgroup window is
~0.3–0.5 s longer than the page window; each container's own snapshot
timestamps are used for its CPU delta). The animation phase for FPS and
container averages is a quiet 10 s window (no key presses, no probe timeouts).

## 2. Harness layout and flow

New files (all within the task's write scope):

| File | Role |
|---|---|
| `scripts/testing/test-site/latency.html` | Deterministic test page served by the E2E `page` container. |
| `scripts/testing/latency/constants.mjs` | Palette, initial colour, tolerances, tabs titles, reset key, defaults. |
| `scripts/testing/latency/latency-instrumentation.js` | Injected into the local workspace page: WebSocket tracing, `drawImage` hook, centre-pixel matching, ping/pong, buffered-size sampling, `window.__rbLatency`. |
| `scripts/testing/latency/docker-tools.mjs` | Compose/docker helpers, admin creation, container resolution, cgroup/docker-stats readers, git/image metadata. |
| `scripts/testing/latency/measure-latency.mjs` | Playwright measurement: admin/employee setup, scenarios, container/frame stats, analysis, JSON report, console summary. |
| `scripts/testing/latency/run-latency.mjs` | One-command orchestrator: `docker compose up -d --build`, health, admin, measure, teardown. |
| `scripts/testing/latency/results/` | Baseline JSON artifacts and the run-3 failure screenshot. |
| `docs/latency-measurement.md` | This document. |

Flow (`run-latency.mjs` → `measure-latency.mjs`):

1. `run-latency.mjs` takes over the test-only Compose project
   `remote-browser-e2e` (`docker compose -f <repo>/docker-compose.e2e.yml down -v
   --remove-orphans`, then `up -d --build`), waits for `/healthz`, and creates
   the E2E admin if needed. It never uses `docker-compose.yml` and never talks
   to production.
2. `measure-latency.mjs` logs in as admin, creates a temporary employee
   (`latency_worker_<timestamp>_<random>`), changes the password, sets the
   employee's stream quality preference, starts workspace preparation, opens
   the preparation page as admin, navigates the remote browser to
   `http://page.test/latency.html?anim=1`, waits for the initial tile, clicks
   **«Завершить и передать»**, and closes the admin browser.
3. It logs in as the employee in a second Playwright context. The prepared
   workspace/tabs are inherited (or relaunched at `START_URL` and restored;
   the harness falls back to navigating the latency URL if needed). A single
   init script is installed on the local page: it first sets
   `window.__rbLatencyConfig`, then runs `latency-instrumentation.js`.
4. It measures HTTP RTT, then runs the animated scenario and the static
   scenario. Instrumentation data is read from the page once per scenario
   (`window.__rbLatency.getRecording()`); raw frames/draws/sends/buffered
   samples/probes are included in the report.
5. It writes a JSON report, prints a compact summary, and `run-latency.mjs`
   tears the stack down with `down -v --remove-orphans` and verifies no
   containers remain (unless `--keep-stack`).

The instrumentation was validated before the Docker runs with a local
WebSocket+canvas simulation (matching frame, `sendAt`/`drawAt`, local keydown
timestamps, ping/pong, buffered samples; all passed) and the reset-key/damage
behaviour was validated locally in Playwright (the temporary simulation file
was not kept). No production files were changed.

## 3. Environment (`d7f2f88` baseline)

| Item | Value |
|---|---|
| Commit | `d7f2f889ab8f56c70e6649328a0b332949975f78` (`feat: add admin-only Telegram login link`), clean tracked worktree |
| Commit date | 2026-12-27 10:21:25 +03:00 |
| Local host | Windows 11 Pro 10.0.26200; Intel i5-12400F, 6 cores / 12 logical CPUs; 32 GB RAM |
| Docker | Docker Desktop 29.10.1; Docker Compose 5.8.1; WSL2 engine; Docker reports 12 CPUs / ~15.6 GiB |
| Node / Playwright | Node v26.3.0; Playwright 1.66.0 (local Chromium 160.0.8195.19) |
| Stack | `docker-compose.e2e.yml` (`remote-browser-e2e`): `app`, `browser-1` (headless Playwright Chromium 1.66.0-noble, `BROWSER_ENGINE=chromium`), `egress-proxy`, `page` nginx; admin-only Telegram login link is present in the app |
| Container limits | `app`: 0.75 CPU / 512 MiB; `browser-1`: 0.75 CPU / 1 GiB; `egress-proxy`: 0.25 CPU / 512 MiB |
| Stream preset | `balanced`: JPEG quality 68, minimum interval 70 ms (theoretical ceiling 14.29 fps) |
| Local viewport | 1440×900; remote viewport settled at **1440×804** |
| Measurement | 50 probes per scenario, 750 ms spacing, 3 warm-ups, 10 s animation window, 16 pings, 20 HTTP samples, 100 ms buffered sampling |
| Artifacts | `scripts/testing/latency/results/` (see §7) |

## 4. Baseline results (`d7f2f88`)

### 4.1 Input→display latency — clean run 1 (`baseline-d7f2f88.json`)

50/50 probes completed in each scenario; no warm-up failures; no instrumented
colour mismatches (centre-pixel distance to target: p50 1.41, max 2.24).

| Metric | Animated (`anim=1`) | Static (`anim=0`) |
|---|---:|---:|
| Probes / completed | 50 / 50 | 50 / 50 |
| min | 103.50 ms | 24.50 ms |
| **p50** | **164.50 ms** | **29.15 ms** |
| p90 | 253.19 ms | 35.72 ms |
| **p95** | **266.54 ms** | **36.20 ms** |
| **p99** | **278.51 ms** | **42.64 ms** |
| max | 283.90 ms | 44.80 ms |
| mean ± stdev | 172.17 ± 49.74 ms | 29.93 ± 3.97 ms |
| `send→last frame arrival` p50 / p95 | 159.90 / 261.77 ms | 24.60 / 32.04 ms |
| `arrival→draw` p50 / p95 | 4.60 / 6.32 ms | 4.05 / 5.36 ms |
| `local keydown→ws.send` p50 / p95 | 0.10 / 0.20 ms | 0.10 / 0.20 ms |
| Frame arrivals between send and matching draw | 1 frame × 2, **2 × 38**, **3 × 10** (mean 2.16) | **1 × 50** |
| WS ping/pong RTT p50 / p95 / p99 / max | 1.80 / 6.78 / 15.84 / 18.10 ms (16/16 answered) | 1.90 / 2.92 / 2.98 / 3.00 ms (16/16) |
| Rough pipeline estimate (`input→display − ping/pong`) p50 / p95 | 162.70 / 259.76 ms | 27.25 / 33.28 ms |

HTTP RTT is measured once before the scenarios: `GET /healthz` p50 2.30 ms /
p95 4.49 ms / p99 5.86 ms (n=20, 3 warm-ups discarded).

Reading: on the animated page the median key press is displayed by the **second
frame after the send** (≈ 164.5 ms ≈ 1.65 × the 99.5 ms median frame interval);
10/50 probes needed a third frame. On the static page the press itself is the
only damage, so exactly one frame is produced and displayed. `local keydown→send`
is 0.1 ms and `arrival→draw` is ~4 ms in both modes; the rest is
waiting for the frame to be captured/encoded/delivered.

### 4.2 FPS, frame count, frame size, throughput — clean run 1

| Phase | Duration | Delivered frames | Drawn frames | Delivered FPS | Drawn FPS | Frame size mean / max | Throughput | Client buffered max |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Animated — animation window | 10 081.5 ms | 101 | 101 | **10.02** | 10.02 | **87.89 / 90.04 KiB** | **7.21 Mbit/s** (0.858 MiB/s, 899 257 B/s) | 0 B |
| Animated — probes phase | 37 359.4 ms | 374 | 374 | 10.01 | 10.01 | 87.72 / 90.01 KiB | 7.19 Mbit/s | 0 B |
| Static — probes phase | 36 897.2 ms | 50 | 50 | 1.36 (input-driven) | 1.36 | 85.20 / 85.48 KiB | 0.95 Mbit/s | 0 B |

Animated frame details (animation window): inter-arrival p50 **99.55 ms**,
p95 110.41 ms, max 114.80 ms; byte distribution min 88 527 B, p50 89 658 B,
p95 91 587 B, max 92 200 B. Static frame details: 50 frames, one per probe,
mean 87 249 B (85.20 KiB), max 87 532 B.

- Delivered = drawn in every measured phase on the baseline; the local page did
  not skip a frame in these runs.
- Server frame-pump statistics: **unavailable on `d7f2f88`**
  (`/api/admin/connections` has no `frameStats`; the harness records
  `available: false`). Client counts are therefore the delivered-frame source
  of truth for the baseline.
- `browser-1` is CPU-bound: it achieves 10.0 fps against a 14.29 fps
  min-interval ceiling, with its 0.75 CPU quota saturated (see §4.3).
- Each ~88–90 KiB JPEG frame costs roughly 75 ms of browser CPU at the 0.75
  quota; the 70 ms stream interval is not the limiting factor here.

### 4.3 Container CPU/RAM — run 2 (`baseline-d7f2f88-run2.json`)

Run 1 was captured before the cgroup reader bug (`docker exec -T` instead of
`docker exec`) was fixed, so it has only `docker stats` snapshots. Run 2 is the
first cgroup-enabled run at the same commit/settings and supplies the phase
averages. See §5 for run-2 caveats.

**Animated — animation phase** (cgroup windows ~10.3 s):

| Container | CPU avg (cgroup) | `docker stats` CPU sample | CPU periods throttled | RAM (`docker stats`) | cgroup `memory.current` start→end | limit |
|---|---:|---:|---:|---:|---:|---:|
| `app` | **4.69 %** | 3.43 % | 3 / 76 = 3.95 % | **48.86 MiB** | 52.5 → 56.1 MiB | 512 MiB |
| `browser-1` | **74.71 %** | 72.63 % | **103 / 103 = 100 %** | **195.0 MiB** | 202.2 → 218.1 MiB | 1024 MiB |
| `egress-proxy` | **1.01 %** | 0 % | 3 / 11 = 27.27 % | **156.2 MiB** | 161.0 → 156.7 MiB | 512 MiB |

**Animated — probes phase** (~37.4 s):

| Container | CPU avg | Throttled periods | RAM (`docker stats`) |
|---|---:|---:|---:|
| `app` | 4.06 % | 1.99 % | 47.38 MiB |
| `browser-1` | **74.98 %** | **100 %** | 197.8 MiB |
| `egress-proxy` | 0.75 % | 26.92 % | 156.0 MiB |

**Static — probes phase** (~36.9 s):

| Container | CPU avg | Throttled periods | RAM (`docker stats`) |
|---|---:|---:|---:|
| `app` | 2.71 % | 4.04 % | 48.87 MiB |
| `browser-1` | **6.23 %** | 1.52 % | 206.3 MiB |
| `egress-proxy` | 0.78 % | 25.81 % | 156.4 MiB |

Run 3's animated phase (cgroup-enabled, see §5) measured `browser-1` at
75.16 % / 100 % throttled / 194.7 MiB, `app` 4.05 % / 46.2 MiB and
`egress-proxy` 0.95 % / 156.4 MiB — consistent with run 2.

For comparison, run 1's single `docker stats` samples (no cgroup average) were:
animated `browser-1` 73.94 % / 234.5 MiB, `app` 0.69 % / 102.1 MiB,
`egress-proxy` 0.01 % / 157.4 MiB; static `browser-1` 2.76 % / 235.9 MiB,
`app` 7.36 % / 117.7 MiB, `egress-proxy` 3.23 % / 157.8 MiB. The single-sample
static values are noisy (the sample lands near the static page's first frame);
the cgroup averages from run 2 are the better CPU/RAM figures. Memory levels
also fluctuate run-to-run (`app` 46–49 MiB in run 2/3 vs 102 MiB in run 1's
sample; `browser-1` 195–235 MiB); treat single-digit-MiB differences as noise.

### 4.4 Run-to-run consistency and concurrency notes

| Run | Artifact | Animated p50 / p95 / p99 | Static p50 / p95 / p99 | Animated ping/pong p50 / p95 | Notes |
|---|---|---|---|---|---|
| 1 | `baseline-d7f2f88.json` (canonical; copied from `-run1.json`) | **164.50 / 266.54 / 278.51 ms** | **29.15 / 36.20 / 42.64 ms** | 1.80 / 6.78 ms | Clean baseline; WebRTC PoC containers paused. No cgroup averages (reader bug fixed afterwards); `docker stats` snapshots present. |
| 2 | `baseline-d7f2f88-run2.json` | 196.15 / 281.87 / 318.30 ms | 28.00 / 36.13 / 52.20 ms | 2.10 / 47.75 ms | Cgroup-enabled run for CPU/RAM. Animated latency and ping/pong were noisier than run 1 (frame-arrival mix: 1×1, 2×27, 3×21, 4×1); static stayed clean. WebRTC PoC containers were paused at the start; the cause of the animated jitter was not established (host/IO or CPU-saturation jitter). |
| 3 | `baseline-d7f2f88-run3-static-failed.json` | 183.65 / 270.38 / 291.01 ms | n/a — static scenario failed | 2.35 / 45.67 ms | Animated phase completed while the WebRTC agent had launched a new `h264-30fps` receiver (per lead; paused afterwards). Static readiness hit the dropped-first-frame race described in §4.6; no static numbers. Animated container stats consistent with run 2. |
| 4 | — | — | — | — | Started after the reset-key fix; stopped mid-run per the lead's time-box. Not used. |

- Runs 1–3 delivered the same animated steady state: ~10.0 fps, ~87.7–87.9 KiB
  mean / ~90 KiB max frames, ~7.2 Mbit/s, browser-1 ~74.7–75.2 % CPU with 100 %
  throttled periods. Input latency in the animated scenario varied by ~3–32 ms
  p50 and ~4–15 ms p95 across runs 1–3; the static scenario varied by ~1–2 ms
  p50 (run 3 has no static data). Ping/pong p95 varied much more (6.8 vs
  45.7–47.8 ms) and is not a stable network RTT when the browser is saturated.
- **Selected baseline**: run 1 for input→display/FPS/throughput (cleanest
  latency sample), run 2 for container CPU/RAM (same commit, same settings,
  cgroup-enabled). This is stated wherever the numbers appear; the two runs
  agree on FPS/frame size/throughput and on browser-1 CPU saturation.
- No `50f9464` after-check was run (time-boxed; the commit is in the baseline
  worktree sibling `D:\rb-after-50f9464`, ready for the command in §6.3).

### 4.5 Observations

1. **Animated streaming is CPU-bound at the 0.75 CPU browser quota.** The
   preset permits 14.29 fps, but the browser averages 74.7–75.2 % of a core
   with 100 % of 100 ms CPU periods throttled and delivers 10.0 fps. Frame
   encode at 1440×804 / quality 68 / ~88 KiB costs ~75 ms of CPU per frame.
2. **Continuous animation turns a key press into a frame-queue problem.**
   Input→display p50 164.5 ms = 1.65 frame intervals; p95 266.5 ms = 2.7
   intervals. The control path (`ping/pong` 1.8 ms), local UI (0.1 ms) and
   decode/draw (4.6 ms) are small; `send→last frame arrival` is 159.9 ms p50.
   The key event and the next screencast capture race: 2 frames is typical,
   3 frames happens ~20–40 % of the time depending on the run.
3. **Damage-driven (static) input is much faster**: 29.15 ms p50 / 36.2 ms p95,
   consisting of 24.6 ms until the changed frame arrives and 4.05 ms to decode
   and draw. This isolates the best case of the current JPEG/WebSocket pipeline
   on localhost: no animation frames compete, and input spaced more than 70 ms
   after the previous frame is captured and sent immediately (a frame landing
   inside the 70 ms window can be dropped — see §4.6).
4. **Localhost network/control RTT is not the bottleneck in this environment**:
   HTTP p50 2.3 ms; WS ping/pong p50 1.8–2.1 ms. Ping/pong p95 is unstable under
   browser CPU saturation (6.8 ms in run 1, 45.7–47.8 ms in runs 2/3), so it is
   not a pure network RTT and should be read as a control-path indicator.
   Production WAN RTT will add to all numbers; this baseline does not include it.
5. **Frame size and FPS are content-dependent.** This synthetic page is
   deliberately content-dense (dark dashboard, gradients, text, moving
   highlight) and produces ~88–90 KiB JPEGs at 1440×804. A lighter page would
   produce smaller frames and may sustain more fps; the baseline is valid for
   this fixed page and preset, not as a universal per-page figure (prior
   `docs/testing.md` load test saw ~0.73 Mbit/s per stream on a different
   page/animation). Keep the page content fixed when comparing after changes.
6. **No server-side backpressure was visible at baseline** because `d7f2f88`
   forwards every JPEG frame (no frame pump, no `frameStats`) and localhost
   clients kept `bufferedAmount` at 0. The existing app forwards frames as
   they arrive; the `50f9464`/later commits add latest-frame-wins pumping and
   server `frameStats` — that is the main thing the harness is set up to
   compare (see §6.3).

### 4.6 Static readiness race found in run 3 (and the reset-key fix)

During run 3, after navigating the remote browser from `?anim=1` to `?anim=0`,
the tab URL/title updated to the static page, but the canvas continued to show
   the old animated page's last tile (the last sampled centre colour was
   `[247, 130, 50]`, palette key `e`; the 4 frames seen after the reset did not
   match the initial blue). The static page's first paint frame was not
   delivered — consistent with the agent's 70 ms minimum-interval throttle
   dropping it right after an old-page frame — and because the static page has
   no animation there was no further damage to trigger another screencast
   frame. The harness waited 30 s for the initial blue tile and failed;
   diagnostics showed 4 frames after the reset, `initialSeen: false`, static
   tab title/URL present.

This is a **real property of the stream**, not just a harness issue: navigating
from an animating page to a static page can leave the old frame on screen until
the next input causes damage. It was outside this task's scope to change the
agent, so the harness was made robust:

- `latency.html` maps key **`r`** to "set the initial blue colour and bump a
  visible reset counter", so every press produces damage even though the tile
  colour stays blue.
- After static navigation the harness waits for the static tab title, waits
  600 ms for old-page frames to stop, focuses the keyboard capture, and if the
  initial blue frame is not seen, presses `r` (up to 4 attempts, 2.5 s each)
  until the initial frame appears. The changed text is visible damage, so the
  next frame is produced and matched. A 250 ms settle follows before the first
  warm-up key so the first warm-up frame is also outside the 70 ms throttle
  window.
- This was validated locally on the page (tile and counter behaviour) and the
  harness code path is in `measure-latency.mjs`. It was not exercised in a
  complete Docker run because rerun 4 was stopped per the time-box; run 3's
  static data is therefore absent from the baseline. The reset key is part of
  the documented page contract and should be kept in future edits.

## 5. Limitations and caveats

1. **Local Docker Desktop, not the VPS.** Windows 11 + WSL2 Docker Desktop,
   12 logical CPUs, 32 GB host RAM; containers have the E2E compose limits
   (`browser-1` 0.75 CPU/1 GiB; `app` 0.75/512 MiB; `egress-proxy` 0.25/512 MiB).
   All traffic is loopback. Absolute numbers are **not** production-VPS
   numbers; rerun on the target host before quoting SLAs.
2. **Synthetic page, balanced preset only.** 1440×804, content-dense page,
   JPEG 68 / 70 ms minimum interval. `low` (45/160 ms) and `high` (84/40 ms)
   presets and real pages were not measured. Frame size/FPS depend strongly on
   page content and viewport.
3. **Headless Chromium 160** (Playwright 1.66 bundled in the agent image,
   `BROWSER_ENGINE=chromium`), software rendering (`--disable-gpu`), not headed
   Chrome/WebRTC. `browser-1` CPU saturation is a property of this setup.
4. **Canvas draw timestamp ≠ physical display.** `input→display` ends when the
   local page's `drawImage` runs (after JPEG decode) and the centre pixel
   matches; compositor presentation/scan-out is not measured. `getImageData`
   sampling only runs while armed (initial detection and waiting for a probe
   match) and adds a small readback cost to those draws; the match timestamp is
   taken before sampling. The colour-match check is exact enough in practice
   (distance ≤ 2.24 over 50+50+50 probes).
5. **Frame-arrival decomposition is approximate** in the animated scenario:
   `arrival→draw` uses the last frame arrival before the matching draw, while
   the local page's decode loop is latest-frame-wins and may skip intermediate
   frames. In the static scenario there is exactly one arrival per probe, so
   the decomposition there is exact.
6. **RTT separation is not a strict network measurement.** HTTP RTT includes
   app handling; ping/pong includes app relay + browser-agent event loop and
   can spike when the browser is CPU-saturated (p95 6.8 ms in the clean run,
   45–48 ms in runs 2/3). The pipeline estimate is a difference of medians, not
   a component sum. On localhost the network contribution is ~1–3 ms; WAN
   latency/TLS would sit on top of all of it.
7. **p99 with n=50** is an interpolated near-maximum; it is sensitive to one
   probe (run 2 p99 318 ms = max 345 ms; run 1 p99 278.5 ms = max 283.9 ms).
   Use `--probes 100` or more for tighter tails and for comparing small
   differences.
8. **Container CPU/RAM provenance.** Run 1 (clean latency) predates the cgroup
   reader fix and has only one-second `docker stats` samples. The cgroup
   averages (run 2/3) are phase averages that include ~0.3–0.5 s of snapshot
   overhead around the page window; `docker stats` is a ~1 s sample at the
   phase start. `memory.current` includes page cache, `docker stats` memory
   excludes inactive cache; both are reported. Memory fluctuates run-to-run
   (`app` 46–49 MiB in runs 2/3, 102 MiB in run 1's sample). Treat container
   RAM figures as indicators, not exact peaks; no continuous peak sampler is
   implemented.
9. **Run 2 animated noise; run 3 concurrency.** Run 2's animated latency and
   ping/pong p95 were noisier than run 1 despite the WebRTC PoC containers
   being paused at the start (cause not established). Run 3 overlapped a newly
   launched WebRTC `h264-30fps` receiver (paused by the lead afterwards) and
   failed the static scenario due to the readiness race in §4.6. The selected
   baseline therefore uses run 1 for latency/FPS and run 2 for container
   CPU/RAM; no single run has both a clean animated sample and cgroup averages.
   Run 4 (post-fix) was stopped per the time-box. Keep host load fixed for
   future comparisons.
10. **Baseline commit lacks frame-pump stats.** `frameStats`
    (`received/sent/coalesced/dropped`, `bufferedBytes`) is absent on
    `d7f2f88`; `bufferedAmount` at the client is 0 B in all phases (outgoing
    buffer). Server-side coalescing/backpressure could not be observed at
    baseline. The harness records it automatically on commits that expose it
    (`/api/admin/connections`); `50f9464` adds `LatestFramePump` and those
    fields. The localhost path did not build a backlog, so the frame-pump's
    benefit is more likely to show under WAN/throttled clients than here.
11. **Only one employee / one slot / one stream.** No multi-session load,
    no concurrent streams, no disk/file/Telegram features exercised beyond
    login/setup. The E2E compose uses admin-only Telegram login support present
    at `d7f2f88`; Telegram itself is not involved in the latency flow.
12. **Disk headroom.** Docker Desktop's WSL data disk lives on C:. The first
    baseline build failed at the image-export step when C: had only 1.4 GB free
    (`containerd ... input/output error`). With ~10 GB free the build succeeded.
    Keep several GB free (or move Docker Desktop's disk image to D:) before
    rebuilding the 4.7 GB agent image.
13. **No production VPS access, no deployment, no push/commit.** Work was done
    in the shared checkout (new files only) with isolated worktrees
    `D:\rb-baseline-d7f2f88` (d7f2f88) and `D:\rb-after-50f9464` (50f9464)
    for stack builds. Shared HEAD moved during the session (`50f9464` →
    `776f6ff`); the baseline is pinned to `d7f2f88`.

## 6. How to run and rerun

### 6.1 Prerequisites

- Docker Desktop (Linux containers) with the E2E stack able to build; Node.js
  ≥ 24 (tested v26.3.0); `npx playwright install chromium` for the local
  Playwright Chromium that drives the UI; ~10 GB free on C: for Docker
  Desktop's WSL data disk. No production access is needed.
- Only the test-only project `remote-browser-e2e` is used. Do not run
  concurrently with `npm run e2e` / `scripts/testing/run-e2e.sh`: they use the
  same compose project, port 3100 and volumes. `run-latency.mjs` takes over
  that project (it runs `down -v` first), like `run-e2e.sh` does.
- The E2E admin (`e2e_admin`) is created by the runner with
  `E2E_ADMIN_TEMP_PASSWORD` (default `E2eAdminTemp1!`); measurement changes it
  to `E2E_ADMIN_PASSWORD` (default `E2eAdminFinal1!`). Employee passwords use
  the same `E2E_EMPLOYEE_*` defaults as `e2e.mjs`. Credentials are passed to
  the measurement process through the environment, never on the command line.

### 6.2 Baseline from an isolated worktree (how the numbers above were produced)

From the main checkout (the harness runs from here so it can resolve
`playwright`; the stack builds from the pinned worktree):

```powershell
git worktree add --detach D:\rb-baseline-d7f2f88 d7f2f88
New-Item -ItemType Directory -Force D:\rb-baseline-d7f2f88\scripts\testing\latency | Out-Null
Copy-Item scripts\testing\latency\constants.mjs,scripts\testing\latency\docker-tools.mjs,scripts\testing\latency\latency-instrumentation.js,scripts\testing\latency\measure-latency.mjs,scripts\testing\latency\run-latency.mjs D:\rb-baseline-d7f2f88\scripts\testing\latency\
Copy-Item scripts\testing\test-site\latency.html D:\rb-baseline-d7f2f88\scripts\testing\test-site\latency.html

node scripts/testing/latency/run-latency.mjs `
  --repo-dir D:\rb-baseline-d7f2f88 `
  --label baseline-d7f2f88 `
  --out scripts/testing/latency/results/baseline-d7f2f88.json `
  --quality balanced --probes 50 --probe-interval-ms 750 --animation-window-ms 10000
```

The worktree needs `latency.html` at minimum (the `page` container mounts
`<repo>/scripts/testing/test-site`). Copying the harness directory too keeps the
worktree's report of what was measured consistent with the checkout; the
script execution itself uses the main checkout so `playwright` resolves from its
`node_modules`. Git Bash/macOS/Linux equivalents use forward slashes. Replace
`--out` with a new file name for each run; the runner overwrites the given
path.

What the runner does: takes over `remote-browser-e2e`, `up -d --build`, waits
for `/healthz`, creates the admin if needed, spawns `measure-latency.mjs`, then
`down -v --remove-orphans` and verifies no containers remain. A successful run
prints the summary and exits 0; a failed measurement still writes the partial
report (and a failure screenshot under `results/`) and exits 1. The tail of the
app/browser logs is printed on failure.

### 6.3 Rerun after changes

In the current checkout (or from the main harness checkout with
`--repo-dir <worktree>` for a pinned commit):

```powershell
node scripts/testing/latency/run-latency.mjs `
  --label after-<commit> `
  --out scripts/testing/latency/results/after-<commit>.json `
  --quality balanced --probes 50 --probe-interval-ms 750 --animation-window-ms 10000
```

For a pinned commit, create a worktree and copy the same files as above, then
pass `--repo-dir`:

```powershell
git worktree add --detach D:\rb-after-50f9464 50f9464
# copy the five harness files + latency.html as in §6.2
node scripts/testing/latency/run-latency.mjs --repo-dir D:\rb-after-50f9464 `
  --label after-50f9464 --out scripts/testing/latency/results/after-50f9464.json `
  --quality balanced --probes 50 --probe-interval-ms 750 --animation-window-ms 10000
```

`D:\rb-after-50f9464` is already prepared with the harness files (it was not
run in this session). On commits after `d7f2f88`, `serverFrameStats` in the
report should become `available: true` and include `received/sent/coalesced/
dropped` and `bufferedBytes`; compare those deltas against the client-delivered
frame counts in the same phase.

Compare the same fields between reports: `summary.scenarios.animated.probes.
inputToDrawMs` / `summary.scenarios.static.probes.inputToDrawMs`, the phase
`metrics.frames.*` / `frameBytes` / `throughput`, `serverFrameStats`, and
`containers.services.*`. Keep the same page content, preset, viewport and host
load; do not compare a clean baseline against a run with concurrent WebRTC or
build load.

### 6.4 Options

`--help` lists all options. Common ones:

| Option | Default | Meaning |
|---|---|---|
| `--repo-dir <dir>` | script checkout | Checkout/worktree to build `docker-compose.e2e.yml` from and read git metadata for. |
| `--base-url <url>` | `http://localhost:3100` | E2E app URL (`E2E_BASE_URL`/`LATENCY_BASE_URL` also read). |
| `--test-page-url <url>` | `http://page.test/` | Synthetic site base; page is `<base>/latency.html`. |
| `--quality low\|balanced\|high` | `balanced` | Employee stream preset (JPEG quality / min interval from `STREAM_PRESETS`). |
| `--scenarios animated,static` | both | Which scenarios to run. |
| `--probes <n>` | 50 | Measured key presses per scenario. Use 100+ for tighter p95/p99. |
| `--probe-interval-ms <n>` | 750 | Spacing between measured keys (actual gaps are in the probe rows). |
| `--warmup-probes <n>` | 3 | Discarded warm-up keys; probes start after them (`d` for 3). |
| `--probe-timeout-ms <n>` | 8000 | Per-probe wait for the matching frame. |
| `--max-probe-failures <n>` | 3 | Measured probes abort the phase above this (warm-ups abort on the first failure). |
| `--animation-window-ms <n>` | 10000 | FPS/frame-size/throughput/container window in animated mode. |
| `--ping-count <n>`, `--ping-gap-ms <n>` | 16, 250 | WS ping/pong RTT block. |
| `--http-rtt-samples <n>` | 20 | `/healthz` RTT samples. |
| `--no-container-stats` | off | Skip cgroup/`docker stats` sampling. |
| `--container-services a,b,c` | `app,browser-1,egress-proxy` | Services sampled. |
| `--keep-stack` | off | Leave the E2E stack running for inspection (clean up manually). |
| `--no-build` | off | Reuse existing `:e2e` images instead of rebuilding. |
| `--label <name>`, `--out <file>` | label `latency`; `results/<label>-<timestamp>.json` | Report identity/path. |

`measure-latency.mjs` can be run directly against an already-running stack
(with an admin and a free slot) for experiments; it accepts the same
measurement options plus `--admin-*` / `--employee-*` overrides. The
orchestrator is the supported path.

### 6.5 Cleanup and troubleshooting

- Normal runs and failures tear down with `down -v --remove-orphans`; the
  runner checks `compose ps -q` afterwards. If a run is killed (Ctrl+C, job
  cancellation), run:

  ```powershell
  docker compose -f D:\rb-baseline-d7f2f88\docker-compose.e2e.yml down -v --remove-orphans
  ```

  Verify with `docker ps -a --format '{{.Names}}|{{.Status}}'`; only
  `remote-browser-e2e-*` containers belong to this harness. (During this session
  `rb-webrtc-poc-*` containers were also running; they are not part of the E2E
  project and were not touched.)
- If `docker compose up` fails at image export with a containerd I/O error,
  check free space on C: (Docker Desktop's WSL data disk); the agent image is
  ~4.7 GB and needs several GB of headroom. Re-running after freeing space
  reuses cached build layers.
- If the static scenario fails with "initial tile colour" while
  `lastTabs` shows `rb-latency-static`, the first paint frame was dropped;
  the reset-key loop in `measure-latency.mjs` handles this. If it still fails,
  check that `latency.html` still implements key `r` and that `.key-capture`
  is focused (diagnostics are in the failure report and screenshot).
- If the admin already exists (reused stack), `ensureAdmin` verifies a known
  password instead of failing; the measurement's login step tries the temp then
  the final password.

## 7. Artifacts and provenance

All under `scripts/testing/latency/results/` (JSON reports include environment,
settings, per-phase raw recordings, probe rows, container snapshots, RTTs and
the compact `summary`):

| File | What it is |
|---|---|
| `baseline-d7f2f88.json` | **Canonical baseline latency/FPS report** = clean run 1. Commit `d7f2f88`, balanced, 50 probes, both scenarios, 50/50 each. No cgroup averages (only `docker stats` snapshots); `serverFrameStats.available=false`. |
| `baseline-d7f2f88-run1.json` | Byte-identical copy of the clean run 1 (preserved before the cgroup rerun overwrote the canonical path). |
| `baseline-d7f2f88-run2.json` | Cgroup-enabled run at the same commit/settings; source of the container CPU/RAM phase averages in §4.3. Animated timing noisier than run 1; static clean. |
| `baseline-d7f2f88-run3-static-failed.json` | Run 3: animated phase succeeded (and overlapped the new WebRTC h264-30fps receiver); static scenario failed on the dropped-first-frame race (§4.6). Contains the error diagnostics. |
| `baseline-d7f2f88-run3-static-failure.png` | Screenshot captured on run 3's static failure (old animated frame still on the canvas, static page title/URL in the tab metadata). |
| `after-50f9464.json` | **Not produced** in this session (time-boxed; after-check optional). The command is in §6.3. |

Raw JSON layout (top level): `harness`, `environment`, `settings`, `setup`,
`transport.httpRtt`, `scenarios.{animated,static}`, `summary`, `error`.
Per scenario: `warmup`, `controlRtt`, `phases.{animation,probes}` (each with
`metrics`, `serverFrameStats`, `containers`), `probes` (summary + per-probe
rows), `recording` (raw `frames`, `draws`, `sends`, `bufferedSamples`, `probes`).
Per-probe rows include `sendAt`, `domKeydownAt`, `localHandlingMs`, `drawAt`,
`centerRgb`, `colorDistance`, `inputToDrawMs`, `frameArrivalsAfterSend`,
`sendToFirstArrivalMs`, `sendToLastArrivalMs`, `arrivalToDrawMs`.

Worktrees used for builds (outside the repo; remove with `git worktree remove
<dir>` when no longer needed):

- `D:\rb-baseline-d7f2f88` — detached at `d7f2f88`; harness files copied in;
  stack built from here for runs 1–3.
- `D:\rb-after-50f9464` — detached at `50f9464`; harness files copied in; not
  measured (optional after-check).

No commits or pushes were made; the only changes in the shared checkout from
this task are the new files listed in §2 plus `docs/latency-measurement.md`.
The E2E stack was taken down and verified empty (`remote-browser-e2e` has no
containers/volumes; port 3100 idle) after the runs; the WebRTC PoC containers
were left to their owner.

## 8. After-change runs (lead, 27.12.2026)

The baseline harness was reused after the mobile/stream changes. The final
measured code commit is `5c37233`; app/web/server code did not change after
`9a5ed6b`. Results:

| Run | Code | Animated p50 / p95 / p99 | Static p50 / p95 / p99 | Notes |
|---|---|---|---|---|
| `baseline-d7f2f88.json` | d7f2f88 | 164,50 / 266,54 / 278,51 | 29,15 / 36,20 / 42,64 | clean run 1; control RTT p95 6,78 ms |
| `baseline2-d7f2f88.json` | d7f2f88 | 178,25 / 270,32 / 305,00 | 29,80 / 34,53 / 37,89 | repeat; control RTT p95 59,30 ms, noisy |
| `after5-clean-5c37233.json` | 5c37233 | 199,15 / 277,73 / 308,31 | 29,65 / 33,88 / 37,36 | clean tree; FPS 9,93; browser 74,95% CPU, 100% throttled; control RTT p95 28,30 ms |

All after runs delivered ~10 FPS at 7.2 Mbit/s with 0 coalesced/dropped frames
on loopback; server `frameStats` became available. The animated p50 did not
improve; the dominant constraint is the 0.75-CPU browser quota. The static
final-frame fix is covered by quiet-window unit tests and the successful static
scenario; static p50 stayed ~29–30 ms. Intermediate runs (after1/2/3/4 and
pre-decode iterations) were used during development and are not committed;
their lesson was that flushing skipped frames at the 70 ms boundary raised FPS
to ~12 and worsened animated latency, so the final design keeps the baseline
sustained rate and only sends a trailing frame after a quiet window. Use
`--no-build` on a rerun to reuse the built `:e2e` images.
