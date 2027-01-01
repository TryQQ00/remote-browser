package main

/*
#cgo pkg-config: x11 xext xcomposite xdamage gstreamer-app-1.0 gstreamer-video-1.0
#include "capture.h"
*/
import "C"

import (
	"bytes"
	"errors"
	"time"
	"unsafe"
)

type geometry struct {
	Left, Top, Width, Height, WindowWidth, WindowHeight int
}

var errCaptureChanged = errors.New("capture_changed")

func (g geometry) valid() bool {
	return g.Width >= 320 && g.Width <= 1920 && g.Height >= 240 && g.Height <= 1200 &&
		g.Left >= 0 && g.Left <= 128 && g.Top >= 0 && g.Top <= 320 &&
		g.WindowWidth >= g.Left+g.Width && g.WindowHeight >= g.Top+g.Height &&
		g.WindowWidth <= 2048 && g.WindowHeight <= 1360
}

type encoder struct {
	native        *C.Capture
	source        C.ulong
	pid           int
	first         bool
	config        profile
	region        geometry
	opens, closes int
}

type frameTimes struct {
	xshm                                           int
	damage, read, convert, scale, x264, pull, send time.Duration
}

type stageStats struct {
	frameTimes
	frames, activities int
	wait               time.Duration
}

func (s *stageStats) add(t frameTimes, wait time.Duration) {
	s.frames++
	s.xshm += t.xshm
	s.damage += t.damage
	s.read += t.read
	s.convert += t.convert
	s.scale += t.scale
	s.x264 += t.x264
	s.pull += t.pull
	s.send += t.send
	if wait > 0 {
		s.activities++
		s.wait += wait
	}
}

func (s *stageStats) sample(event map[string]any) {
	ms := func(d time.Duration) float64 {
		return float64(d) / float64(time.Millisecond) / float64(max(1, s.frames))
	}
	event["xshmFrames"] = s.xshm
	event["damageMs"], event["readMs"] = ms(s.damage), ms(s.read)
	event["convertMs"], event["scaleMs"], event["x264Ms"] = ms(s.convert), ms(s.scale), ms(s.x264)
	event["pullMs"], event["sendMs"] = ms(s.pull), ms(s.send)
	event["activityWaitMs"] = float64(s.wait) / float64(time.Millisecond) / float64(max(1, s.activities))
	*s = stageStats{}
}

func (e *encoder) open(pid int, region geometry, config profile) error {
	if !region.valid() || pid <= 0 || pid > 1<<31-1 || (e.pid != 0 && e.pid != pid) {
		e.close()
		return errors.New("invalid_region")
	}
	// x264 supports live bitrate changes. Source pacing is controlled via
	// appsrc. Only geometry and the encoder's nominal rate require a new AU.
	if e.native != nil && e.region == region && e.config.width == config.width &&
		e.config.height == config.height && e.config.nominalFPS == config.nominalFPS {
		e.config = config
		return nil
	}
	e.close()
	source := e.source
	e.native = C.rb_open(C.int(pid), C.int(region.Left), C.int(region.Top),
		C.int(region.Width), C.int(region.Height), C.int(region.WindowWidth), C.int(region.WindowHeight),
		C.int(config.width), C.int(config.height), C.int(config.nominalFPS), C.int(config.bitrate), &source)
	if e.native == nil {
		return errors.New("capture_unavailable")
	}
	e.config = config
	e.source, e.pid = source, pid
	e.first = true
	e.region = region
	e.opens++
	return nil
}

func (e *encoder) close() {
	if e.native != nil {
		C.rb_close(e.native)
		e.native = nil
		e.closes++
	}
}

func flag(v bool) C.int {
	if v {
		return 1
	}
	return 0
}

func (e *encoder) wake(cancel bool) {
	C.rb_wake(e.native, flag(cancel))
}

// Like Neko's keyframe gate, a new consumer must start at a random access
// point. Here the one sender has a new x264 pipeline with Annex B AU output.
func decodableStart(au []byte) bool {
	sps, pps := false, false
	for {
		i := bytes.Index(au, []byte{0, 0, 1})
		if i < 0 || len(au) <= i+4 {
			return false
		}
		au = au[i+3:]
		switch au[0] & 31 {
		case 7:
			sps = true
		case 8:
			pps = true
		case 5:
			return sps && pps
		case 1, 2, 3, 4:
			return false
		}
	}
}

// Sole ownership of the compressed AU passes back to the control loop. It
// either packetizes the AU synchronously or retires the whole generation.
type frameResult struct {
	completed       time.Time
	data            *C.uchar
	n               int
	at              time.Time
	damaged         bool
	capture, encode time.Duration
	times           frameTimes
	err             error
}

func (f *frameResult) release() {
	if f.data != nil {
		C.rb_free(f.data)
		f.data = nil
	}
}

func (f *frameResult) payload() []byte {
	return unsafe.Slice((*byte)(unsafe.Pointer(f.data)), f.n)
}

func (f *frameResult) send(pts time.Duration, write func([]byte, time.Duration) error) error {
	defer f.release()
	before := time.Now()
	err := write(f.payload(), pts)
	f.times.send = time.Since(before)
	return err
}

func (e *encoder) grab(force, refresh bool, pts time.Duration) frameResult {
	var data *C.uchar
	var us C.FrameTimes
	start := time.Now()
	n := C.rb_frame(e.native, flag(force), flag(refresh), C.uint64_t(pts.Nanoseconds()),
		C.int(e.config.bitrate), &data, &us)
	if n == -1 {
		return frameResult{err: errCaptureChanged}
	}
	if n < 0 {
		return frameResult{err: errors.New("encode_failed")}
	}
	if n == 0 {
		return frameResult{}
	}
	if e.first {
		if !decodableStart(unsafe.Slice((*byte)(unsafe.Pointer(data)), int(n))) {
			C.rb_free(data)
			return frameResult{err: errors.New("missing_idr")}
		}
		e.first = false
	}
	times := frameTimes{
		xshm:    int(us.xshm),
		damage:  time.Duration(us.damage_us) * time.Microsecond,
		read:    time.Duration(us.read_us) * time.Microsecond,
		convert: time.Duration(us.convert_us) * time.Microsecond,
		scale:   time.Duration(us.scale_us) * time.Microsecond,
		x264:    time.Duration(us.x264_us) * time.Microsecond,
		pull:    time.Duration(us.pull_us) * time.Microsecond,
	}
	capture := times.damage + times.read
	encode := max(0, time.Since(start)-capture)
	return frameResult{data: data, n: int(n), capture: capture, encode: encode, times: times}
}

func (e *encoder) next(start, deadline time.Time, force bool) frameResult {
	// Recheck peer state/RTCP even if the screen stays unchanged.
	wait := min(100*time.Millisecond, time.Until(deadline))
	if !force && wait > 0 {
		switch C.rb_wait(e.native, C.int((wait+time.Millisecond-1)/time.Millisecond)) {
		case -1:
			return frameResult{err: errCaptureChanged}
		case 0:
			return frameResult{}
		}
	}
	now := time.Now()
	f := e.grab(force, !now.Before(deadline), now.Sub(start))
	// Without force or refresh, rb_frame only produces an AU on XDamage.
	f.damaged = !force && now.Before(deadline) && f.n > 0
	f.at = now
	f.completed = time.Now()
	return f
}
