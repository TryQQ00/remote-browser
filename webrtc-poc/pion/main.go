// Pion comparison sidecar for the isolated WebRTC PoC.
//
// It speaks the same line-oriented JSON protocol as webrtc_sender.py so the
// signalling harness can spawn either implementation. Pion handles ICE, DTLS
// and SRTP; Pion/mediadevices handles encoding and RTP packetisation. The only
// custom native code here is an X11 window-capture driver (see
// x11window_linux.go), because mediadevices' bundled screen driver can only
// capture the X root window.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pion/mediadevices"
	"github.com/pion/mediadevices/pkg/codec/openh264"
	"github.com/pion/mediadevices/pkg/codec/vpx"
	mdDriver "github.com/pion/mediadevices/pkg/driver"
	"github.com/pion/mediadevices/pkg/prop"
	"github.com/pion/webrtc/v4"
)

type startCommand struct {
	Cmd                string   `json:"cmd"`
	XID                int      `json:"xid"`
	Codec              string   `json:"codec"`
	Encoder            string   `json:"encoder"`
	Width              int      `json:"width"`
	Height             int      `json:"height"`
	FPS                int      `json:"fps"`
	BitrateKbps        int      `json:"bitrate_kbps"`
	Capture            string   `json:"capture"`
	UseDamage          bool     `json:"use_damage"`
	ICETransportPolicy string   `json:"ice_transport_policy"`
	StunServer         string   `json:"stun_server"`
	TurnServers        []string `json:"turn_servers"`
}

type remoteAnswerCommand struct {
	Cmd string `json:"cmd"`
	SDP string `json:"sdp"`
}

type remoteCandidateCommand struct {
	Cmd           string `json:"cmd"`
	Candidate     string `json:"candidate"`
	SDPMLineIndex int    `json:"sdp_mline_index"`
}

type commandEnvelope struct {
	Cmd string `json:"cmd"`
}

type sidecar struct {
	mu       sync.Mutex
	pc       *webrtc.PeerConnection
	stream   mediadevices.MediaStream
	offerSDP string

	remoteSet    bool
	remoteQueue  []webrtc.ICECandidateInit
	stopping     bool
	startedAt    time.Time
}

func emit(payload map[string]any) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[pion-sender] marshal error: %v\n", err)
		return
	}
	os.Stdout.Write(append(encoded, '\n'))
}

func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "[pion-sender] "+format+"\n", args...)
}

func envInt(name string, fallback int) int {
	value := os.Getenv(name)
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil {
		return fallback
	}
	return parsed
}

func buildCodecSelector(codec, encoder string, fps, bitrateKbps int) (*mediadevices.CodecSelector, string, error) {
	keyFrameInterval := fps
	if keyFrameInterval < 1 {
		keyFrameInterval = 15
	}
	switch codec {
	case "h264":
		params, err := openh264.NewParams()
		if err != nil {
			return nil, "", err
		}
		params.BitRate = bitrateKbps * 1000
		params.KeyFrameInterval = keyFrameInterval
		params.IntraPeriod = uint(keyFrameInterval)
		params.UsageType = openh264.ScreenContentRealTime
		params.RCMode = openh264.RCBitrateMode
		params.EnableFrameSkip = true
		params.MultipleThreadIdc = 1
		params.SliceNum = 1
		params.MaxNalSize = 0
		return mediadevices.NewCodecSelector(mediadevices.WithVideoEncoders(&params)), "openh264", nil
	case "vp8":
		params, err := vpx.NewVP8Params()
		if err != nil {
			return nil, "", err
		}
		params.BitRate = bitrateKbps * 1000
		params.KeyFrameInterval = keyFrameInterval
		params.CPUUsed = 8
		params.Deadline = time.Microsecond
		params.RateControlEndUsage = vpx.RateControlCBR
		params.LagInFrames = 0
		params.ErrorResilient = vpx.ErrorResilientDefault
		return mediadevices.NewCodecSelector(mediadevices.WithVideoEncoders(&params)), "vpx", nil
	default:
		return nil, "", fmt.Errorf("unsupported codec %q", codec)
	}
}

