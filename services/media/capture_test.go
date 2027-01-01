package main

import (
	"bufio"
	"encoding/json"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func (e *encoder) frame(force, refresh bool, pts time.Duration,
	send func([]byte, time.Duration) error) (int, time.Duration, time.Duration, error) {
	f := e.grab(force, refresh, pts)
	if f.n == 0 {
		return 0, 0, 0, f.err
	}
	err := f.send(pts, send)
	return f.n, f.capture, f.encode, err
}

func TestStageStats(t *testing.T) {
	var s stageStats
	s.add(frameTimes{read: time.Millisecond, x264: 2 * time.Millisecond, pull: 4 * time.Millisecond}, 5*time.Millisecond)
	s.add(frameTimes{read: 2 * time.Millisecond, pull: time.Millisecond}, 0)
	event := map[string]any{}
	s.sample(event)
	if event["readMs"] != 1.5 || event["x264Ms"] != 1.0 || event["pullMs"] != 2.5 ||
		event["activityWaitMs"] != 5.0 || s != (stageStats{}) {
		t.Fatal(event)
	}
}

func TestDecodableStart(t *testing.T) {
	stream := func(types ...byte) []byte {
		var b []byte
		for i, typ := range types {
			if i%2 == 0 {
				b = append(b, 0)
			}
			b = append(b, 0, 0, 1, typ, 0xff)
		}
		return b
	}
	if !decodableStart(stream(9, 0x67, 0x68, 6, 0x65)) {
		t.Fatal("rejected AU with SPS/PPS before IDR")
	}
	for _, invalid := range [][]byte{nil, stream(5), stream(8, 5), stream(7, 5),
		stream(7, 8, 1, 5), stream(5, 7, 8), stream(7, 8), {0, 0, 1, 5}} {
		if decodableStart(invalid) {
			t.Fatal("accepted undecodable first AU")
		}
	}
}

// TEST_WINDOW must be a synthetic window in an isolated Xvfb display.
func testSource(t *testing.T) (int, geometry) {
	t.Helper()
	id := os.Getenv("TEST_WINDOW")
	if id == "" {
		t.Skip("requires isolated Xvfb fixture")
	}
	run := func(args ...string) string {
		b, err := exec.Command("xdotool", append(args, id)...).Output()
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(b))
	}
	pid, err := strconv.Atoi(run("getwindowpid"))
	if err != nil {
		t.Fatal(err)
	}
	size := map[string]int{}
	for _, line := range strings.Split(run("getwindowgeometry", "--shell"), "\n") {
		key, value, _ := strings.Cut(line, "=")
		size[key], _ = strconv.Atoi(value)
	}
	g := geometry{4, 32, min(1280, size["WIDTH"]-8), min(720, size["HEIGHT"]-36), size["WIDTH"], size["HEIGHT"]}
	if !g.valid() {
		t.Fatalf("invalid fixture geometry %+v", g)
	}
	return pid, g
}

// A diagnostic, not a throughput or visual-latency benchmark. Force refresh
// even on a static source. Discard startup to measure steady-state costs.
func TestCaptureStages(t *testing.T) {
	pid, g := testSource(t)
	var e encoder
	defer e.close()
	for _, level := range []int{0, 3} {
		a := adaptive{level: level}
		cfg := a.profile("balanced", g)
		if err := e.open(pid, g, cfg); err != nil {
			t.Fatal(err)
		}
		var stages stageStats
		for i := range 25 {
			f := e.grab(i == 0, true, time.Duration(i)*time.Second/time.Duration(cfg.fps))
			f.release()
			if f.err != nil || f.n <= 0 {
				t.Fatalf("frame %d failed (%d bytes): %v", i, f.n, f.err)
			}
			if i > 0 {
				stages.add(f.times, 0)
			}
		}
		if stages.read <= 0 || stages.convert <= 0 || stages.x264 <= 0 || stages.pull <= 0 {
			t.Fatalf("missing stage measurements %+v", stages)
		}
		event := map[string]any{"width": cfg.width, "height": cfg.height, "frames": stages.frames}
		stages.sample(event)
		b, _ := json.Marshal(event)
		t.Logf("stage means (ms), synthetic %dx%d input, no transport: %s", g.Width, g.Height, b)
	}
}

