package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// RowCount is how many rows a table has, for the check before a dangerous
// query ("This changes all 2,40,000 rows"). Exact: counted; else Postgres's
// estimate (a table too big to count in a few seconds).
type RowCount struct {
	Name   string `json:"name"`   // as asked (as the query wrote it)
	Table  string `json:"table"`  // schema.table, as Postgres found it ("" when not found)
	Found  bool   `json:"found"`  // a table (or a view) of that name is there
	Rows   int64  `json:"rows"`   // -1 when unknown (a view, or never counted)
	Exact  bool   `json:"exact"`  // counted, not estimated
	IsView bool   `json:"isView"` // a view: it has no rows of its own to count
}

// rowCountTimeout caps the count of one table; a bigger table gets the estimate.
const rowCountTimeout = "3s"

// CountRows counts each named table's rows. A name is as a query writes it
// (orders, public.orders, "Orders"): Postgres finds it as the query would
// (to_regclass, on the search path). Read-only, and each count stops after
// a few seconds.
func (s *DBService) CountRows(ctx context.Context, names []string) ([]RowCount, error) {
	s.mu.Lock()
	pool := s.pool
	s.mu.Unlock()
	if pool == nil {
		return nil, errors.New("Not connected.")
	}
	if len(names) > 20 {
		names = names[:20]
	}
	out := make([]RowCount, 0, len(names))
	for _, name := range names {
		rc := RowCount{Name: name, Rows: -1}
		var qualified, relkind string
		var estimate float64
		err := pgx.BeginTxFunc(ctx, pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, "SELECT pg_catalog.set_config('statement_timeout', $1, true)", rowCountTimeout); err != nil {
				return err
			}
			err := tx.QueryRow(ctx, `SELECT pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(c.relname), c.relkind::text, c.reltuples::float8
				FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
				WHERE c.oid = pg_catalog.to_regclass($1)`, name).Scan(&qualified, &relkind, &estimate)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			if err != nil {
				return err
			}
			rc.Found, rc.Table = true, qualified
			if relkind == "v" {
				rc.IsView = true
				return nil
			}
			if estimate >= 0 {
				rc.Rows = int64(estimate)
			}
			if _, err := tx.Exec(ctx, "SAVEPOINT spydb_count"); err != nil {
				return err
			}
			var n int64
			// qualified comes from quote_ident: safe to put in the query.
			if err := tx.QueryRow(ctx, "SELECT count(*) FROM "+qualified).Scan(&n); err != nil {
				_, rerr := tx.Exec(ctx, "ROLLBACK TO SAVEPOINT spydb_count") // too big to count in time: the estimate stays
				return rerr
			}
			rc.Rows, rc.Exact = n, true
			return nil
		})
		if err != nil {
			// A name to_regclass can't read ("not a valid name"): not found, not an error for the check.
			rc = RowCount{Name: name, Rows: -1}
		}
		out = append(out, rc)
	}
	return out, nil
}