// iceServersFromCommand converts GStreamer-style turn:// URLs to Pion ICE servers.
func iceServersFromCommand(command startCommand) ([]webrtc.ICEServer, error) {
	var servers []webrtc.ICEServer
	if command.StunServer != "" {
		stunURL := command.StunServer
		if strings.HasPrefix(stunURL, "stun://") {
			stunURL = "stun:" + strings.TrimPrefix(stunURL, "stun://")
		}
		servers = append(servers, webrtc.ICEServer{URLs: []string{stunURL}})
	}
	var turnURLs []string
	var username, credential string
	for _, raw := range command.TurnServers {
		parsed, err := url.Parse(raw)
		if err != nil {
			return nil, fmt.Errorf("invalid TURN URL %q: %w", raw, err)
		}
		scheme := parsed.Scheme
		if scheme != "turn" && scheme != "turns" {
			return nil, fmt.Errorf("unsupported TURN scheme %q", scheme)
		}
		// GStreamer uses user:password@host; Pion wants the user/password in
		// ICEServer fields and a URL without userinfo.
		if parsed.User != nil {
			username = parsed.User.Username()
			credential, _ = parsed.User.Password()
		}
		host := parsed.Host
		query := parsed.RawQuery
		u := fmt.Sprintf("%s:%s", scheme, host)
		if query != "" {
			u += "?" + query
		}
		turnURLs = append(turnURLs, u)
	}
	if len(turnURLs) > 0 {
		servers = append(servers, webrtc.ICEServer{
			URLs:       turnURLs,
			Username:   username,
			Credential: credential,
		})
	}
	return servers, nil
}

func (s *sidecar) OnState() {
	s.mu.Lock()
	pc := s.pc
	s.mu.Unlock()
	if pc == nil {
		return
	}
	emit(map[string]any{
		"event":                "state",
		"connection_state":     pc.ConnectionState().String(),
		"ice_connection_state": pc.ICEConnectionState().String(),
	})
}

func (s *sidecar) start(command startCommand) error {
	width, height, fps := command.Width, command.Height, command.FPS
	if width <= 0 {
		width = 1280
	}
	if height <= 0 {
		height = 800
	}
	if fps <= 0 {
		fps = 15
	}
	bitrate := command.BitrateKbps
	if bitrate <= 0 {
		bitrate = 1500
	}
	codec := command.Codec
	if codec == "" {
		codec = "h264"
	}
	capture := command.Capture
	if capture == "" {
		capture = "window"
	}

	xid := uint32(command.XID)
	if xid == 0 {
		xid = uint32(envInt("POC_XID", 0))
	}
	if capture == "root" {
		xid = 0
	}
	if xid == 0 && capture == "window" {
		return errors.New("window capture requested but no Chrome XID is available")
	}

	codecSelector, encoderName, err := buildCodecSelector(codec, command.Encoder, fps, bitrate)
	if err != nil {
		return err
	}
	driver := newX11Window(xid, "Chrome window", width, height, float32(fps))
	if err := mediadevices.RegisterDriverAdapter(driver, mdDriver.Info{
		Label:      "X11 window (Chrome)",
		DeviceType: mdDriver.Screen,
		Priority:   mdDriver.PriorityHigh,
	}); err != nil {
		return fmt.Errorf("register X11 window driver: %w", err)
	}

	mediaEngine := &webrtc.MediaEngine{}
	codecSelector.Populate(mediaEngine)
	iceServers, err := iceServersFromCommand(command)
	if err != nil {
		return err
	}
	api := webrtc.NewAPI(webrtc.WithMediaEngine(mediaEngine))
	pc, err := api.NewPeerConnection(webrtc.Configuration{ICEServers: iceServers})
	if err != nil {
		return fmt.Errorf("NewPeerConnection: %w", err)
	}
	s.pc = pc
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		logf("connection state: %s", state.String())
		s.OnState()
	})
	pc.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		logf("ice connection state: %s", state.String())
		s.OnState()
	})

	stream, err := mediadevices.GetDisplayMedia(mediadevices.MediaStreamConstraints{
		Video: func(c *mediadevices.MediaTrackConstraints) {
			c.Width = prop.Int(width)
			c.Height = prop.Int(height)
			c.FrameRate = prop.Float(float32(fps))
		},
		Codec: codecSelector,
	})
	if err != nil {
		return fmt.Errorf("GetDisplayMedia: %w", err)
	}
	s.stream = stream
	track := stream.GetVideoTracks()[0]
	if track == nil {
		return errors.New("no video track produced")
	}
	if _, err := pc.AddTransceiverFromTrack(track, webrtc.RTPTransceiverInit{
		Direction: webrtc.RTPTransceiverDirectionSendonly,
	}); err != nil {
		return fmt.Errorf("AddTransceiverFromTrack: %w", err)
	}

	s.startedAt = time.Now()
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		return fmt.Errorf("CreateOffer: %w", err)
	}
	gatherComplete := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(offer); err != nil {
		return fmt.Errorf("SetLocalDescription: %w", err)
	}
	select {
	case <-gatherComplete:
	case <-time.After(6 * time.Second):
		logf("ICE gathering timed out; sending current local description")
	}
	local := pc.LocalDescription()
	if local == nil {
		return errors.New("local description is nil after gathering")
	}
	s.mu.Lock()
	s.offerSDP = local.SDP
	s.mu.Unlock()

	emit(map[string]any{
		"event":   "starting",
		"codec":   codec,
		"encoder": encoderName,
		"xid":     xid,
		"capture": capture,
		"width":   width,
		"height":  height,
		"fps":     fps,
		"impl":    "pion",
	})
	emit(map[string]any{"event": "offer", "sdp": local.SDP})
	emit(map[string]any{"event": "ready", "xid": xid, "capture": capture, "impl": "pion"})
	logf("offer created (%d bytes) codec=%s encoder=%s xid=%d capture=%s", len(local.SDP), codec, encoderName, xid, capture)
	return nil
}