// Drive XDamage and owner changes without typing into a terminal or touching
// another application's window. This client exists only on the test display.
const paintClient = `
#include <X11/Xlib.h>
#include <X11/Xatom.h>
#include <X11/Xutil.h>
#include <stdio.h>
#include <unistd.h>
int main(void) {
    Display *d = XOpenDisplay(NULL);
    if (!d) return 1;
    Window w = XCreateSimpleWindow(d, DefaultRootWindow(d), 0, 0, 800, 600, 0, 0, 0);
    XClassHint cls = {"rb-test", "Google-chrome"};
    XSetClassHint(d, w, &cls);
    Atom key = XInternAtom(d, "_NET_WM_PID", False);
    unsigned long pid = getpid();
    XChangeProperty(d, w, key, XA_CARDINAL, 32, PropModeReplace, (unsigned char *)&pid, 1);
    XMapWindow(d, w);
    GC gc = XCreateGC(d, w, 0, NULL);
    XSetForeground(d, gc, 0xffffff);
    for (int cmd = 'm'; cmd != EOF; cmd = getchar()) {
        if (cmd == 'd') XFillRectangle(d, w, gc, 100, 100, 60, 60);
        if (cmd == 'p') XDeleteProperty(d, w, key);
        XSync(d, False);
        puts("ok"); fflush(stdout);
    }
    XCloseDisplay(d);
}
`

func TestCaptureWakeAndRevalidate(t *testing.T) {
	if os.Getenv("TEST_WINDOW") == "" {
		t.Skip("requires isolated Xvfb fixture")
	}
	bin := filepath.Join(t.TempDir(), "paint")
	cc := exec.Command("cc", "-x", "c", "-", "-o", bin, "-lX11")
	cc.Stdin = strings.NewReader(paintClient)
	if b, err := cc.CombinedOutput(); err != nil {
		t.Fatalf("building fixture: %v %s", err, b)
	}
	client := exec.CommandContext(t.Context(), bin)
	in, err := client.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := client.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { in.Close(); client.Wait() }()
	scanner := bufio.NewScanner(out)
	step := func(cmd string) {
		if _, err := io.WriteString(in, cmd); err != nil || !scanner.Scan() || scanner.Text() != "ok" {
			t.Fatalf("fixture command %s failed: %v", cmd, err)
		}
	}
	step("")
	pid := client.Process.Pid
	g := geometry{4, 87, 640, 480, 800, 600}
	var a adaptive
	cfg := a.profile("balanced", g)
	var e encoder
	defer e.close()
	start := time.Now()
	// Fluxbox can still reparent an already-mapped client. Mirror the
	// sender's fail-closed retry and start counting once the XID settles.
	for {
		if e.open(pid, g, cfg) == nil {
			first := e.next(start, start, true)
			first.release()
			if first.err == nil && first.n > 0 {
				break
			}
			if first.err != errCaptureChanged {
				t.Fatalf("no first frame: %v", first.err)
			}
			e.close()
		}
		if time.Since(start) > 2*time.Second {
			t.Fatal("fixture was not mapped")
		}
		time.Sleep(10 * time.Millisecond)
	}
	opens, closes := e.opens, e.closes
	for range 8 {
		if err := e.open(pid, g, cfg); err != nil || e.opens != opens || e.closes != closes {
			t.Fatal("reopened identical source")
		}
	}

	done := make(chan frameResult)
	busy := false
	read := func() {
		busy = true
		go func() { done <- e.next(start, time.Now().Add(time.Second), false) }()
	}
	take := func() frameResult {
		f := <-done
		busy = false
		f.release()
		return f
	}
	defer func() {
		if busy {
			e.wake(true)
			take()
		}
	}()
	// No painting on this private XID. There should be no output until
	// the safety deadline, even when nudged by the command loop.
	read()
	e.wake(false)
	f := take()
	if f.err != nil || f.n != 0 {
		t.Fatalf("encoded idle frame on wake: %v", f.err)
	}
	read()
	time.Sleep(5 * time.Millisecond)
	draw := time.Now()
	step("d")
	for {
		f = take()
		if f.err != nil || time.Since(draw) > 500*time.Millisecond {
			t.Fatalf("missed damage: %v", f.err)
		}
		if f.n > 0 {
			t.Logf("synthetic draw request to capture start %s, to AU %s", f.at.Sub(draw), time.Since(draw))
			break
		}
		read()
	}
	read()
	e.wake(true)
	f = take()
	if f.n != 0 {
		t.Fatal("cancelled wait produced a frame")
	}
	e.close()
	if err := e.open(pid, g, cfg); err != nil {
		t.Fatal(err)
	}
	step("p")
	f = e.next(start, start, true)
	f.release()
	if f.err == nil || f.n != 0 {
		t.Fatal("sent a frame after PID removal")
	}
	if err := e.open(pid+1, g, cfg); err == nil || e.native != nil {
		t.Fatal("reused old capture for different PID")
	}
	if e.opens != opens+1 || e.closes != closes+2 {
		t.Fatalf("got %d opens, %d closes", e.opens, e.closes)
	}
}

