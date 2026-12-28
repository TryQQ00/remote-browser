package main

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/pion/webrtc/v4"
)

type command struct {
	Cmd       string
	PID       int
	Quality   string
	SDP       string
	Candidate webrtc.ICECandidateInit
	geometry
	network
}

func readCommands(input io.Reader) <-chan command {
	out := make(chan command)
	go func() {
		defer close(out)
		s := bufio.NewScanner(input)
		s.Buffer(nil, 96*1024)
		for s.Scan() {
			var c command
			if json.Unmarshal(s.Bytes(), &c) != nil {
				return
			}
			out <- c
		}
	}()
	return out
}

func run(commands <-chan command, emit emitFunc) string {
	c, ok := <-commands
	if !ok {
		return ""
	}
	if c.Cmd != "start" || !c.geometry.valid() || c.PID < 1 {
		return "invalid_start"
	}
	port := envInt("WEBRTC_UDP_PORT", 0, 1024, 65535)
	if port == 0 {
		return "missing_port"
	}
	p, err := openPeer(port, os.Getenv("WEBRTC_PUBLIC_IP"), emit)
	if err != nil {
		return "peer_unavailable"
	}
	defer p.close()
	if err = p.offer(false); err != nil {
		return "offer_failed"
	}

	var e encoder
	defer e.close()
	var control adaptive
	var feedback network
	var lastFrame, lastPLI, lastNetwork, unavailable time.Time
	start := time.Now()
	paused, refresh := false, true
	var meter = interval{prev: readCounters()}
	stats := time.NewTicker(2 * time.Second)
	defer stats.Stop()
	frame := time.NewTimer(0)
	defer frame.Stop()

	for {
		select {
		case msg, ok := <-commands:
			if !ok || msg.Cmd == "stop" {
				return ""
			}
			switch msg.Cmd {
			case "answer":
				if err = p.answer(msg.SDP); err != nil {
					return "answer_failed"
				}
			case "candidate":
				if err = p.candidate(msg.Candidate); err != nil {
					return "candidate_failed"
				}
			case "restart":
				if err = p.offer(true); err != nil {
					return "restart_failed"
				}
			case "pause":
				paused = true
				e.close()
			case "resize":
				if !msg.geometry.valid() {
					return "invalid_region"
				}
				c.geometry = msg.geometry
				paused = false
				unavailable = time.Time{}
				p.keyFrame.Store(true)
				frame.Reset(0)
			case "quality":
				c.Quality = msg.Quality
				control = adaptive{}
				p.keyFrame.Store(true)
			case "activity":
				refresh = true
			case "network":
				feedback = msg.network
				lastNetwork = time.Now()
			default:
				return "invalid_command"
			}
		case now := <-stats.C:
			m := meter.sample()
			emit(m.event(e.config))
			if now.Sub(lastNetwork) > 8*time.Second {
				feedback = network{}
			}
			if e.native != nil {
				control.update(now, m, feedback)
			}
		case <-frame.C:
			if paused || p.pc.ConnectionState() != webrtc.PeerConnectionStateConnected {
				e.close()
				frame.Reset(40 * time.Millisecond)
				continue
			}
			config := control.profile(c.Quality, c.geometry)
			now := time.Now()
			interval := time.Second / time.Duration(config.fps)
			// Fluxbox may still be committing the dimensions or switching tabs.
			// Never encode another window or widen the crop while it settles.
			if err = e.open(c.PID, c.geometry, config); err != nil {
				if unavailable.IsZero() {
					unavailable = now
				}
				if now.Sub(unavailable) > time.Second {
					return "capture_unavailable"
				}
				frame.Reset(80 * time.Millisecond)
				continue
			}
			force := now.Sub(lastPLI) >= 250*time.Millisecond && p.keyFrame.Swap(false)
			if force {
				lastPLI = now
			}
			n, capTime, encTime, err := e.frame(force, refresh || now.Sub(lastFrame) >= 450*time.Millisecond, now.Sub(start), p.write)
			if err != nil {
				e.close()
				if err.Error() == "capture_changed" {
					if unavailable.IsZero() {
						unavailable = now
					}
					if now.Sub(unavailable) > time.Second {
						return "capture_changed"
					}
					frame.Reset(80 * time.Millisecond)
					continue
				}
				return "frame_failed"
			}
			unavailable = time.Time{}
			refresh = false
			if n > 0 {
				meter.capture += capTime
				meter.encode += encTime
				meter.frames++
				meter.bytes += n
				lastFrame = now
			}
			// No frame backlog. Missed deadlines are counted and skipped,
			// and the next capture reads the latest pixels from XComposite.
			elapsed := time.Since(now)
			meter.drops += int(elapsed / interval)
			frame.Reset(max(0, interval-elapsed))
		}
	}
}

func main() {
	var mu sync.Mutex
	jsonOut := json.NewEncoder(os.Stdout)
	emit := func(event map[string]any) { mu.Lock(); defer mu.Unlock(); _ = jsonOut.Encode(event) }
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, os.Interrupt)
	go func() { <-signals; _ = os.Stdin.Close() }()
	if reason := run(readCommands(os.Stdin), emit); reason != "" {
		emit(map[string]any{"event": "error", "reason": reason})
		os.Exit(1)
	}
}
