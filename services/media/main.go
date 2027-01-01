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
	received  time.Time
	Cmd       string
	PID       int
	Quality   string
	SDP       string
	Candidate webrtc.ICECandidateInit
	geometry
	network
}

type deliveryStats struct {
	commandsThrough time.Time
	maxAge          time.Duration
}

// Two ordinary refreshes let x264 refine small glyphs after motion or an
// isolated IDR. New damage wins the wait and moves the deadlines forward.
type textRefresh struct {
	lastDamage, next time.Time
	streak, left     int
}

func (r *textRefresh) deadline(normal time.Time) time.Time {
	if r.left > 0 && r.next.Before(normal) {
		return r.next
	}
	return normal
}

func (r *textRefresh) sent(at time.Time, damaged, idr bool) {
	const delay = 120 * time.Millisecond
	if r.left > 0 && !at.Before(r.next) {
		// A scheduled refresh cannot arm another burst, even if x264
		// happened to choose this frame for its periodic IDR.
		r.left--
		r.streak = 0
	} else {
		if !damaged || at.Sub(r.lastDamage) >= delay {
			r.streak = 0
		}
		if damaged {
			r.lastDamage = at
			r.streak++
		}
		if idr || r.streak >= 3 {
			r.left = 2
		}
	}
	if r.left > 0 {
		r.next = at.Add(delay)
	}
}

func (s *deliveryStats) sent(f frameResult) {
	// Only a command completed after the AU became ready can delay it.
	// Exclude time spent scheduling the sender after the last command.
	if f.n > 0 && s.commandsThrough.After(f.completed) {
		s.maxAge = max(s.maxAge, s.commandsThrough.Sub(f.completed))
	}
}

func (s *deliveryStats) sample(event map[string]any) {
	event["queueDepth"] = 0
	if s.maxAge > 0 {
		event["queueDepth"] = 1
	}
	event["queueAgeMs"] = float64(s.maxAge) / float64(time.Millisecond)
	s.maxAge = 0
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
			c.received = time.Now()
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
	if c.Cmd != "start" || !c.geometry.valid() || c.PID < 1 || c.PID > 1<<31-1 {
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
	var control, encoding adaptive
	var delivered deliveredProfile
	var feedback network
	var lastFrame, lastPLI, lastNetwork, unavailable time.Time
	var activity time.Time
	var stages stageStats
	var delivery deliveryStats
	refreshText := os.Getenv("WEBRTC_TEXT_REFRESH") == "true"
	var text textRefresh
	start := time.Now()
	paused := false
	var meter = interval{prev: readCounters()}
	stats := time.NewTicker(2 * time.Second)
	defer stats.Stop()
	frame := time.NewTimer(0)
	defer frame.Stop()
	// One native job at a time. While it waits, only this loop may change
	// the desired source or write RTP. The pending work is just the latest
	// geometry, activity deadline and keyframe bit; no frame queue.
	done := make(chan frameResult, 1)
	busy, retired := false, false
	defer func() {
		if busy {
			e.wake(true)
			f := <-done
			f.release()
		}
		e.close()
	}()
	changeSource := func() {
		text = textRefresh{}
		activity, lastFrame, unavailable = time.Time{}, time.Time{}, time.Time{}
		frame.Stop()
		if busy {
			retired = true
			e.wake(true)
			return
		}
		e.close()
		e.source = 0
		if !paused {
			frame.Reset(0)
		}
	}

	handle := func(msg command) string {
		if busy {
			defer func() { delivery.commandsThrough = time.Now() }()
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
			if !paused {
				paused = true
				changeSource()
			}
		case "resize":
			if !msg.geometry.valid() || (msg.PID != 0 && msg.PID != c.PID) {
				return "invalid_region"
			}
			if !paused && c.geometry == msg.geometry {
				break
			}
			c.geometry = msg.geometry
			paused = false
			p.keyFrame.Store(true)
			changeSource()
		case "quality":
			if msg.Quality == c.Quality {
				break
			}
			c.Quality = msg.Quality
			control = adaptive{}
			p.keyFrame.Store(true)
			if busy {
				e.wake(false)
			}
		case "activity":
			if !paused && activity.IsZero() {
				activity = msg.received
				if busy {
					e.wake(false)
				}
			}
		case "network":
			feedback = msg.network
			lastNetwork = time.Now()
		default:
			return "invalid_command"
		}
		return ""
	}

	for {
		select {
		case msg, ok := <-commands:
			if !ok || msg.Cmd == "stop" {
				return ""
			}
			if reason := handle(msg); reason != "" {
				return reason
			}
		case now := <-stats.C:
			m := meter.sample()
			statsEvent := delivered.event(m)
			stages.sample(statsEvent)
			delivery.sample(statsEvent)
			statsEvent["captureOpens"], statsEvent["captureCloses"] = e.opens, e.closes
			emit(statsEvent)
			if now.Sub(lastNetwork) > 8*time.Second {
				feedback = network{}
			}
			if e.native != nil && !retired {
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
			force := (e.first || now.Sub(lastPLI) >= 250*time.Millisecond) && p.keyFrame.Swap(false)
			if force {
				lastPLI = now
			}
			// A user action can precede its paint. Wait for actual damage,
			// but shorten the idle safety refresh to one frame period.
			deadline := lastFrame.Add(450 * time.Millisecond)
			if !activity.IsZero() {
				deadline = activity.Add(time.Second / time.Duration(config.fps))
			}
			if refreshText {
				if e.first {
					text = textRefresh{}
				}
				deadline = text.deadline(deadline)
			}
			encoding = control
			busy = true
			go func() { done <- e.next(start, deadline, force) }()
		case f := <-done:
			// A pause or stop may have arrived while the AU was encoding.
			// If both channels are ready, apply control before delivery.
			select {
			case msg, ok := <-commands:
				done <- f
				if !ok || msg.Cmd == "stop" {
					return ""
				}
				if reason := handle(msg); reason != "" {
					return reason
				}
				continue
			default:
			}
			busy = false
			if retired {
				f.release()
				retired = false
				changeSource()
				continue
			}
			if p.pc.ConnectionState() != webrtc.PeerConnectionStateConnected {
				f.release()
				e.close()
				frame.Reset(40 * time.Millisecond)
				continue
			}
			if f.err != nil {
				e.close()
				if f.err == errCaptureChanged {
					now := time.Now()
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
			if f.n == 0 {
				frame.Reset(0)
				continue
			}
			idr := refreshText && decodableStart(f.payload())
			if err = f.send(f.at.Sub(start), p.write); err != nil {
				return "frame_failed"
			}
			if refreshText {
				text.sent(f.at, f.damaged, idr)
			}
			delivered.sent(e.config, encoding)
			delivery.sent(f)
			var wait time.Duration
			if !activity.IsZero() && !f.at.Before(activity) {
				wait = f.at.Sub(activity)
				activity = time.Time{}
			}
			stages.add(f.times, wait)
			meter.capture += f.capture
			meter.encode += f.encode
			meter.frames++
			meter.bytes += f.n
			lastFrame = f.at
			// No frame backlog. Missed deadlines are counted and skipped,
			// and the next capture reads the latest pixels from XComposite.
			interval := time.Second / time.Duration(e.config.fps)
			elapsed := time.Since(lastFrame)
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
