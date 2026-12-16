package postgres

import (
	"context"
	"errors"
	"strings"
)

// The ER diagram (DiagramTab.tsx): a schema's tables with their columns and
// keys, and the foreign keys between them. Four catalog queries on the pool,
// whatever the number of tables; nothing is read from the tables themselves.

// maxDiagramTables keeps a diagram drawable: a schema with more tables shows
// the first ones (A to Z) and says how many were left out.
const maxDiagramTables = 600

// Diagram is what the ER diagram draws.
type Diagram struct {
	Schemas []string       `json:"schemas"` // the schemas asked for
	Tables  []DiagramTable `json:"tables"`  // theirs, then the tables of other schemas their keys point to (Outside)
	Links   []DiagramLink  `json:"links"`
	LeftOut int            `json:"leftOut"` // tables not drawn (over maxDiagramTables)
}

// DiagramTable is one box of the diagram.
type DiagramTable struct {
	Schema        string          `json:"schema"`
	Name          string          `json:"name"`
	Kind          string          `json:"kind"` // table, partitioned table, foreign table, view, materialized view
	QualifiedName string          `json:"qualifiedName"`
	EstimatedRows *int64          `json:"estimatedRows"`
	Comment       string          `json:"comment"`
	Outside       bool            `json:"outside"` // in another schema: only there because a key points to or from it
	Columns       []DiagramColumn `json:"columns"`
}

// DiagramColumn is one line of a box.
type DiagramColumn struct {
	Name       string `json:"name"`
	Type       string `json:"type"` // as Postgres writes it: character varying(20), timestamp with time zone…
	Nullable   bool   `json:"nullable"`
	PrimaryKey bool   `json:"primaryKey"`
	Unique     bool   `json:"unique"`  // a one-column UNIQUE constraint or unique index
	Foreign    bool   `json:"foreign"` // part of a foreign key
	Comment    string `json:"comment"`
}

// DiagramLink is one foreign key: From's columns point at To's.
type DiagramLink struct {
	Name        string   `json:"name"`
	FromSchema  string   `json:"fromSchema"`
	FromTable   string   `json:"fromTable"`
	FromColumns []string `json:"fromColumns"`
	ToSchema    string   `json:"toSchema"`
	ToTable     string   `json:"toTable"`
	ToColumns   []string `json:"toColumns"`
	// Nullable: a row may point at nothing (a FROM column can be NULL): zero
	// or one, drawn with a ring. Unique: at most one row points at each (a
	// one-to-one), drawn without the crow's foot.
	Nullable bool   `json:"nullable"`
	Unique   bool   `json:"unique"`
	OnDelete string `json:"onDelete"` // CASCADE, SET NULL, SET DEFAULT, RESTRICT, or "" (NO ACTION)
}

// The tables (and views) of the schemas, partitions left out (their parent
// stands for them), A to Z.
const diagramTablesQuery = `
SELECT c.oid, n.nspname, c.relname, c.relkind::text,
       quote_ident(n.nspname) || '.' || quote_ident(c.relname),
       CASE WHEN c.relkind IN ('r', 'm', 'p') THEN coalesce(s.n_live_tup, nullif(c.reltuples, -1)::bigint) END,
       coalesce(obj_description(c.oid, 'pg_class'), '')
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_stat_user_tables s ON s.relid = c.oid
WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'f', 'v', 'm') AND NOT c.relispartition
ORDER BY n.nspname, c.relname
LIMIT $2`

// The foreign keys from or to those tables. Copies of a key (conparentid
// set) are left out: a key to a partitioned table has one per partition, and
// each partition one of its parent's keys; the parent's key stands for them. Nullable: any FROM column may be NULL. Unique: the FROM
// columns are exactly a primary key or a unique constraint or index.
const diagramLinksQuery = `
SELECT con.conname, con.conrelid, con.confrelid,
       ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(num, ord)
             JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.num ORDER BY k.ord),
       ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(num, ord)
             JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.num ORDER BY k.ord),
       EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey) AND NOT a.attnotnull),
       EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid = con.conrelid AND i.indisunique AND i.indpred IS NULL
               AND i.indnkeyatts = cardinality(con.conkey) AND (i.indkey::int2[])[0:i.indnkeyatts - 1] @> con.conkey
               AND con.conkey @> (i.indkey::int2[])[0:i.indnkeyatts - 1]),
       con.confdeltype::text
FROM pg_catalog.pg_constraint con
WHERE con.contype = 'f' AND (con.conrelid = ANY($1) OR con.confrelid = ANY($1)) AND con.conparentid = 0
ORDER BY con.conname`

// The tables of other schemas the keys point to or come from.
const diagramOutsideQuery = `
SELECT c.oid, n.nspname, c.relname, c.relkind::text,
       quote_ident(n.nspname) || '.' || quote_ident(c.relname),
       CASE WHEN c.relkind IN ('r', 'm', 'p') THEN coalesce(s.n_live_tup, nullif(c.reltuples, -1)::bigint) END,
       coalesce(obj_description(c.oid, 'pg_class'), '')
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_stat_user_tables s ON s.relid = c.oid
WHERE c.oid = ANY($1)
ORDER BY n.nspname, c.relname`

