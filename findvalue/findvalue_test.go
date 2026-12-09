package findvalue

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestShapeOf(t *testing.T) {
	for value, want := range map[string]Shape{
		"ABCDE1234F":                           Text,
		"8f14e45f-ceea-467f-a0e6-2c9b5c1a3f11": UUID,
		"8F14E45F-CEEA-467F-A0E6-2C9B5C1A3F11": UUID,
		"8f14e45fceea467fa0e62c9b5c1a3f11":     Text, // no hyphens: not the uuid form
		"42":                                   Integer,
		"-42":                                  Integer,
		"+7":                                   Integer,
		"007":                                  Integer,
		"3.14":                                 Decimal,
		"-.5":                                  Decimal,
		"1e5":                                  Decimal,
		"2.5E-3":                               Decimal,
		"1.2.3":                                Text,
		"12 34":                                Text,
		"0x1F":                                 Text,
		"":                                     Text,
	} {
		if got := ShapeOf(value); got != want {
			t.Errorf("ShapeOf(%q) = %v; want %v", value, got, want)
		}
	}
	if !HexPart("ceea-467f") || !HexPart("ABC") || HexPart("ABCDX") || HexPart("12 3") {
		t.Error("HexPart")
	}
	if Clean("  ABCDE1234F\t\n") != "ABCDE1234F" {
		t.Error("Clean")
	}
}

func TestLimits(t *testing.T) {
	rows, timeout := Limits(0, 0)
	if rows != DefaultRowLimit || timeout != DefaultTimeout {
		t.Errorf("defaults: %d, %v", rows, timeout)
	}
	rows, timeout = Limits(10, 250)
	if rows != 10 || timeout != 250*time.Millisecond {
		t.Errorf("given: %d, %v", rows, timeout)
	}
	if _, timeout = Limits(0, 10_000_000); timeout != MaxTimeout {
		t.Errorf("a huge time limit is capped: %v", timeout)
	}
}

func TestContains(t *testing.T) {
	if got := Contains(`50%_a\b`); got != `%50\%\_a\\b%` {
		t.Errorf("Contains: %s", got)
	}
}

// Never more than Parallel at once, and a waiting Take ends with its context.
func TestSlots(t *testing.T) {
	var slots Slots
	var running, most atomic.Int32
	var wg sync.WaitGroup
	for range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			release, err := slots.Take(context.Background())
			if err != nil {
				t.Error(err)
				return
			}
			defer release()
			n := running.Add(1)
			for {
				m := most.Load()
				if n <= m || most.CompareAndSwap(m, n) {
					break
				}
			}
			time.Sleep(20 * time.Millisecond)
			running.Add(-1)
		}()
	}
	wg.Wait()
	if most.Load() != Parallel {
		t.Errorf("at most %d ran at once; want %d", most.Load(), Parallel)
	}

	var held []func()
	for range Parallel {
		release, _ := slots.Take(context.Background())
		held = append(held, release)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := slots.Take(ctx); err == nil {
		t.Error("a full set of slots should make Take wait until its context ends")
	}
	for _, release := range held {
		release()
	}
}
