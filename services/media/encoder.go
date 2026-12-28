package main

/*
#cgo pkg-config: x11 xcomposite xdamage gstreamer-app-1.0 gstreamer-video-1.0
#include "capture.h"
*/
import "C"

import (
	"errors"
	"time"
	"unsafe"
)

type geometry struct {
	Left, Top, Width, Height, WindowWidth, WindowHeight int
}

func (g geometry) valid() bool {
	return g.Width >= 320 && g.Width <= 1920 && g.Height >= 240 && g.Height <= 1200 &&
		g.Left >= 0 && g.Left <= 128 && g.Top >= 0 && g.Top <= 320 &&
		g.WindowWidth >= g.Left+g.Width && g.WindowHeight >= g.Top+g.Height &&
		g.WindowWidth <= 2048 && g.WindowHeight <= 1360
}

type encoder struct {
	native *C.Capture
	config profile
	region geometry
}

func (e *encoder) open(pid int, region geometry, config profile) error {
	if !region.valid() || pid <= 0 {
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
	e.native = C.rb_open(C.int(pid), C.int(region.Left), C.int(region.Top),
		C.int(region.Width), C.int(region.Height), C.int(region.WindowWidth), C.int(region.WindowHeight),
		C.int(config.width), C.int(config.height), C.int(config.nominalFPS), C.int(config.bitrate))
	if e.native == nil {
		return errors.New("capture_unavailable")
	}
	e.config = config
	e.region = region
	return nil
}

func (e *encoder) close() {
	if e.native != nil {
		C.rb_close(e.native)
		e.native = nil
	}
}

// Keep the compressed AU in C memory until packetization, with no Go-side
// copy of any raw image. Only one capture is allowed in flight at a time.
func (e *encoder) frame(force, refresh bool, pts time.Duration,
	send func([]byte, time.Duration) error) (int, time.Duration, time.Duration, error) {
	flag := func(v bool) C.int {
		if v {
			return 1
		}
		return 0
	}
	var data *C.uchar
	var us C.int64_t
	start := time.Now()
	n := C.rb_frame(e.native, flag(force), flag(refresh), C.uint64_t(pts.Nanoseconds()),
		C.int(e.config.bitrate), &data, &us)
	if n == -1 {
		return 0, 0, 0, errors.New("capture_changed")
	}
	if n < 0 {
		return 0, 0, 0, errors.New("encode_failed")
	}
	if n == 0 {
		return 0, 0, 0, nil
	}
	defer C.rb_free(data)
	capture := time.Duration(us) * time.Microsecond
	encode := max(0, time.Since(start)-capture)
	return int(n), capture, encode, send(unsafe.Slice((*byte)(unsafe.Pointer(data)), int(n)), pts)
}
