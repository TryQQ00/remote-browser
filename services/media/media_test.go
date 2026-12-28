package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestGeometry(t *testing.T) {
	var msg command
	if err := json.Unmarshal([]byte(`{"cmd":"start","pid":77,"width":1280,"height":800,"left":4,"top":87,"windowWidth":1600,"windowHeight":1000,"quality":"balanced"}`), &msg); err != nil {
		t.Fatal(err)
	}
	if msg.PID != 77 || !msg.geometry.valid() {
		t.Fatal("valid IPC rejected")
	}
	for _, g := range []geometry{{}, {-1, 87, 1280, 800, 1600, 1000}, {4, 87, 1280, 800, 1280, 800}, {0, 0, 2048, 1360, 2048, 1360}} {
		if g.valid() {
			t.Fatal("accepted out-of-bounds capture")
		}
	}
}

func TestAdaptive(t *testing.T) {
	t.Setenv("WEBRTC_ADAPTIVE_QUALITY", "true")
	t.Setenv("WEBRTC_DEFAULT_FPS", "20")
	t.Setenv("WEBRTC_DEFAULT_BITRATE_KBPS", "1900")
	t.Setenv("WEBRTC_MAX_FPS", "22")
	t.Setenv("WEBRTC_MAX_BITRATE_KBPS", "2800")
	g := geometry{4, 87, 1920, 1080, 1928, 1171}
	var a adaptive
	for q, want := range map[string]profile{
		"low":      {1280, 720, 15, 15, 1150},
		"balanced": {1600, 900, 20, 20, 1900},
		"high":     {1920, 1080, 22, 22, 2800},
	} {
		if p := a.profile(q, g); p != want {
			t.Fatalf("profile %s got %+v", q, p)
		}
	}
	now := time.Now()
	for i := range 4 {
		a.update(now.Add(time.Duration(i)*2*time.Second), measurements{host: 93}, network{})
	}
	if p := a.profile("balanced", g); p.width != 1600 || p.fps != 17 {
		t.Fatalf("hysteresis: %+v", p)
	}
	for i := range 4 {
		a.update(now.Add(time.Duration(i+4)*2*time.Second), measurements{}, network{LossPct: 5})
	}
	if a.level != 2 {
		t.Fatal("expected second adaptation step")
	}
	for i := range 16 {
		a.update(now.Add(time.Duration(i+8)*2*time.Second), measurements{}, network{})
	}
	if a.level != 0 {
		t.Fatal("expected recovery")
	}
	t.Setenv("WEBRTC_ADAPTIVE_QUALITY", "false")
	for range 4 {
		a.update(time.Now(), measurements{pressure: 50}, network{})
	}
	if a.level != 0 {
		t.Fatal("ignored adaptive switch")
	}
}

func TestReadingRestoresTextAfterCooldown(t *testing.T) {
	t.Setenv("WEBRTC_ADAPTIVE_QUALITY", "true")
	start := time.Now()
	a := adaptive{level: 3, since: start}
	for i := 1; i <= 3; i++ {
		a.update(start.Add(time.Duration(i)*2*time.Second), measurements{fps: 2}, network{})
	}
	if a.level != 3 {
		t.Fatal("ignored cooldown")
	}
	a.update(start.Add(8*time.Second), measurements{fps: 2}, network{LossPct: 3})
	a.update(start.Add(10*time.Second), measurements{fps: 2}, network{})
	if a.level != 3 {
		t.Fatal("restored quality too soon after packet loss")
	}
	a.update(start.Add(12*time.Second), measurements{fps: 2}, network{})
	if a.level != 1 {
		t.Fatal("text remains downscaled on a healthy static page")
	}
}

