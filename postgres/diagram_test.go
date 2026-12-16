package postgres

import (
	"context"
	"slices"
	"testing"
)

// A schema's diagram: its tables and views with their columns and keys, the
// foreign keys between them (one-to-many, one-to-one, optional), a key to
// a table of another schema (drawn as outside), and partitions left out.
func TestSchemaDiagram(t *testing.T) {
	s := connectForTest(t)
	exec(t, s,
		`DROP SCHEMA IF EXISTS spydb_er CASCADE`, `DROP SCHEMA IF EXISTS spydb_er_ref CASCADE`,
		`CREATE SCHEMA spydb_er`, `CREATE SCHEMA spydb_er_ref`,
		`CREATE TABLE spydb_er_ref.country (code char(2) PRIMARY KEY, name text NOT NULL)`,
		`CREATE TABLE spydb_er.customers (id bigint PRIMARY KEY, email varchar(200) NOT NULL UNIQUE, country char(2) REFERENCES spydb_er_ref.country(code))`,
		`COMMENT ON TABLE spydb_er.customers IS 'people who buy'`,
		`COMMENT ON COLUMN spydb_er.customers.email IS 'login'`,
		`CREATE TABLE spydb_er.orders (id bigint PRIMARY KEY, customer_id bigint NOT NULL REFERENCES spydb_er.customers(id) ON DELETE CASCADE, placed timestamptz)`,
		`CREATE TABLE spydb_er.profiles (customer_id bigint PRIMARY KEY REFERENCES spydb_er.customers(id), bio text)`,
		`CREATE TABLE spydb_er.lines (order_id bigint, n int, coupon text, PRIMARY KEY (order_id, n), FOREIGN KEY (order_id) REFERENCES spydb_er.orders(id))`,
		`CREATE TABLE spydb_er.events (id int, at date NOT NULL, customer_id bigint REFERENCES spydb_er.customers(id)) PARTITION BY RANGE (at)`,
		`CREATE TABLE spydb_er.events_2024 PARTITION OF spydb_er.events FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')`,
		`CREATE VIEW spydb_er.big_orders AS SELECT * FROM spydb_er.orders`,
	)
	t.Cleanup(func() {
		s.pool.Exec(context.Background(), `DROP SCHEMA spydb_er CASCADE; DROP SCHEMA spydb_er_ref CASCADE`)
	})

	d, err := s.SchemaDiagram(t.Context(), []string{"spydb_er", " "})
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, tb := range d.Tables {
		names = append(names, tb.Schema+"."+tb.Name)
	}
	want := []string{"spydb_er.big_orders", "spydb_er.customers", "spydb_er.events", "spydb_er.lines", "spydb_er.orders", "spydb_er.profiles", "spydb_er_ref.country"}
	if !slices.Equal(names, want) {
		t.Fatalf("tables: %v", names)
	}
	table := func(name string) DiagramTable {
		for _, tb := range d.Tables {
			if tb.Name == name {
				return tb
			}
		}
		t.Fatalf("no %s", name)
		return DiagramTable{}
	}
	if c := table("country"); !c.Outside || c.Kind != "table" || len(c.Columns) != 2 {
		t.Fatalf("outside table: %+v", c)
	}
	if v := table("big_orders"); v.Kind != "view" || len(v.Columns) != 3 || v.Outside {
		t.Fatalf("view: %+v", v)
	}
	if e := table("events"); e.Kind != "partitioned table" {
		t.Fatalf("partitioned: %+v", e)
	}
	cu := table("customers")
	if cu.Comment != "people who buy" || len(cu.Columns) != 3 {
		t.Fatalf("customers: %+v", cu)
	}
	id, email, country := cu.Columns[0], cu.Columns[1], cu.Columns[2]
	if !id.PrimaryKey || id.Nullable || id.Type != "bigint" ||
		!email.Unique || email.Type != "character varying(200)" || email.Comment != "login" ||
		!country.Foreign || !country.Nullable || country.Type != "character(2)" {
		t.Fatalf("customers columns: %+v", cu.Columns)
	}
	lines := table("lines")
	if !lines.Columns[0].PrimaryKey || !lines.Columns[1].PrimaryKey || !lines.Columns[0].Foreign || lines.Columns[2].PrimaryKey {
		t.Fatalf("lines columns: %+v", lines.Columns)
	}

	link := func(from, to string) DiagramLink {
		for _, l := range d.Links {
			if l.FromTable == from && l.ToTable == to {
				return l
			}
		}
		t.Fatalf("no link %s → %s in %+v", from, to, d.Links)
		return DiagramLink{}
	}
	if l := link("orders", "customers"); l.Nullable || l.Unique || l.OnDelete != "CASCADE" || !slices.Equal(l.FromColumns, []string{"customer_id"}) || !slices.Equal(l.ToColumns, []string{"id"}) {
		t.Fatalf("orders → customers: %+v", l)
	}
	if l := link("profiles", "customers"); !l.Unique || l.Nullable {
		t.Fatalf("one-to-one: %+v", l)
	}
	if l := link("customers", "country"); !l.Nullable || l.ToSchema != "spydb_er_ref" || l.OnDelete != "" {
		t.Fatalf("to another schema: %+v", l)
	}
	if l := link("lines", "orders"); l.Unique { // order_id alone isn't unique: (order_id, n) is
		t.Fatalf("lines → orders: %+v", l)
	}
	link("events", "customers") // the partitioned table's key, once (not its partition's copy)
	n := 0
	for _, l := range d.Links {
		if l.FromTable == "events" || l.FromTable == "events_2024" {
			n++
		}
	}
	if n != 1 || len(d.Links) != 5 || d.LeftOut != 0 {
		t.Fatalf("links: %d from events, %d in all, left out %d", n, len(d.Links), d.LeftOut)
	}

	if _, err := s.SchemaDiagram(t.Context(), nil); err == nil {
		t.Fatal("no schema: no error")
	}
	if d, err := s.SchemaDiagram(t.Context(), []string{"spydb_er_none"}); err != nil || len(d.Tables) != 0 || len(d.Links) != 0 {
		t.Fatalf("an empty schema: %+v, %v", d, err)
	}
}
