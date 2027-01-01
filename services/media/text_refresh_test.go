package main

import (
	"testing"
	"time"
)

func TestTextRefreshAfterMotion(t *testing.T) {
	var r textRefresh
	at := time.Now()
	const ms = time.Millisecond
	for i := range 40 {
		at = at.Add(60 * ms)
		r.sent(at, true, false)
		safety := at.Add(450 * ms)
		if i < 2 && r.deadline(safety) != safety {
			t.Fatal("short change started a burst")
		}
		if r.deadline(safety).Before(at.Add(120 * ms)) {
			t.Fatal("refresh competes with continuous movement")
		}
	}
	input := at.Add(55 * ms)
	if r.deadline(input) != input {
		t.Fatal("refresh postponed user input")
	}
	for _, delay := range []time.Duration{120 * ms, 240 * ms} {
		due := r.deadline(at.Add(450 * ms))
		if due != at.Add(delay) {
			t.Fatalf("unexpected refresh at %s", due.Sub(at))
		}
		r.sent(due, false, false)
	}
	if r.left != 0 {
		t.Fatal("more than two refreshes")
	}
}

func TestTextRefreshIdleIDRAndSafetyFrames(t *testing.T) {
	var r textRefresh
	at := time.Now()
	r.sent(at, false, true)
	for range 2 {
		due := r.deadline(at.Add(450 * time.Millisecond))
		if due.Sub(at) != 120*time.Millisecond {
			t.Fatal("missing refinement after idle IDR")
		}
		at = due
		r.sent(at, false, true) // periodic IDR during refinement must not rearm
	}
	for range 10 {
		at = at.Add(450 * time.Millisecond)
		if r.deadline(at) != at {
			t.Fatal("safety frames started a refresh loop")
		}
		r.sent(at, false, false)
	}
}