func TestOfferAndCleanup(t *testing.T) {
	events := make(chan map[string]any, 32)
	p, err := openPeer(0, "203.0.113.57", func(e map[string]any) { events <- e })
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	if err = p.offer(false); err != nil {
		t.Fatal(err)
	}
	select {
	case e := <-events:
		if e["event"] != "offer" {
			t.Fatal("candidate before offer")
		}
		sdp := e["sdp"].(string)
		for _, attr := range []string{"a=ice-lite", "H264/90000", "a=sendonly", "nack pli", "ccm fir", "a=ice-ufrag:", playoutDelayURI} {
			if !strings.Contains(sdp, attr) {
				t.Fatalf("missing %s", attr)
			}
		}
		if strings.Contains(sdp, "VP8") || strings.Contains(sdp, "m=audio") {
			t.Fatal("unexpected media")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing offer")
	}
	if err = p.answer("v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"); err == nil {
		t.Fatal("accepted datachannel")
	}
}

func TestStopBeforeStart(t *testing.T) {
	if reason := run(readCommands(strings.NewReader("")), nil); reason != "" {
		t.Fatal(reason)
	}
	if reason := run(readCommands(strings.NewReader(`{"cmd":"start","pid":0}`)), nil); reason != "invalid_start" {
		t.Fatal("missing PID accepted")
	}
}

// Optional integration test. TEST_WINDOW identifies an isolated synthetic
// X11 window with Chrome's WM_CLASS. Never sample an actual user's session.
func TestCapture(t *testing.T) {
	id := os.Getenv("TEST_WINDOW")
	if id == "" {
		t.Skip("requires isolated Xvfb fixture")
	}
	command := func(args ...string) string {
		b, err := exec.Command("xdotool", args...).Output()
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(b))
	}
	num := func(s string) int {
		n, err := strconv.Atoi(s)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	dims := map[string]int{}
	for _, row := range strings.Split(command("getwindowgeometry", "--shell", id), "\n") {
		k, v, _ := strings.Cut(row, "=")
		dims[k] = num(v)
	}
	pid := num(command("getwindowpid", id))
	g := geometry{4, 87, 641, 497, dims["WIDTH"], dims["HEIGHT"]}
	var a adaptive
	config := a.profile("balanced", g)
	var e encoder
	defer e.close()
	if e.open(pid+1, g, config) == nil {
		t.Fatal("accepted wrong PID")
	}
	if err := e.open(pid, g, config); err != nil {
		t.Fatal(err)
	}
	for i := range 6 {
		if i == 4 {
			e.config.bitrate = 1100
		}
		_, _, _, err := e.frame(i == 3, true, time.Duration(i)*time.Second/15, func(au []byte, pts time.Duration) error {
			if len(au) < 5 {
				t.Fatal("empty access unit")
			}
			if i == 0 || i == 3 {
				if !bytes.Contains(au, []byte{0, 0, 1, 0x67}) || !bytes.Contains(au, []byte{0, 0, 1, 0x68}) ||
					!bytes.Contains(au, []byte{0, 0, 1, 0x65}) {
					t.Fatal("missing SPS/PPS/IDR")
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	e.close()
	if e.native != nil {
		t.Fatal("encoder still live")
	}
}

func TestCandidate(t *testing.T) {
	if os.Getenv("TEST_WINDOW") == "" {
		t.Skip("needs network namespace")
	}
	ch := make(chan map[string]any, 8)
	p, err := openPeer(0, "203.0.113.57", func(e map[string]any) { ch <- e })
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	if err = p.offer(false); err != nil {
		t.Fatal(err)
	}
	<-ch
	select {
	case e := <-ch:
		c := e["candidate"].(webrtc.ICECandidateInit)
		if !strings.Contains(c.Candidate, "203.0.113.57") {
			t.Fatal("missing public IP")
		}
	case <-time.After(time.Second):
		t.Fatal("missing candidate")
	}
}

// Exercise Pion as a real receiver on the isolated fixture's network. Avoid
// testing on the host network, and never reach out to external ICE servers.
func TestLocalWebRTC(t *testing.T) {
	if os.Getenv("TEST_WINDOW") == "" {
		t.Skip("needs network namespace")
	}
	t.Run("with-playout-delay", func(t *testing.T) { localStream(t, true) })
	t.Run("standard", func(t *testing.T) { localStream(t, false) })
}

func localStream(t *testing.T, playout bool) {
	ch := make(chan map[string]any, 32)
	p, err := openPeer(0, "", func(e map[string]any) { ch <- e })
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	me := &webrtc.MediaEngine{}
	if err = me.RegisterDefaultCodecs(); err != nil {
		t.Fatal(err)
	}
	if playout {
		err = me.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: playoutDelayURI}, webrtc.RTPCodecTypeVideo)
		if err != nil {
			t.Fatal(err)
		}
	}
	viewer, err := webrtc.NewAPI(webrtc.WithMediaEngine(me)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer viewer.Close()
	got := make(chan bool, 8)
	viewer.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		for {
			packet, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			delay := false
			for _, id := range packet.GetExtensionIDs() {
				delay = delay || bytes.Equal(packet.GetExtension(id), []byte{0, 0, 0})
			}
			got <- delay == playout && track.Codec().MimeType == webrtc.MimeTypeH264 && bytes.Equal(packet.Payload, []byte{0x65, 1, 2, 3})
		}
	})
	for _, restart := range []bool{false, true} {
		if err := p.offer(restart); err != nil {
			t.Fatal(err)
		}
		timeout := time.After(5 * time.Second)
	connected:
		for {
			select {
			case e := <-ch:
				switch e["event"] {
				case "offer":
					err = viewer.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: e["sdp"].(string)})
					if err != nil {
						t.Fatal(err)
					}
					a, err := viewer.CreateAnswer(nil)
					if err != nil {
						t.Fatal(err)
					}
					if err = viewer.SetLocalDescription(a); err != nil {
						t.Fatal(err)
					}
					if err = p.answer(a.SDP); err != nil {
						t.Fatal(err)
					}
					if (p.playoutID != 0) != playout {
						t.Fatalf("unexpected negotiated playout extension id %d", p.playoutID)
					}
				case "candidate":
					if err = viewer.AddICECandidate(e["candidate"].(webrtc.ICECandidateInit)); err != nil {
						t.Fatal(err)
					}
				case "state":
					if e["state"] == "connected" {
						break connected
					}
				}
			case <-timeout:
				t.Fatalf("no connection, restart=%t, sender=%s, viewer=%s", restart, p.pc.ConnectionState(), viewer.ConnectionState())
			}
		}
		if err = p.write([]byte{0, 0, 1, 0x65, 1, 2, 3}, time.Since(time.Unix(0, 0))); err != nil {
			t.Fatal(err)
		}
		select {
		case ok := <-got:
			if !ok {
				t.Fatal("unexpected H264 payload")
			}
		case <-timeout:
			t.Fatal("no SRTP packet")
		}
	}
}
