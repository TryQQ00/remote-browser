package main

import (
	"math"
	"os"
	"strconv"
	"time"
)

func envInt(name string, fallback, low, high int) int {
	n, err := strconv.Atoi(os.Getenv(name))
	if err != nil {
		return fallback
	}
	return max(low, min(n, high))
}

type profile struct {
	width, height, nominalFPS, fps, bitrate int
}

type adaptive struct {
	level, bad, good, quiet int
	since                   time.Time
}

// Reduce frequency first, preserving native glyphs. Persistent congestion
// allows two bounded resolution steps with proportional bitrate reduction.
func (a *adaptive) profile(q string, g geometry) profile {
	width, height := 1600, 900
	fps := envInt("WEBRTC_DEFAULT_FPS", 18, 12, 30)
	bitrate := envInt("WEBRTC_DEFAULT_BITRATE_KBPS", 1800, 700, 4000)
	switch q {
	case "low":
		width, height, fps, bitrate = 1280, 720, 15, 1150
	case "high":
		width, height, fps, bitrate = 1920, 1080, 25, 3000
	}
	fps = min(fps, envInt("WEBRTC_MAX_FPS", 30, 12, 30))
	bitrate = min(bitrate, envInt("WEBRTC_MAX_BITRATE_KBPS", 3000, 700, 4000))
	target := fps
	if a.level > 0 {
		target = max(12, fps-3)
	}
	if a.level > 1 {
		width, height, target = 1280, 720, min(target, 15)
	}
	if a.level > 2 {
		width, height, target = 960, 540, 12
	}
	bitrate = max(500, bitrate*[]int{100, 82, 63, 45}[a.level]/100)
	scale := min(1.0, float64(width)/float64(g.Width), float64(height)/float64(g.Height))
	even := func(v int) int { return int(math.Round(float64(v)*scale/2)) * 2 }
	return profile{even(g.Width), even(g.Height), fps, target, bitrate}
}

type network struct {
	LossPct, RttMs, JitterMs, FPS, BitrateKbps float64
}

func (a *adaptive) update(now time.Time, m measurements, n network) {
	if os.Getenv("WEBRTC_ADAPTIVE_QUALITY") == "false" {
		return
	}
	// Avoid treating low-motion text and low-bitrate idle frames as loss.
	lag := m.fps >= 10 && n.FPS > 0 && n.FPS < m.fps*0.65 && n.BitrateKbps < m.kbps*0.8
	// Sparse updates and a long, stable path can produce high jitter or RTT
	// even on an uncongested link. Only lower text resolution when actual
	// delivery/encoding is falling behind or packets are being lost.
	networkDelay := n.JitterMs > 50 || n.RttMs > 300
	busy := m.host > 87 || m.steal > 8 || m.pressure > 1 || (m.throttle > 60 && m.drops > 2) ||
		m.encodeMs+m.captureMs > 55 || m.drops > 5 || n.LossPct >= 2 || lag ||
		(a.level == 0 && m.fps > 12 && networkDelay)
	healthy := m.host < 76 && m.steal < 4 && m.pressure < 0.5 && m.drops < 2 &&
		m.encodeMs+m.captureMs < 35 && n.LossPct < 1 && (a.level > 1 || (n.JitterMs < 30 && n.RttMs < 220))
	if busy {
		a.bad++
	} else {
		a.bad = 0
	}
	if healthy && !busy {
		a.good++
	} else {
		a.good = 0
	}
	if healthy && !busy && m.fps > 0 && m.fps <= 4 {
		a.quiet++
	} else {
		a.quiet = 0
	}
	if now.Sub(a.since) < 8*time.Second {
		return
	}
	switch {
	case a.bad >= 2 && a.level < 3:
		a.level++
	case a.level > 1 && a.quiet >= 2:
		// After scrolling stops restore native text without waiting for
		// three full recovery cycles. Keep the reduced frame rate.
		a.level = 1
	case a.good >= 8 && a.level > 0:
		a.level--
	default:
		return
	}
	a.since = now
	a.bad, a.good, a.quiet = 0, 0, 0
}
