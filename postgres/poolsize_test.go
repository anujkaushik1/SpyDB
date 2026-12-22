package postgres

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// How many connections SpyDB holds, as Postgres counts them (pg_stat_activity),
// against SPYDB_TEST_DATABASE: one after Connect, never more than maxPoolConns
// while calls pile up, and one again after poolIdleTime (here 1.5 s, not a minute).
func TestPoolSize(t *testing.T) {
	idle, check := poolIdleTime, poolHealthCheck
	poolIdleTime, poolHealthCheck = 1500*time.Millisecond, 200*time.Millisecond
	t.Cleanup(func() { poolIdleTime, poolHealthCheck = idle, check })

	// The counter's own connection has another application_name, so it doesn't count itself.
	cfg := testDBConfig(t)
	observerCfg, err := pgx.ParseConfig(cfg.connString())
	if err != nil {
		t.Fatal(err)
	}
	observerCfg.RuntimeParams["application_name"] = "spydb-test-observer"
	observer, err := pgx.ConnectConfig(t.Context(), observerCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer observer.Close(context.Background())
	// Only the connections opened from now on: another SpyDB on this database
	// (the dev app) opened its own before.
	var since time.Time
	if err := observer.QueryRow(t.Context(), "SELECT now()").Scan(&since); err != nil {
		t.Fatal(err)
	}
	var observerMu sync.Mutex // a pgx.Conn runs one query at a time
	count := func() int {
		observerMu.Lock()
		defer observerMu.Unlock()
		var n int
		if err := observer.QueryRow(context.Background(), `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND application_name = $1 AND backend_start >= $2`, appName, since).Scan(&n); err != nil {
			t.Error(err)
		}
		return n
	}

	s := connectForTest(t)
	if n := count(); n != 1 {
		t.Fatalf("after Connect: %d connections; want 1 (the editor's)", n)
	}
	if got := s.pool.Stat().MaxConns(); got != maxPoolConns {
		t.Fatalf("the pool allows %d connections; want %d", got, maxPoolConns)
	}

	// Twelve calls at once, each 300 ms long, as tabs loading together: the
	// pool opens maxPoolConns-1 more and the other calls wait for one.
	var peak atomic.Int64
	stop := make(chan struct{})
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		for {
			select {
			case <-stop:
				return
			default:
			}
			if n := int64(count()); n > peak.Load() {
				peak.Store(n)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}()
	var wg sync.WaitGroup
	started := time.Now()
	for range 12 {
		wg.Go(func() {
			if _, err := s.pool.Exec(t.Context(), "SELECT pg_sleep(0.3)"); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	took := time.Since(started)
	close(stop)
	<-watched
	t.Logf("12 calls of 300 ms took %v; peak %d connections", took.Round(time.Millisecond), peak.Load())
	if peak.Load() != maxPoolConns {
		t.Errorf("peak %d connections during the calls; want %d (the editor's and %d shared)", peak.Load(), maxPoolConns, maxPoolConns-1)
	}
	if took < 1200*time.Millisecond { // 12 calls over 3 connections: 4 rounds
		t.Errorf("12 calls took %v; with %d shared connections they take at least 1.2 s", took, maxPoolConns-1)
	}

	// Idle: the shared connections close, the editor's stays.
	deadline := time.Now().Add(poolIdleTime + 5*poolHealthCheck + 2*time.Second)
	n := count()
	for n > 1 && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
		n = count()
	}
	if n != 1 {
		t.Fatalf("idle after the calls: %d connections; want 1 (the editor's)", n)
	}
	if res, err := runIn(t, s, "SELECT 1"); err != nil || res.Reconnected {
		t.Fatalf("the editor after the idle time: reconnected %v, %v; want its own connection, still open", res.Reconnected, err)
	}

	s.Disconnect()
	end := time.Now().Add(3 * time.Second)
	for n = count(); n > 0 && time.Now().Before(end); n = count() {
		time.Sleep(50 * time.Millisecond)
	}
	if n != 0 {
		t.Fatalf("after Disconnect: %d connections; want 0", n)
	}
}