// Exercise the real control select, native worker and Pion sender together
// in the same private network namespace used by TestLocalWebRTC.
func TestCaptureControl(t *testing.T) {
	pid, g := testSource(t)
	socket, err := net.ListenUDP("udp4", &net.UDPAddr{})
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("WEBRTC_UDP_PORT", strconv.Itoa(socket.LocalAddr().(*net.UDPAddr).Port))
	t.Setenv("WEBRTC_PUBLIC_IP", "")
	t.Setenv("WEBRTC_ADAPTIVE_QUALITY", "false")
	socket.Close()
	viewer, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer viewer.Close()
	packets := make(chan struct{}, 1)
	viewer.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		for {
			p, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			if p.Marker && track.Codec().MimeType == webrtc.MimeTypeH264 {
				select {
				case packets <- struct{}{}:
				default:
				}
			}
		}
	})
	commands := make(chan command, 32)
	events := make(chan map[string]any, 64)
	stopped := make(chan struct{})
	var reason string
	go func() {
		defer close(stopped)
		reason = run(commands, func(event map[string]any) { events <- event })
	}()
	defer func() {
		close(commands)
		select {
		case <-stopped:
		case <-time.After(2 * time.Second):
			t.Error("sender did not stop")
		}
	}()
	commands <- command{Cmd: "start", PID: pid, geometry: g}
	timeout := time.After(10 * time.Second)
	phase := 0
	for {
		select {
		case <-timeout:
			t.Fatalf("capture control timed out at phase %d", phase)
		case <-stopped:
			if phase == 3 && reason == "invalid_region" {
				return
			}
			t.Fatalf("unexpected stop at phase %d: %s", phase, reason)
		case <-packets:
			if phase == 0 {
				for range 8 {
					commands <- command{Cmd: "resize", PID: pid, geometry: g}
				}
				phase++
			}
		case e := <-events:
			switch e["event"] {
			case "offer":
				if err = viewer.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: e["sdp"].(string)}); err != nil {
					t.Fatal(err)
				}
				answer, err := viewer.CreateAnswer(nil)
				if err != nil {
					t.Fatal(err)
				}
				if err := viewer.SetLocalDescription(answer); err != nil {
					t.Fatal(err)
				}
				commands <- command{Cmd: "answer", SDP: answer.SDP}
			case "candidate":
				if err := viewer.AddICECandidate(e["candidate"].(webrtc.ICECandidateInit)); err != nil {
					t.Fatal(err)
				}
			case "stats":
				if phase == 0 || phase == 3 {
					continue
				}
				if e["captureOpens"] != phase || e["captureCloses"] != phase-1 || e["fps"].(float64) == 0 {
					t.Fatalf("phase %d failed with stats %v", phase, e)
				}
				commands <- command{Cmd: "pause"}
				commands <- command{Cmd: "pause"}
				if phase == 1 {
					g.Width -= 2
					for range 8 {
						commands <- command{Cmd: "resize", PID: pid, geometry: g}
					}
					commands <- command{Cmd: "activity", received: time.Now()}
				} else {
					commands <- command{Cmd: "resize", PID: pid + 1, geometry: g}
				}
				phase++
			}
		}
	}
}
