package main

// Loopback-only experiment, independent of the production peer and adaptive
// encoder. Uses the public APIs in Pion webrtc v4.2.30 (bandwidth-estimation-
// from-disk) and interceptor v0.1.53, plus the passive NoOpPacer approach
// in Neko 8b1cebb6 server/internal/webrtc/manager.go. No code copied.
import (
	"encoding/binary"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/cc"
	"github.com/pion/interceptor/pkg/gcc"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

func TestPassiveTWCC(t *testing.T) {
	const uri = "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01"
	const initialBps = 1800 * 1000
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	var se webrtc.SettingEngine
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	se.SetIncludeLoopbackCandidate(true)
	se.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })

	me := &webrtc.MediaEngine{}
	must(me.RegisterDefaultCodecs())
	registry := &interceptor.Registry{}
	factory, err := cc.NewInterceptor(func() (cc.BandwidthEstimator, error) {
		return gcc.NewSendSideBWE(gcc.SendSideBWEPacer(gcc.NewNoOpPacer()),
			gcc.SendSideBWEInitialBitrate(initialBps))
	})
	must(err)
	var estimate cc.BandwidthEstimator
	factory.OnNewPeerConnection(func(_ string, bwe cc.BandwidthEstimator) { estimate = bwe })
	registry.Add(factory)
	must(webrtc.ConfigureTWCCHeaderExtensionSender(me, registry))
	must(webrtc.RegisterDefaultInterceptors(me, registry))
	tx, err := webrtc.NewAPI(webrtc.WithMediaEngine(me), webrtc.WithInterceptorRegistry(registry),
		webrtc.WithSettingEngine(se)).NewPeerConnection(webrtc.Configuration{})
	must(err)
	defer tx.Close()
	if estimate == nil || estimate.GetTargetBitrate() != initialBps {
		t.Fatal("estimator not initialized in bits/sec")
	}
	rx, err := webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(webrtc.Configuration{})
	must(err)
	defer rx.Close()
	track, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
		SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
	}, "screen", "fixture")
	must(err)
	transceiver, err := tx.AddTransceiverFromTrack(track, webrtc.RTPTransceiverInit{
		Direction: webrtc.RTPTransceiverDirectionSendonly,
	})
	must(err)
	sender := transceiver.Sender()
	start := time.Now()
	var tagged, reports, maxAgeUs atomic.Int64
	rx.OnTrack(func(remote *webrtc.TrackRemote, receiver *webrtc.RTPReceiver) {
		var extension uint8
		for _, ext := range receiver.GetParameters().HeaderExtensions {
			if ext.URI == uri {
				extension = uint8(ext.ID)
			}
		}
		if extension == 0 || remote.Codec().MimeType != webrtc.MimeTypeH264 {
			return
		}
		var last uint16
		for {
			packet, _, err := remote.ReadRTP()
			if err != nil {
				return
			}
			raw := packet.GetExtension(extension)
			if len(raw) != 2 || len(packet.Payload) < 9 {
				continue
			}
			seq := binary.BigEndian.Uint16(raw)
			if tagged.Load() == 0 || seq != last {
				tagged.Add(1)
				last = seq
			}
			sent := time.Duration(binary.BigEndian.Uint64(packet.Payload[1:9]))
			maxAgeUs.Store(max(maxAgeUs.Load(), (time.Since(start) - sent).Microseconds()))
		}
	})
	go func() {
		for {
			packets, _, err := sender.ReadRTCP()
			if err != nil {
				return
			}
			for _, packet := range packets {
				if fb, ok := packet.(*rtcp.TransportLayerCC); ok && fb.PacketStatusCount > 0 {
					reports.Add(1)
				}
			}
		}
	}()

	timeout := time.After(8 * time.Second)
	signal := func(src, dst *webrtc.PeerConnection, description webrtc.SessionDescription) {
		t.Helper()
		gathered := webrtc.GatheringCompletePromise(src)
		must(src.SetLocalDescription(description))
		select {
		case <-gathered:
			must(dst.SetRemoteDescription(*src.LocalDescription()))
		case <-timeout:
			t.Fatal("loopback gathering timeout")
		}
	}
	offer, err := tx.CreateOffer(nil)
	must(err)
	signal(tx, rx, offer)
	answer, err := rx.CreateAnswer(nil)
	must(err)
	signal(rx, tx, answer)

	// Synthetic NAL payloads exercise SRTP and feedback, not decoding. Age
	// uses one monotonic clock and includes local scheduling and SRTP.
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	var seq uint16
	for {
		select {
		case <-timeout:
			t.Fatalf("no TWCC progress: state=%s tagged=%d reports=%d", tx.ConnectionState(), tagged.Load(), reports.Load())
		case <-tick.C:
			if tx.ConnectionState() != webrtc.PeerConnectionStateConnected {
				continue
			}
			seq++
			payload := make([]byte, 900)
			payload[0] = 0x65
			binary.BigEndian.PutUint64(payload[1:], uint64(time.Since(start)))
			must(track.WriteRTP(&rtp.Packet{Header: rtp.Header{
				Version: 2, SequenceNumber: seq, Timestamp: uint32(seq) * 1800, Marker: true,
			}, Payload: payload}))
			delayBps, _ := estimate.GetStats()["delayTargetBitrate"].(int)
			if tagged.Load() >= 20 && reports.Load() >= 2 && delayBps > 0 && estimate.GetTargetBitrate() > 0 {
				t.Logf("tagged=%d reports=%d initialBps=%d targetBps=%d delayBps=%d maxLocalAgeUs=%d",
					tagged.Load(), reports.Load(), initialBps, estimate.GetTargetBitrate(), delayBps, maxAgeUs.Load())
				return
			}
		}
	}
}
