package main

import (
	"testing"
	"time"
)

func TestLoadOnOtherSlotsDoesNotKeepTextDownscaled(t *testing.T) {
	t.Setenv("WEBRTC_ADAPTIVE_QUALITY", "true")
	now := time.Now()
	var a adaptive
	for i := range 20 {
		a.update(now.Add(time.Duration(i)*2*time.Second), measurements{host: 99, fps: 15, encodeMs: 21}, network{})
	}
	if a.level != 1 {
		t.Fatalf("healthy encoder under shared CPU load: level %d", a.level)
	}
	a = adaptive{level: 3, since: now}
	for i := range 5 {
		a.update(now.Add(time.Duration(i)*2*time.Second), measurements{host: 96, fps: 2, encodeMs: 21}, network{})
	}
	if a.level != 1 {
		t.Fatalf("did not recover native text while reading: level %d", a.level)
	}
}

func TestLongStableRouteDoesNotForceLowQuality(t *testing.T) {
	t.Setenv("WEBRTC_ADAPTIVE_QUALITY", "true")
	now := time.Now()
	for _, level := range []int{0, 1, 3} {
		a := adaptive{level: level}
		for i := range 24 {
			a.update(now.Add(time.Duration(i)*2*time.Second),
				measurements{fps: 15, kbps: 1250}, network{FPS: 15, BitrateKbps: 1250, RttMs: 325, JitterMs: 55})
		}
		if a.level != 0 {
			t.Fatalf("stable delivery but level %d after starting at %d", a.level, level)
		}
	}
}

func TestAdaptiveDecisionAndTargetReportedOnce(t *testing.T) {
	t.Setenv("WEBRTC_ADAPTIVE_QUALITY", "true")
	t.Setenv("WEBRTC_DEFAULT_FPS", "18")
	t.Setenv("WEBRTC_MAX_FPS", "30")
	t.Setenv("WEBRTC_DEFAULT_BITRATE_KBPS", "1800")
	t.Setenv("WEBRTC_MAX_BITRATE_KBPS", "3000")
	g := geometry{Width: 1600, Height: 900}
	now := time.Now()
	for _, tc := range []struct {
		reason string
		m      measurements
		n      network
	}{
		{"host_cpu", measurements{host: 98}, network{}},
		{"steal", measurements{steal: 9}, network{}},
		{"memory", measurements{pressure: 2}, network{}},
		{"throttle", measurements{host: 99, throttle: 70, drops: 3}, network{}},
		{"encoder", measurements{host: 99, encodeMs: 60}, network{}},
		{"deadlines", measurements{drops: 8}, network{}},
		{"packet_loss", measurements{fps: 15}, network{LossPct: 4}},
		{"delivery", measurements{fps: 15, kbps: 1000}, network{FPS: 8, BitrateKbps: 650}},
		{"network_delay", measurements{fps: 15, kbps: 1000}, network{FPS: 8, BitrateKbps: 650, JitterMs: 60}},
	} {
		t.Run(tc.reason, func(t *testing.T) {
			var a adaptive
			a.update(now, tc.m, tc.n)
			if a.level != 0 {
				t.Fatal("adapted after one sample")
			}
			var delivered deliveredProfile
			encoding := a
			a.update(now.Add(2*time.Second), tc.m, tc.n)
			// The old frame completes after the decision. A pause follows.
			delivered.sent(encoding.profile("balanced", g), encoding)
			for range 2 {
				event := delivered.event(measurements{})
				if event["level"] != 0 || event["targetFps"] != 18 || event["transition"] != nil {
					t.Fatalf("premature transition %+v", event)
				}
			}
			delivered.sent(a.profile("balanced", g), a)
			event := delivered.event(tc.m)
			if event["transition"] != tc.reason || event["level"] != 1 || event["targetFps"] != 15 || event["targetKbps"] != 1476 {
				t.Fatalf("bad transition %+v", event)
			}
			delivered.sent(a.profile("balanced", g), a)
			event = delivered.event(tc.m)
			if _, duplicate := event["transition"]; duplicate {
				t.Fatal("transition reported twice")
			}
		})
	}
}

