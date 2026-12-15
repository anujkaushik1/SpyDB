package postgres

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// The Monitor: a sample of the server's statistics (read-only), and Cancel
// / End session, which act only on the session that was shown.

// otherSession opens a connection of its own (another client), closed at the end.
func otherSession(t *testing.T, s *DBService) *pgx.Conn {
	t.Helper()
	conn, err := pgx.ConnectConfig(t.Context(), s.pool.Config().ConnConfig.Copy())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close(context.Background()) })
	return conn
}

func sessionWith(t *testing.T, s *DBService, part string) (Session, MonitorSample) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		sample, err := s.MonitorSample(t.Context(), MonitorRequest{})
		if err != nil {
			t.Fatal(err)
		}
		i := slices.IndexFunc(sample.Sessions, func(x Session) bool { return strings.Contains(x.Query, part) })
		if i >= 0 {
			return sample.Sessions[i], sample
		}
		if time.Now().After(deadline) {
			t.Fatalf("no session runs %q", part)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func TestMonitorSample(t *testing.T) {
	s := editFixture(t, `CREATE TABLE `+testSchema+`.mon (id int PRIMARY KEY, v text)`)
	first, err := s.MonitorSample(t.Context(), MonitorRequest{Statements: true, Tables: true})
	if err != nil {
		t.Fatal(err)
	}
	if first.At == 0 || first.Database == "" || first.Version == "" || first.MaxConnections == 0 || first.Connections < 1 || first.SizeBytes == nil || *first.SizeBytes <= 0 {
		t.Fatalf("sample: %+v", first)
	}
	// Work between two samples shows in the counters.
	exec(t, s, `INSERT INTO `+testSchema+`.mon SELECT g, 'x' FROM generate_series(1, 500) g`, `UPDATE `+testSchema+`.mon SET v = 'y' WHERE id <= 100`)
	// A session sends its statistics up to about a second after it goes idle: wait for them (10 s at most).
	var second MonitorSample
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		if second, err = s.MonitorSample(t.Context(), MonitorRequest{Tables: true}); err != nil {
			t.Fatal(err)
		}
		if second.RowsInserted-first.RowsInserted >= 500 && second.RowsUpdated-first.RowsUpdated >= 100 || time.Now().After(deadline) {
			break
		}
	}
	if second.At <= first.At || second.Commits <= first.Commits || second.RowsInserted-first.RowsInserted < 500 || second.RowsUpdated-first.RowsUpdated < 100 {
		t.Fatalf("counters didn't move: %+v → %+v", first, second)
	}
	i := slices.IndexFunc(second.Tables, func(x TableStat) bool { return x.Schema == testSchema && x.Name == "mon" })
	if i < 0 || second.Tables[i].Inserted < 500 || second.Tables[i].SizeBytes <= 0 {
		t.Fatalf("tables: %+v", second.Tables)
	}
	// The monitor's own connection isn't among the sessions.
	for _, x := range second.Sessions {
		if strings.Contains(x.Query, "pg_stat_activity") && strings.Contains(x.Query, "pg_blocking_pids") {
			t.Fatalf("its own session is listed: %+v", x)
		}
	}
	// pg_stat_statements: rows, or a note saying why not.
	if len(first.Statements) == 0 && first.StatementsNote == "" {
		t.Fatal("no statements and no note")
	}
	// Read only: a sample changes nothing.
	if got := table(t, s, `SELECT count(*) FROM `+testSchema+`.mon`); got[0] != "500" {
		t.Fatalf("rows: %v", got)
	}
}

