package main

// Production variant of the PoC's one-offer Pion process. No signaling
// listener: the authorized agent owns stdin and killing it closes the peer.
import (
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/logging"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
)

type emitFunc func(map[string]any)

const playoutDelayURI = "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay"

type peer struct {
	pc         *webrtc.PeerConnection
	mux        ice.UDPMux
	track      *webrtc.TrackLocalStaticRTP
	packetizer rtp.Packetizer
	emit       emitFunc
	keyFrame   atomic.Bool
	sender     *webrtc.RTPSender
	playoutID  uint8

	signals sync.Mutex
	offered bool
	pending []webrtc.ICECandidateInit
}

func openPeer(port int, publicIP string, emit emitFunc) (*peer, error) {
	var se webrtc.SettingEngine
	logger := logging.NewDefaultLoggerFactory()
	// Never log SDP, secrets or addresses (including on malformed input).
	logger.Writer = io.Discard
	se.LoggerFactory = logger
	se.SetLite(true)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	if publicIP != "" {
		ip := net.ParseIP(publicIP)
		if ip.To4() == nil || !ip.IsGlobalUnicast() {
			return nil, errors.New("invalid public IP")
		}
		se.SetNAT1To1IPs([]string{ip.String()}, webrtc.ICECandidateTypeHost)
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: port})
	if err != nil {
		return nil, err
	}
	p := &peer{mux: webrtc.NewICEUDPMux(logger.NewLogger("ice"), conn), emit: emit}
	ok := false
	defer func() {
		if !ok {
			p.close()
		}
	}()
	se.SetICEUDPMux(p.mux)
	me := &webrtc.MediaEngine{}
	if err := me.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: playoutDelayURI},
		webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverDirectionSendonly); err != nil {
		return nil, err
	}
	format := webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
		SDPFmtpLine:  "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
		RTCPFeedback: []webrtc.RTCPFeedback{{Type: "ccm", Parameter: "fir"}},
	}
	for _, codec := range []webrtc.RTPCodecParameters{
		{RTPCodecCapability: format, PayloadType: 96},
		{RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType: "video/rtx", ClockRate: 90000, SDPFmtpLine: "apt=96",
		}, PayloadType: 97},
	} {
		if err := me.RegisterCodec(codec, webrtc.RTPCodecTypeVideo); err != nil {
			return nil, err
		}
	}
	// Pion default interceptors handle RTCP SR/RR, NACK and retransmission.
	api := webrtc.NewAPI(webrtc.WithMediaEngine(me), webrtc.WithSettingEngine(se))
	p.pc, err = api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return nil, err
	}
	p.pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}
		p.signals.Lock()
		defer p.signals.Unlock()
		if p.offered {
			p.sendCandidate(c.ToJSON())
		} else {
			p.pending = append(p.pending, c.ToJSON())
		}
	})
	p.pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateConnected {
			p.keyFrame.Store(true)
		}
		emit(map[string]any{"event": "state", "state": state.String()})
	})
	p.track, err = webrtc.NewTrackLocalStaticRTP(format, "screen", "browser")
	if err != nil {
		return nil, err
	}
	p.packetizer = rtp.NewPacketizer(1170, 96, 0, &codecs.H264Payloader{}, rtp.NewRandomSequencer(), 90000)
	transceiver, err := p.pc.AddTransceiverFromTrack(p.track, webrtc.RTPTransceiverInit{
		Direction: webrtc.RTPTransceiverDirectionSendonly,
	})
	if err != nil {
		return nil, err
	}
	p.sender = transceiver.Sender()
	go p.readFeedback(p.sender)
	ok = true
	return p, nil
}

func (p *peer) sendCandidate(c webrtc.ICECandidateInit) {
	p.emit(map[string]any{"event": "candidate", "candidate": c})
}

func (p *peer) offer(restart bool) error {
	p.signals.Lock()
	p.offered = false
	p.signals.Unlock()
	offer, err := p.pc.CreateOffer(&webrtc.OfferOptions{ICERestart: restart})
	if err != nil {
		return err
	}
	if err = p.pc.SetLocalDescription(offer); err != nil {
		return err
	}
	p.signals.Lock()
	defer p.signals.Unlock()
	p.emit(map[string]any{"event": "offer", "sdp": offer.SDP})
	p.offered = true
	for _, c := range p.pending {
		p.sendCandidate(c)
	}
	p.pending = nil
	p.keyFrame.Store(true)
	return nil
}

func (p *peer) answer(sdp string) error {
	// Limit negotiation to our single screen. Strip candidates in SDP,
	// allowing only the separately validated trickled ones. With ICE Lite,
	// a NATed client's actual source is learned from authenticated checks.
	var clean strings.Builder
	media := 0
	for _, line := range strings.Split(sdp, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "m=") {
			if !strings.HasPrefix(line, "m=video ") {
				return errors.New("unexpected media")
			}
			media++
		}
		if line == "" || strings.HasPrefix(line, "a=candidate:") || line == "a=end-of-candidates" {
			continue
		}
		clean.WriteString(line + "\r\n")
	}
	if media != 1 {
		return errors.New("expected single screen")
	}
	if err := p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: clean.String()}); err != nil {
		return err
	}
	// Match the negotiated ID on every answer (including ICE restart).
	// A browser may omit this extension and still play the video normally.
	p.playoutID = 0
	for _, ext := range p.sender.GetParameters().HeaderExtensions {
		if ext.URI == playoutDelayURI && ext.ID > 0 && ext.ID < 15 {
			p.playoutID = uint8(ext.ID)
		}
	}
	return nil
}

func (p *peer) candidate(c webrtc.ICECandidateInit) error {
	if p.pc.RemoteDescription() == nil {
		return nil
	} // ICE Lite also learns peer-reflexive candidates
	fields := strings.Fields(c.Candidate)
	if len(fields) < 8 || !strings.EqualFold(fields[2], "udp") {
		return nil
	}
	ip := net.ParseIP(fields[4])
	if ip.To4() == nil || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return nil
	}
	return p.pc.AddICECandidate(c)
}

func (p *peer) readFeedback(sender *webrtc.RTPSender) {
	for {
		packets, _, err := sender.ReadRTCP()
		if err != nil {
			return
		}
		for _, pkt := range packets {
			switch pkt.(type) {
			case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
				p.keyFrame.Store(true)
			}
		}
	}
}

func (p *peer) write(au []byte, pts time.Duration) error {
	// Sample duration is variable on idle pages. Drive RTP from capture
	// time instead of the *previous* frame's duration to avoid playout lag.
	timestamp := uint32(pts.Microseconds() * 9 / 100)
	for _, packet := range p.packetizer.Packetize(au, 0) {
		packet.Timestamp += timestamp
		if p.playoutID != 0 {
			// A silent, interactive screen has no A/V sync requirement.
			// Request immediate presentation (min = max = 0 ms).
			if err := packet.SetExtension(p.playoutID, []byte{0, 0, 0}); err != nil {
				return err
			}
		}
		if err := p.track.WriteRTP(packet); err != nil {
			return err
		}
	}
	return nil
}

func (p *peer) close() {
	if p.pc != nil {
		_ = p.pc.Close()
	}
	if p.mux != nil {
		_ = p.mux.Close()
	}
}