func TestDeliveryWaitCountsOnlyCompletedFramesBehindCommands(t *testing.T) {
	now := time.Now()
	s := deliveryStats{commandsThrough: now}
	check := func(depth int, age float64) {
		t.Helper()
		event := map[string]any{}
		s.sample(event)
		if event["queueDepth"] != depth || event["queueAgeMs"] != age {
			t.Fatalf("unexpected queue stats %+v", event)
		}
	}
	s.sent(frameResult{})
	s.sent(frameResult{n: 1, completed: now.Add(time.Millisecond)})
	check(0, 0)
	s.sent(frameResult{n: 1, completed: now.Add(-3 * time.Millisecond)})
	s.sent(frameResult{n: 1, completed: now.Add(-time.Millisecond)})
	check(1, 3)
	check(0, 0)
}

func TestSustainedLocalMissesAndQuietRecovery(t *testing.T) {
	t.Setenv("WEBRTC_ADAPTIVE_QUALITY", "true")
	t.Setenv("WEBRTC_DEFAULT_FPS", "18")
	t.Setenv("WEBRTC_MAX_FPS", "30")
	now := time.Now()
	g := geometry{Width: 1600, Height: 900}
	var a adaptive
	for i := range 10 {
		a.update(now.Add(time.Duration(i)*2*time.Second), measurements{host: 99, fps: 10, drops: 8}, network{})
		profile := a.profile("balanced", g)
		switch i {
		case 1:
			if profile.width != 1600 || profile.fps != 15 {
				t.Fatalf("first lower FPS: %+v", profile)
			}
		case 5:
			if profile.width != 1280 || profile.height != 720 || profile.fps != 15 {
				t.Fatalf("expected 720p: %+v", profile)
			}
		case 9:
			if profile.width != 960 || profile.height != 540 || profile.fps != 12 {
				t.Fatalf("expected last resort: %+v", profile)
			}
		}
	}
	for i := 10; i <= 13; i++ {
		a.update(now.Add(time.Duration(i)*2*time.Second), measurements{fps: 2}, network{})
	}
	if a.level != 1 || a.transition != "quiet" {
		t.Fatalf("quiet recovery: %+v", a)
	}
	for i := 14; i <= 21; i++ {
		a.update(now.Add(time.Duration(i)*2*time.Second), measurements{fps: 15}, network{})
	}
	if a.level != 0 || a.transition != "recovered" {
		t.Fatalf("active recovery: %+v", a)
	}
}

func TestNearBudgetDoesNotDownscaleNativeText(t *testing.T) {
	t.Setenv("WEBRTC_ADAPTIVE_QUALITY", "true")
	a := adaptive{level: 1}
	now := time.Now()
	// A frame a millisecond over its deadline increments the miss counter
	// even when actual throughput is above the next profile's target.
	for i := range 12 {
		a.update(now.Add(time.Duration(i)*2*time.Second),
			measurements{host: 99, fps: 16.9, captureMs: 7, encodeMs: 33, drops: 7}, network{})
	}
	if a.level != 1 {
		t.Fatalf("healthy 720p throughput needlessly downscaled: %d", a.level)
	}
	for i := range 5 {
		a.update(now.Add(time.Duration(i+12)*2*time.Second),
			measurements{fps: 16.9}, network{LossPct: 4})
	}
	if a.level < 2 {
		t.Fatal("throughput should not mask packet loss")
	}
}

func TestBusyHostWithSustainedDelivery(t *testing.T) {
	t.Setenv("WEBRTC_ADAPTIVE_QUALITY", "true")
	a := adaptive{}
	now := time.Now()
	for i := range 12 {
		m := measurements{host: 99, fps: 16.5, encodeMs: 36, captureMs: 8, drops: 9}
		if i < 2 {
			m = measurements{host: 99, fps: 2, encodeMs: 20}
		}
		a.update(now.Add(time.Duration(i)*2*time.Second), m, network{})
	}
	if a.level != 0 {
		t.Fatal("idle or sustained delivery should not shed FPS on host CPU alone")
	}
	for i := range 2 {
		a.update(now.Add(time.Duration(i+12)*2*time.Second),
			measurements{host: 99, fps: 16.5, throttle: 75, drops: 9}, network{})
	}
	if a.level != 1 || a.transition != "throttle" {
		t.Fatal("local CPU pressure was masked")
	}
}