// The columns of all those tables, in their order, with their keys: the
// primary key, a one-column unique constraint or index (not partial), a
// foreign key.
const diagramColumnsQuery = `
SELECT a.attrelid, a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
       EXISTS (SELECT 1 FROM pg_catalog.pg_constraint p WHERE p.conrelid = a.attrelid AND p.contype = 'p' AND a.attnum = ANY(p.conkey)),
       EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid = a.attrelid AND i.indisunique AND NOT i.indisprimary
               AND i.indpred IS NULL AND i.indnkeyatts = 1 AND i.indkey[0] = a.attnum),
       EXISTS (SELECT 1 FROM pg_catalog.pg_constraint f WHERE f.conrelid = a.attrelid AND f.contype = 'f' AND a.attnum = ANY(f.conkey)),
       coalesce(col_description(a.attrelid, a.attnum), '')
FROM pg_catalog.pg_attribute a
WHERE a.attrelid = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attrelid, a.attnum`

var onDeleteNames = map[string]string{"c": "CASCADE", "n": "SET NULL", "d": "SET DEFAULT", "r": "RESTRICT"}

// SchemaDiagram reads what the ER diagram of the schemas draws.
func (s *DBService) SchemaDiagram(ctx context.Context, schemas []string) (Diagram, error) {
	s.mu.Lock()
	pool := s.pool
	s.mu.Unlock()
	if pool == nil {
		return Diagram{}, errors.New("Not connected.")
	}
	clean := []string{}
	for _, name := range schemas {
		if name = strings.TrimSpace(name); name != "" {
			clean = append(clean, name)
		}
	}
	if len(clean) == 0 {
		return Diagram{}, errors.New("Pick a schema to draw.")
	}
	out := Diagram{Schemas: clean, Tables: []DiagramTable{}, Links: []DiagramLink{}}

	byOID := map[uint32]int{} // table oid → its index in out.Tables
	readTables := func(sql string, arg any, limit int, outside bool) error {
		args := []any{arg}
		if limit > 0 {
			args = append(args, limit)
		}
		rows, err := pool.Query(ctx, sql, args...)
		if err != nil {
			return toQueryError(err)
		}
		defer rows.Close()
		for rows.Next() {
			var oid uint32
			var kind string
			t := DiagramTable{Outside: outside, Columns: []DiagramColumn{}}
			if err := rows.Scan(&oid, &t.Schema, &t.Name, &kind, &t.QualifiedName, &t.EstimatedRows, &t.Comment); err != nil {
				return err
			}
			t.Kind = relkindNames[kind]
			byOID[oid] = len(out.Tables)
			out.Tables = append(out.Tables, t)
		}
		return rows.Err()
	}
	// One more than the limit tells whether some were left out.
	if err := readTables(diagramTablesQuery, clean, maxDiagramTables+1, false); err != nil {
		return Diagram{}, err
	}
	if len(out.Tables) > maxDiagramTables {
		for oid, i := range byOID {
			if i == maxDiagramTables {
				delete(byOID, oid)
			}
		}
		out.Tables = out.Tables[:maxDiagramTables]
		var total int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'f', 'v', 'm') AND NOT c.relispartition`, clean).Scan(&total); err == nil {
			out.LeftOut = total - maxDiagramTables
		} else {
			out.LeftOut = 1
		}
	}

	inside := make([]uint32, 0, len(byOID))
	for oid := range byOID {
		inside = append(inside, oid)
	}
	type rawLink struct {
		link     DiagramLink
		from, to uint32
	}
	var raws []rawLink
	rows, err := pool.Query(ctx, diagramLinksQuery, inside)
	if err != nil {
		return Diagram{}, toQueryError(err)
	}
	for rows.Next() {
		var r rawLink
		var del string
		if err := rows.Scan(&r.link.Name, &r.from, &r.to, &r.link.FromColumns, &r.link.ToColumns, &r.link.Nullable, &r.link.Unique, &del); err != nil {
			rows.Close()
			return Diagram{}, err
		}
		r.link.OnDelete = onDeleteNames[del]
		raws = append(raws, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return Diagram{}, toQueryError(err)
	}

	// The tables at the other end of a key, in other schemas (or past the limit).
	missing := []uint32{}
	seen := map[uint32]bool{}
	for _, r := range raws {
		for _, oid := range []uint32{r.from, r.to} {
			if _, ok := byOID[oid]; !ok && !seen[oid] {
				seen[oid] = true
				missing = append(missing, oid)
			}
		}
	}
	if len(missing) > 0 {
		if err := readTables(diagramOutsideQuery, missing, 0, true); err != nil {
			return Diagram{}, err
		}
	}

	all := make([]uint32, 0, len(byOID))
	for oid := range byOID {
		all = append(all, oid)
	}
	rows, err = pool.Query(ctx, diagramColumnsQuery, all)
	if err != nil {
		return Diagram{}, toQueryError(err)
	}
	for rows.Next() {
		var oid uint32
		var c DiagramColumn
		if err := rows.Scan(&oid, &c.Name, &c.Type, &c.Nullable, &c.PrimaryKey, &c.Unique, &c.Foreign, &c.Comment); err != nil {
			rows.Close()
			return Diagram{}, err
		}
		if i, ok := byOID[oid]; ok {
			out.Tables[i].Columns = append(out.Tables[i].Columns, c)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return Diagram{}, toQueryError(err)
	}

	for _, r := range raws {
		fi, fok := byOID[r.from]
		ti, tok := byOID[r.to]
		if !fok || !tok {
			continue // a table that went away meanwhile
		}
		r.link.FromSchema, r.link.FromTable = out.Tables[fi].Schema, out.Tables[fi].Name
		r.link.ToSchema, r.link.ToTable = out.Tables[ti].Schema, out.Tables[ti].Name
		out.Links = append(out.Links, r.link)
	}
	return out, nil
}
