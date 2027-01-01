package main

import (
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Inspect only this test process's own segments inside its private IPC
// namespace. Linux exposes mode in octal, including SHM_DEST after IPC_RMID.
func checkMappings(t *testing.T, size int) {
	t.Helper()
	rows, err := os.ReadFile("/proc/sysvipc/shm")
	if err != nil {
		t.Fatal(err)
	}
	found := 0
	for _, line := range strings.Split(string(rows), "\n") {
		f := strings.Fields(line)
		if len(f) < 7 || f[4] != strconv.Itoa(os.Getpid()) {
			continue
		}
		mode, err := strconv.ParseUint(f[2], 8, 32)
		if err != nil || mode&01777 != 01600 || f[3] != strconv.Itoa(size) || f[6] != "2" {
			t.Fatalf("unexpected mapping mode/size/attachments: %s %s %s", f[2], f[3], f[6])
		}
		found++
	}
	if (size == 0 && found != 0) || (size > 0 && found != 1) {
		t.Fatalf("found %d mappings for buffer size %d", found, size)
	}
}

// Set TEST_XSHM=true with an enabled Xvfb or false with -extension MIT-SHM
// to assert the intended path. Exercise both flag states with the same XID.
func TestCaptureSharedImage(t *testing.T) {
	pid, g := testSource(t)
	want := os.Getenv("TEST_XSHM")
	var e encoder
	defer e.close()
	for _, enabled := range []bool{false, true} {
		t.Setenv("WEBRTC_XSHM", strconv.FormatBool(enabled))
		for _, crop := range []geometry{g, {g.Left, g.Top, g.Width - 1, g.Height - 1, g.WindowWidth, g.WindowHeight}} {
			var a adaptive
			cfg := a.profile("balanced", crop)
			if err := e.open(pid, crop, cfg); err != nil {
				t.Fatal(err)
			}
			var count int
			var read time.Duration
			for i := range 12 {
				f := e.grab(i == 0, true, time.Duration(i)*time.Second/time.Duration(cfg.fps))
				f.release()
				if f.err != nil || f.n == 0 {
					t.Fatalf("frame %d: %v", i, f.err)
				}
				count += f.times.xshm
				if i != 0 {
					read += f.times.read
				}
			}
			t.Logf("%dx%d requested=%t shared=%d/12 mean read=%s", crop.Width, crop.Height, enabled, count, read/11)
			if (!enabled || want == "false") && count != 0 {
				t.Fatal("unexpected shared frame")
			}
			if enabled && want == "true" && count == 0 {
				t.Fatal("expected actual XShmGetImage")
			}
			if count > 0 {
				checkMappings(t, crop.Width*crop.Height*4)
			} else {
				checkMappings(t, 0)
			}
		}
		e.close()
		checkMappings(t, 0)
	}
}
