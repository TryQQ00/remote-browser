package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type counters struct {
	at                                                        time.Time
	process, ticks, idle, steal, periods, throttled, pressure float64
}

func readCounters() counters {
	var c counters
	c.at = time.Now()
	var ru syscall.Rusage
	if syscall.Getrusage(syscall.RUSAGE_SELF, &ru) == nil {
		c.process = float64(ru.Utime.Nano()+ru.Stime.Nano()) / 1e9
	}
	fields := func(path string) []string {
		b, _ := os.ReadFile(path)
		return strings.Fields(string(b))
	}
	cpu := fields("/proc/stat")
	if len(cpu) >= 9 {
		for i, k := range cpu[1:9] {
			v, _ := strconv.ParseFloat(k, 64)
			c.ticks += v
			if i == 3 || i == 4 {
				c.idle += v
			}
			if i == 7 {
				c.steal = v
			}
		}
	}
	stats := fields("/sys/fs/cgroup/cpu.stat")
	for i := 0; i+1 < len(stats); i += 2 {
		switch stats[i] {
		case "nr_periods":
			c.periods, _ = strconv.ParseFloat(stats[i+1], 64)
		case "nr_throttled":
			c.throttled, _ = strconv.ParseFloat(stats[i+1], 64)
		}
	}
	psi := fields("/proc/pressure/memory")
	if len(psi) >= 2 {
		_, _ = fmt.Sscanf(psi[1], "avg10=%f", &c.pressure)
	}
	return c
}

type interval struct {
	prev                 counters
	frames, bytes, drops int
	capture, encode      time.Duration
}

type measurements struct {
	cpu, host, steal, throttle, pressure float64
	fps, kbps, captureMs, encodeMs       float64
	drops                                int
}

func (s *interval) sample() measurements {
	c := readCounters()
	elapsed := max(0.001, c.at.Sub(s.prev.at).Seconds())
	perFrame := float64(max(1, s.frames)) * 1e6
	m := measurements{
		cpu:      max(0, 100*(c.process-s.prev.process)/elapsed),
		pressure: c.pressure, drops: s.drops,
		fps: float64(s.frames) / elapsed, kbps: float64(s.bytes) * 0.008 / elapsed,
		captureMs: float64(s.capture) / perFrame, encodeMs: float64(s.encode) / perFrame,
	}
	if dt := c.ticks - s.prev.ticks; dt > 0 {
		m.host = max(0, 100*(1-(c.idle-s.prev.idle)/dt))
		m.steal = max(0, 100*(c.steal-s.prev.steal)/dt)
	}
	if dp := c.periods - s.prev.periods; dp > 0 {
		m.throttle = max(0, 100*(c.throttled-s.prev.throttled)/dp)
	}
	*s = interval{prev: c}
	return m
}

func (m measurements) event(p profile) map[string]any {
	return map[string]any{
		"event": "stats", "fps": m.fps, "bitrateKbps": m.kbps, "width": p.width, "height": p.height,
		"targetFps": p.fps, "targetKbps": p.bitrate,
		"cpuPct": m.cpu, "hostCpuPct": m.host, "stealPct": m.steal, "throttlePct": m.throttle,
		"memoryPressure": m.pressure, "drops": m.drops, "captureMs": m.captureMs, "encodeMs": m.encodeMs,
	}
}
