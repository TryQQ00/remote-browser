//go:build linux && cgo

// Custom Pion/mediadevices screen driver that captures a single X11 window
// (xid) instead of the X root window. This is the Pion side of the capture
// isolation comparison: mediadevices' bundled screen driver only has
// X11Screen0 (XShmGetImage on the default root window), so a Pion-only stack
// would either capture the whole desktop or need this kind of custom code.
package main

/*
#cgo pkg-config: x11
#include <stdlib.h>
#include <string.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>

static int rbIgnoreXError(Display *dpy, XErrorEvent *ev) {
    (void)dpy; (void)ev;
    return 0;
}

static void rbInstallErrorHandler(void) {
    XSetErrorHandler(rbIgnoreXError);
}

// Capture a window (or the root window when xid == 0) and nearest-neighbour
// scale it into a caller-provided RGBA buffer. Returns 0 on success.
// Xvfb depth 24 / ZPixmap gives 32-bit BGRX rows; other layouts are rejected.
static int rbCaptureWindow(Display *dpy, unsigned long xid, int dstW, int dstH,
                           unsigned char *dst, int *srcW, int *srcH) {
    Window win = (xid == 0) ? DefaultRootWindow(dpy) : (Window)xid;
    XWindowAttributes attrs;
    if (!XGetWindowAttributes(dpy, win, &attrs)) {
        return -1;
    }
    *srcW = attrs.width;
    *srcH = attrs.height;
    if (attrs.width <= 0 || attrs.height <= 0) {
        return -2;
    }
    XImage *img = XGetImage(dpy, win, 0, 0, attrs.width, attrs.height, AllPlanes, ZPixmap);
    if (img == NULL) {
        return -3;
    }
    if (img->bits_per_pixel != 32) {
        XDestroyImage(img);
        return -4;
    }
    for (int y = 0; y < dstH; y++) {
        int sy = (int)((long)y * attrs.height / dstH);
        unsigned char *row = (unsigned char *)img->data + (long)sy * img->bytes_per_line;
        unsigned char *out = dst + (long)y * dstW * 4;
        for (int x = 0; x < dstW; x++) {
            int sx = (int)((long)x * attrs.width / dstW);
            unsigned char *px = row + (long)sx * 4;
            // Xvfb truecolour 24-bit: bytes are B, G, R, X (little endian).
            out[x * 4 + 0] = px[2];
            out[x * 4 + 1] = px[1];
            out[x * 4 + 2] = px[0];
            out[x * 4 + 3] = 255;
        }
    }
    XDestroyImage(img);
    return 0;
}
*/
import "C"

import (
	"fmt"
	"image"
	"io"
	"os"
	"sync"
	"time"
	"unsafe"

	"github.com/pion/mediadevices/pkg/driver"
	"github.com/pion/mediadevices/pkg/frame"
	"github.com/pion/mediadevices/pkg/io/video"
	"github.com/pion/mediadevices/pkg/prop"
)

type x11Window struct {
	xid      uint32
	label    string
	width    int
	height   int
	frameRate float32

	mu      sync.Mutex
	display *C.Display
	done    chan struct{}
	state   bool
}

func newX11Window(xid uint32, label string, width, height int, frameRate float32) *x11Window {
	return &x11Window{
		xid:       xid,
		label:     label,
		width:     width,
		height:    height,
		frameRate: frameRate,
	}
}

func (w *x11Window) Open() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.state {
		return nil
	}
	C.rbInstallErrorHandler()
	display := C.XOpenDisplay(nil)
	if display == nil {
		return fmt.Errorf("XOpenDisplay failed (DISPLAY=%s)", os.Getenv("DISPLAY"))
	}
	w.display = display
	w.done = make(chan struct{})
	w.state = true
	return nil
}

func (w *x11Window) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.state {
		return nil
	}
	close(w.done)
	if w.display != nil {
		C.XCloseDisplay(w.display)
		w.display = nil
	}
	w.state = false
	return nil
}

func (w *x11Window) Properties() []prop.Media {
	width, height := w.width, w.height
	if width <= 0 || height <= 0 {
		width, height = 1280, 800
	}
	fps := w.frameRate
	if fps <= 0 {
		fps = 15
	}
	return []prop.Media{{
		Video: prop.Video{
			Width:       width,
			Height:      height,
			FrameFormat: frame.FormatRGBA,
			FrameRate:   fps,
		},
	}}
}

func (w *x11Window) VideoRecord(p prop.Media) (video.Reader, error) {
	targetW, targetH := p.Width, p.Height
	if targetW <= 0 || targetH <= 0 {
		targetW, targetH = w.width, w.height
	}
	if targetW <= 0 || targetH <= 0 {
		targetW, targetH = 1280, 800
	}
	fps := p.FrameRate
	if fps <= 0 {
		fps = w.frameRate
	}
	if fps <= 0 {
		fps = 15
	}
	interval := time.Duration(float64(time.Second) / float64(fps))
	if interval < 5*time.Millisecond {
		interval = 5 * time.Millisecond
	}

	w.mu.Lock()
	display := w.display
	done := w.done
	w.mu.Unlock()
	if display == nil {
		return nil, fmt.Errorf("x11 window driver is not open")
	}

	reader := video.ReaderFunc(func() (image.Image, func(), error) {
		select {
		case <-done:
			return nil, func() {}, io.EOF
		case <-time.After(interval):
		}
		buf := make([]byte, targetW*targetH*4)
		var srcW, srcH C.int
		rc := C.rbCaptureWindow(
			display,
			C.ulong(w.xid),
			C.int(targetW),
			C.int(targetH),
			(*C.uchar)(unsafe.Pointer(&buf[0])),
			&srcW,
			&srcH,
		)
		if rc != 0 {
			return nil, func() {}, fmt.Errorf("XGetImage capture failed (rc=%d, xid=%d)", int(rc), w.xid)
		}
		img := &image.RGBA{
			Pix:    buf,
			Stride: targetW * 4,
			Rect:   image.Rect(0, 0, targetW, targetH),
		}
		return img, func() {}, nil
	})
	return reader, nil
}
