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
	transition              string
}

// A decision can precede a pause, or arrive while an older AU is encoding.
// Only report a profile once a frame using it has actually been sent.
type deliveredProfile struct {
	profile
	level      int
	transition string
}

func (d *deliveredProfile) sent(p profile, encoding adaptive) {
	d.profile = p
	if d.level != encoding.level {
		d.level, d.transition = encoding.level, encoding.transition
	}
}

func (d *deliveredProfile) event(m measurements) map[string]any {
	event := m.event(d.profile)
	event["level"] = d.level
	if d.transition != "" {
		event["transition"] = d.transition
		d.transition = ""
	}
	return event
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

func (a *adaptive) degradeReason(m measurements, n network) string {
	// Sparse traffic and a long route say little about available bandwidth.
	// Require a deficit in both frames and bytes on an active source.
	lag := m.fps >= 10 && n.FPS > 0 && n.FPS < m.fps*0.65 && n.BitrateKbps < m.kbps*0.8
	switch {
	case n.LossPct >= 2:
		return "packet_loss"
	case lag && (n.JitterMs > 50 || n.RttMs > 300):
		return "network_delay"
	case lag:
		return "delivery"
	case m.pressure > 1:
		return "memory"
	// A slight overrun of the pacing deadline is not a lost video
	// frame. Preserve text if local throughput already meets the next
	// profile's rate (allow one frame of jitter per two-second sample).
	// Memory pressure and network feedback above still take precedence.
	case (a.level == 1 && m.fps >= 14.5) || (a.level == 2 && m.fps >= 11.5):
		return ""
	case m.throttle > 60 && m.drops > 2:
		return "throttle"
	case m.encodeMs+m.captureMs > 55 && (a.level == 0 || m.drops > 2):
		return "encoder"
	// A frame finishing slightly past its pacing tick also counts as a
	// deadline miss. With healthy per-slot CPU and sustained delivery
	// above 15 FPS, reducing the target costs real frames on all slots.
	case a.level == 0 && m.fps >= 15.5 && m.steal <= 8 && m.throttle <= 60:
		return ""
	case m.drops > 5:
		return "deadlines"
	// Host totals include other slots and, on a local bench, the receivers.
	// Shed FPS first. Further cuts need evidence for this sender.
	case a.level == 0 && m.steal > 8:
		return "steal"
	case a.level == 0 && m.host > 87 && (m.fps == 0 || m.fps > 4):
		return "host_cpu"
	default:
		return ""
	}
}

func (a *adaptive) update(now time.Time, m measurements, n network) {
	if os.Getenv("WEBRTC_ADAPTIVE_QUALITY") == "false" {
		return
	}
	reason := a.degradeReason(m, n)
	healthy := reason == "" && m.steal < 4 && m.pressure < 0.5 && m.drops < 2 &&
		m.encodeMs+m.captureMs < 35 && n.LossPct < 1
	if reason != "" {
		a.bad++
	} else {
		a.bad = 0
	}
	if healthy && m.host < 76 {
		a.good++
	} else {
		a.good = 0
	}
	if healthy && m.fps > 0 && m.fps <= 4 {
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
		a.transition = reason
	case a.level > 1 && a.quiet >= 2:
		// After scrolling stops restore native text without waiting for
		// three full recovery cycles. Keep the reduced frame rate.
		a.level = 1
		a.transition = "quiet"
	case a.good >= 8 && a.level > 0:
		a.level--
		a.transition = "recovered"
	default:
		return
	}
	a.since = now
	a.bad, a.good, a.quiet = 0, 0, 0
}