func (s *sidecar) handleAnswer(sdp string) error {
	s.mu.Lock()
	pc := s.pc
	s.mu.Unlock()
	if pc == nil {
		return errors.New("answer before start")
	}
	if strings.TrimSpace(sdp) == "" {
		return errors.New("empty answer SDP")
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}); err != nil {
		return fmt.Errorf("SetRemoteDescription: %w", err)
	}
	s.mu.Lock()
	s.remoteSet = true
	queued := s.remoteQueue
	s.remoteQueue = nil
	s.mu.Unlock()
	for _, candidate := range queued {
		if err := pc.AddICECandidate(candidate); err != nil {
			logf("queued AddICECandidate failed: %v", err)
		}
	}
	if len(queued) > 0 {
		logf("flushed %d queued remote candidates", len(queued))
	}
	return nil
}

func (s *sidecar) handleCandidate(candidate string, mlineIndex int) error {
	if strings.TrimSpace(candidate) == "" {
		return nil
	}
	s.mu.Lock()
	pc := s.pc
	remoteSet := s.remoteSet
	s.mu.Unlock()
	if pc == nil {
		return errors.New("candidate before start")
	}
	index := uint16(mlineIndex)
	init := webrtc.ICECandidateInit{Candidate: candidate, SDPMLineIndex: &index}
	if !remoteSet {
		s.mu.Lock()
		s.remoteQueue = append(s.remoteQueue, init)
		s.mu.Unlock()
		return nil
	}
	if err := pc.AddICECandidate(init); err != nil {
		return fmt.Errorf("AddICECandidate: %w", err)
	}
	return nil
}

func (s *sidecar) handleCommand(raw []byte) error {
	var envelope commandEnvelope
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return fmt.Errorf("invalid json: %w", err)
	}
	switch envelope.Cmd {
	case "start":
		var command startCommand
		if err := json.Unmarshal(raw, &command); err != nil {
			return fmt.Errorf("invalid start command: %w", err)
		}
		return s.start(command)
	case "remote_answer":
		var command remoteAnswerCommand
		if err := json.Unmarshal(raw, &command); err != nil {
			return fmt.Errorf("invalid remote_answer: %w", err)
		}
		return s.handleAnswer(command.SDP)
	case "remote_candidate":
		var command remoteCandidateCommand
		if err := json.Unmarshal(raw, &command); err != nil {
			return fmt.Errorf("invalid remote_candidate: %w", err)
		}
		return s.handleCandidate(command.Candidate, command.SDPMLineIndex)
	case "stop":
		s.stop()
		return nil
	default:
		return fmt.Errorf("unknown command %q", envelope.Cmd)
	}
}

func (s *sidecar) stop() {
	s.mu.Lock()
	if s.stopping {
		s.mu.Unlock()
		return
	}
	s.stopping = true
	pc := s.pc
	stream := s.stream
	s.pc = nil
	s.stream = nil
	s.mu.Unlock()
	if stream != nil {
		for _, track := range stream.GetVideoTracks() {
			if closer, ok := track.(interface{ Close() error }); ok {
				if err := closer.Close(); err != nil {
					logf("close track: %v", err)
				}
			}
		}
	}
	if pc != nil {
		if err := pc.Close(); err != nil {
			logf("close peer connection: %v", err)
		}
	}
	emit(map[string]any{"event": "stopped"})
	time.Sleep(50 * time.Millisecond)
	os.Exit(0)
}

func main() {
	fail := func(err error) {
		logf("error: %v", err)
		emit(map[string]any{"event": "error", "message": err.Error()})
	}
	var s sidecar
	reader := bufio.NewReader(os.Stdin)
	for {
		line, readErr := reader.ReadBytes('\n')
		if len(strings.TrimSpace(string(line))) > 0 {
			if err := s.handleCommand(line); err != nil {
				fail(err)
			}
		}
		if readErr != nil {
			if readErr != io.EOF {
				fail(readErr)
			}
			s.stop()
			return
		}
	}
}