func TestMonitorSessionsAndBlocks(t *testing.T) {
	s := editFixture(t, `CREATE TABLE `+testSchema+`.mon (id int PRIMARY KEY, v text)`, `INSERT INTO `+testSchema+`.mon VALUES (1, 'a')`)
	holder, waiter := otherSession(t, s), otherSession(t, s)
	if _, err := holder.Exec(t.Context(), "BEGIN"); err != nil {
		t.Fatal(err)
	}
	if _, err := holder.Exec(t.Context(), "UPDATE "+testSchema+".mon SET v = 'held' WHERE id = 1"); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := waiter.Exec(context.Background(), "UPDATE "+testSchema+".mon SET v = 'spydb waits' WHERE id = 1")
		done <- err
	}()
	w, sample := sessionWith(t, s, "spydb waits")
	if w.State != "active" || w.WaitType != "Lock" || len(w.BlockedBy) != 1 || w.BlockedBy[0] != int(holder.PgConn().PID()) || w.QueryS == nil || w.BackendStart == "" {
		t.Fatalf("waiting session: %+v", w)
	}
	if sample.WaitingOnLock < 1 || sample.IdleInTx < 1 || sample.Active < 1 || sample.LongestTxS <= 0 {
		t.Fatalf("counts: %+v", sample)
	}

	// A session shown earlier whose pid a new connection took: refused, nothing done.
	if err := s.EndSession(t.Context(), w.PID, "2001-01-01 00:00:00+00", false); err == nil || !strings.Contains(err.Error(), "has ended already") {
		t.Fatalf("wrong start: %v", err)
	}
	select {
	case err := <-done:
		t.Fatalf("the waiting statement ended: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	// Cancel: its statement stops; the session stays.
	if err := s.EndSession(t.Context(), w.PID, w.BackendStart, false); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "canceling statement") {
			t.Fatalf("cancel: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the statement wasn't cancelled")
	}
	if err := waiter.Ping(t.Context()); err != nil {
		t.Fatalf("cancel ended the session: %v", err)
	}
	// End session: the holder's connection is closed, and its transaction rolled back.
	h, _ := sessionWith(t, s, "SET v = 'held'")
	if err := s.EndSession(t.Context(), h.PID, h.BackendStart, true); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for holder.Ping(t.Context()) == nil {
		if time.Now().After(deadline) {
			t.Fatal("the session wasn't ended")
		}
		time.Sleep(100 * time.Millisecond)
	}
	if got := table(t, s, `SELECT v FROM `+testSchema+`.mon WHERE id = 1`); got[0] != "a" {
		t.Fatalf("the ended transaction's change stayed: %v", got)
	}
	// Never its own connection, and no pid at all: refused.
	if err := s.EndSession(t.Context(), 0, "x", true); err == nil {
		t.Fatal("pid 0 accepted")
	}
}

func TestMonitorStatements(t *testing.T) {
	s := editFixture(t)
	var has bool
	if err := s.pool.QueryRow(t.Context(), "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements')").Scan(&has); err != nil {
		t.Fatal(err)
	}
	sample, err := s.MonitorSample(t.Context(), MonitorRequest{Statements: true})
	if err != nil {
		t.Fatal(err)
	}
	if !has {
		if !strings.Contains(sample.StatementsNote, "CREATE EXTENSION pg_stat_statements") || len(sample.Statements) != 0 {
			t.Fatalf("without the extension: %q %d", sample.StatementsNote, len(sample.Statements))
		}
		t.Skip("pg_stat_statements isn't installed here: only the note is tested")
	}
	// A statement run 5 times shows, with its calls, its time and its rows.
	for i := 0; i < 5; i++ {
		exec(t, s, "SELECT count(*) AS spydb_monitor_probe FROM generate_series(1, 20000)")
	}
	if sample, err = s.MonitorSample(t.Context(), MonitorRequest{Statements: true}); err != nil {
		t.Fatal(err)
	}
	i := slices.IndexFunc(sample.Statements, func(x StatementStat) bool { return strings.Contains(x.Query, "spydb_monitor_probe") })
	if i < 0 {
		t.Fatalf("the probe isn't among %d statements (note %q)", len(sample.Statements), sample.StatementsNote)
	}
	for _, x := range sample.Statements {
		if strings.Contains(x.Query, "spydb monitor") {
			t.Fatalf("the Monitor's own read is listed: %s", x.Query)
		}
	}
	if st := sample.Statements[i]; st.Calls < 5 || st.TotalMs <= 0 || st.MeanMs <= 0 || st.Rows < 5 || st.ID == "" || st.User == "" {
		t.Fatalf("probe: %+v", st)
	}
}
