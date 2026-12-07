package postgres

import (
	"errors"
	"math/rand"
	"reflect"
	"strings"
	"testing"
)

// normalise makes a NewTable comparable with reflect.DeepEqual: every nil
// slice becomes an empty one, and the strings the generator trims are
// trimmed.
func normalise(t NewTable) NewTable {
	t.Schema, t.Name, t.Comment = strings.TrimSpace(t.Schema), strings.TrimSpace(t.Name), strings.TrimSpace(t.Comment)
	if t.Columns == nil {
		t.Columns = []NewColumn{}
	}
	for i, c := range t.Columns {
		c.Name, c.Type, c.Default, c.Check = strings.TrimSpace(c.Name), strings.TrimSpace(c.Type), strings.TrimSpace(c.Default), strings.TrimSpace(c.Check)
		t.Columns[i] = c
	}
	if t.Uniques == nil {
		t.Uniques = [][]string{}
	}
	for i, u := range t.Uniques {
		if u == nil {
			t.Uniques[i] = []string{}
		}
	}
	if t.Checks == nil {
		t.Checks = []string{}
	}
	for i, c := range t.Checks {
		t.Checks[i] = strings.TrimSpace(c)
	}
	if t.ForeignKeys == nil {
		t.ForeignKeys = []NewForeignKey{}
	}
	for i, fk := range t.ForeignKeys {
		fk.RefSchema, fk.RefTable = strings.TrimSpace(fk.RefSchema), strings.TrimSpace(fk.RefTable)
		if fk.Columns == nil {
			fk.Columns = []string{}
		}
		if fk.RefColumns == nil {
			fk.RefColumns = []string{}
		}
		t.ForeignKeys[i] = fk
	}
	return t
}

// mustParse parses or fails the test with the parser's message.
func mustParse(t *testing.T, sql string) NewTable {
	t.Helper()
	got, err := ParseCreateTable(sql)
	if err != nil {
		t.Fatalf("%v\nin:\n%s", err, sql)
	}
	return got
}

// Every feature the generator writes comes back the same through the parser.
func TestParseCreateTableRoundTrip(t *testing.T) {
	col := func(name, typ string) NewColumn { return NewColumn{Name: name, Type: typ} }
	one := func(name string, c NewColumn) NewTable {
		return NewTable{Schema: "public", Name: name, Columns: []NewColumn{c}}
	}
	specs := []struct {
		name string
		spec NewTable
	}{
		{"quoted names", NewTable{Schema: "My Schema", Name: `Order "Items"`, Columns: []NewColumn{col("Item Id", "integer"), col(`a "quoted" one`, "text")}}},
		{"schema", NewTable{Schema: "shop", Name: "orders", Columns: []NewColumn{col("id", "integer")}}},
		{"types", NewTable{Schema: "public", Name: "types", Columns: []NewColumn{
			col("a", "numeric(12, 2)"), col("b", "character varying(10)"), col("c", "timestamp(3) with time zone"),
			col("d", "double precision"), col("e", "text[]"), col("f", "integer[]"), col("g", `text COLLATE "C"`),
			col("h", "timestamptz"), col("i", "bigint"),
		}}},
		{"not null", one("t", NewColumn{Name: "a", Type: "text", NotNull: true})},
		{"defaults", NewTable{Schema: "public", Name: "defaults", Columns: []NewColumn{
			{Name: "a", Type: "timestamptz", Default: "now()"},
			{Name: "b", Type: "text", Default: "'new'"},
			{Name: "c", Type: "integer", Default: "0"},
			{Name: "d", Type: "jsonb", Default: "'{}'::jsonb"},
			{Name: "e", Type: "uuid", Default: "gen_random_uuid()"},
		}}},
		{"primary key of one", one("t", NewColumn{Name: "id", Type: "integer", Primary: true})},
		{"primary key of two", NewTable{Schema: "public", Name: "t", Columns: []NewColumn{
			{Name: "a", Type: "integer", Primary: true}, {Name: "b", Type: "integer", Primary: true}, col("c", "text"),
		}}},
		{"unique column", one("t", NewColumn{Name: "a", Type: "text", Unique: true})},
		{"identity always", one("t", NewColumn{Name: "id", Type: "integer", Identity: "always"})},
		{"identity by default", one("t", NewColumn{Name: "id", Type: "bigint", Identity: "by default", Primary: true})},
		{"column check", one("t", NewColumn{Name: "price", Type: "numeric", Check: "price >= 0"})},
		{"multi-column unique", NewTable{Schema: "public", Name: "t", Columns: []NewColumn{col("a", "integer"), col("b", "integer")}, Uniques: [][]string{{"a", "b"}}}},
		{"two row checks", NewTable{Schema: "public", Name: "t", Columns: []NewColumn{col("a", "integer"), col("b", "integer")}, Checks: []string{"a > 0", "b IS NULL OR b > a"}}},
		{"foreign key with a schema", NewTable{Schema: "public", Name: "t", Columns: []NewColumn{col("p", "integer")},
			ForeignKeys: []NewForeignKey{{Columns: []string{"p"}, RefSchema: "other", RefTable: "parents", RefColumns: []string{"id"}}}}},
		{"foreign key without a schema", NewTable{Schema: "public", Name: "t", Columns: []NewColumn{col("p", "integer")},
			ForeignKeys: []NewForeignKey{{Columns: []string{"p"}, RefTable: "parents", RefColumns: []string{"id"}}}}},
		{"foreign key of two columns", NewTable{Schema: "public", Name: "t", Columns: []NewColumn{col("p", "integer"), col("q", "text")},
			ForeignKeys: []NewForeignKey{{Columns: []string{"p", "q"}, RefTable: "parents", RefColumns: []string{"id", "code"}}}}},
		{"foreign key actions", NewTable{Schema: "public", Name: "t", Columns: []NewColumn{col("a", "integer"), col("b", "integer"), col("c", "integer"), col("d", "integer")},
			ForeignKeys: []NewForeignKey{
				{Columns: []string{"a"}, RefTable: "p", RefColumns: []string{"id"}, OnDelete: "RESTRICT", OnUpdate: "CASCADE"},
				{Columns: []string{"b"}, RefTable: "p", RefColumns: []string{"id"}, OnDelete: "CASCADE", OnUpdate: "SET NULL"},
				{Columns: []string{"c"}, RefTable: "p", RefColumns: []string{"id"}, OnDelete: "SET NULL", OnUpdate: "SET DEFAULT"},
				{Columns: []string{"d"}, RefTable: "p", RefColumns: []string{"id"}, OnDelete: "SET DEFAULT", OnUpdate: "RESTRICT"},
			}}},
		{"comment with a quote", NewTable{Schema: "public", Name: "t", Columns: []NewColumn{col("a", "integer")}, Comment: "What's in each order; it's the 'lines'"}},
		{"everything", NewTable{
			Schema: "public", Name: "order items",
			Columns: []NewColumn{
				{Name: "id", Type: "bigint", Primary: true, Identity: "by default"},
				{Name: "order_id", Type: "integer", NotNull: true},
				{Name: "sku", Type: "text", NotNull: true, Unique: true, Check: "sku <> ''"},
				{Name: "qty", Type: "integer", NotNull: true, Default: "1"},
				{Name: "price", Type: "numeric(12,2)", Default: "0"},
				{Name: "note", Type: "text"},
				{Name: "made_at", Type: "timestamptz", NotNull: true, Default: "now()"},
			},
			Uniques: [][]string{{"order_id", "sku"}},
			Checks:  []string{"qty > 0"},
			ForeignKeys: []NewForeignKey{
				{Columns: []string{"order_id"}, RefSchema: "public", RefTable: "orders", RefColumns: []string{"id"}, OnDelete: "CASCADE"},
				{Columns: []string{"sku"}, RefTable: "skus", RefColumns: []string{"code"}, OnUpdate: "SET NULL"},
			},
			Comment: "What's in each order; it's the 'lines'",
		}},
	}
	for _, c := range specs {
		statements, err := createTableStatements(c.spec)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		sql := strings.Join(statements, ";\n\n") + ";"
		got, err := ParseCreateTable(sql)
		if err != nil {
			t.Errorf("%s: %v\nin:\n%s", c.name, err, sql)
			continue
		}
		if want := normalise(c.spec); !reflect.DeepEqual(normalise(got), want) {
			t.Errorf("%s:\ngot  %+v\nwant %+v\nfrom:\n%s", c.name, normalise(got), want, sql)
		}
	}
}

// SQL as people write it, not as the generator does.
func TestParseCreateTableHandWritten(t *testing.T) {
	col := func(name, typ string) NewColumn { return NewColumn{Name: name, Type: typ} }
	cases := []struct {
		name string
		sql  string
		want NewTable
	}{
		{"mixed-case keywords, IF NOT EXISTS, no schema, no semicolon",
			`create Table if not exists T (Id Integer primary key, name TEXT not null)`,
			NewTable{Name: "t", Columns: []NewColumn{{Name: "id", Type: "Integer", Primary: true}, {Name: "name", Type: "TEXT", NotNull: true}}}},
		{"comments in odd places",
			"/* head */ CREATE TABLE t ( -- the columns\n  a /* between name and type */ integer, -- after the comma\n  b text /* before the paren */ )\n; -- after the last statement\n/* tail */",
			NewTable{Name: "t", Columns: []NewColumn{col("a", "integer"), col("b", "text")}}},
		{"empty statements",
			";; CREATE TABLE t (a int);; COMMENT ON TABLE t IS 'x';;",
			NewTable{Name: "t", Columns: []NewColumn{col("a", "int")}, Comment: "x"}},
		{"constraint names on columns and the table",
			`CREATE TABLE t (
  a int CONSTRAINT a_nn NOT NULL CONSTRAINT a_chk CHECK (a > 0),
  b int,
  CONSTRAINT t_pk PRIMARY KEY (a),
  CONSTRAINT t_uq UNIQUE (a, b),
  CONSTRAINT t_fk FOREIGN KEY (b) REFERENCES p (id),
  CONSTRAINT t_chk CHECK (b <> 0)
)`,
			NewTable{Name: "t",
				Columns:     []NewColumn{{Name: "a", Type: "int", NotNull: true, Check: "a > 0", Primary: true}, col("b", "int")},
				Uniques:     [][]string{{"a", "b"}},
				Checks:      []string{"b <> 0"},
				ForeignKeys: []NewForeignKey{{Columns: []string{"b"}, RefTable: "p", RefColumns: []string{"id"}}}}},
		{"NULL, constraint order, NOT NULL twice",
			`CREATE TABLE t (a int DEFAULT 1 NULL UNIQUE NOT NULL, b text CHECK (b <> '') DEFAULT 'x' NOT NULL NOT NULL, c int NULL)`,
			NewTable{Name: "t", Columns: []NewColumn{
				{Name: "a", Type: "int", Default: "1", Unique: true, NotNull: true},
				{Name: "b", Type: "text", Check: "b <> ''", Default: "'x'", NotNull: true},
				col("c", "int"),
			}}},
		{"REFERENCES on a column, with and without columns, actions and MATCH SIMPLE",
			`CREATE TABLE t (
  a int REFERENCES p,
  b int REFERENCES s.p (id) MATCH SIMPLE ON DELETE SET NULL ON UPDATE NO ACTION,
  c int NOT NULL REFERENCES p (id) ON UPDATE SET DEFAULT ON DELETE RESTRICT NOT NULL,
  d int REFERENCES p (id) ON DELETE CASCADE DEFAULT 0
)`,
			NewTable{Name: "t",
				Columns: []NewColumn{col("a", "int"), col("b", "int"), {Name: "c", Type: "int", NotNull: true}, {Name: "d", Type: "int", Default: "0"}},
				ForeignKeys: []NewForeignKey{
					{Columns: []string{"a"}, RefTable: "p"},
					{Columns: []string{"b"}, RefSchema: "s", RefTable: "p", RefColumns: []string{"id"}, OnDelete: "SET NULL"},
					{Columns: []string{"c"}, RefTable: "p", RefColumns: []string{"id"}, OnUpdate: "SET DEFAULT", OnDelete: "RESTRICT"},
					{Columns: []string{"d"}, RefTable: "p", RefColumns: []string{"id"}, OnDelete: "CASCADE"},
				}}},
		{"table-level foreign key with NO ACTION and MATCH SIMPLE",
			`CREATE TABLE t (a int, b int, FOREIGN KEY (a, b) REFERENCES s.p (x, y) MATCH SIMPLE ON DELETE NO ACTION ON UPDATE CASCADE)`,
			NewTable{Name: "t", Columns: []NewColumn{col("a", "int"), col("b", "int")},
				ForeignKeys: []NewForeignKey{{Columns: []string{"a", "b"}, RefSchema: "s", RefTable: "p", RefColumns: []string{"x", "y"}, OnUpdate: "CASCADE"}}}},
		{"identity with an options block, primary key on the column",
			`CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY (START WITH 10 INCREMENT BY 5) PRIMARY KEY, n bigint generated by default as identity)`,
			NewTable{Name: "t", Columns: []NewColumn{{Name: "id", Type: "integer", Identity: "always", Primary: true}, {Name: "n", Type: "bigint", Identity: "by default"}}}},
		{"IS NOT NULL and NULL inside a default",
			`CREATE TABLE t (a boolean DEFAULT current_setting('x') IS NOT NULL NOT NULL, b int DEFAULT NULL, c boolean DEFAULT 1 IS NULL)`,
			NewTable{Name: "t", Columns: []NewColumn{
				{Name: "a", Type: "boolean", Default: "current_setting('x') IS NOT NULL", NotNull: true},
				{Name: "b", Type: "int", Default: "NULL"},
				{Name: "c", Type: "boolean", Default: "1 IS NULL"},
			}}},
		{"a default with a cast and a negative number",
			`CREATE TABLE t (a jsonb DEFAULT '{}'::jsonb, b int DEFAULT -1, c text DEFAULT 'a' || 'b')`,
			NewTable{Name: "t", Columns: []NewColumn{
				{Name: "a", Type: "jsonb", Default: "'{}'::jsonb"}, {Name: "b", Type: "int", Default: "-1"}, {Name: "c", Type: "text", Default: "'a' || 'b'"},
			}}},
		{"quoted names and strings with escapes",
			`CREATE TABLE "S"."Order ""Items""" ("Item Id" text DEFAULT 'it''s', CHECK ("Item Id" <> 'a)b'));
COMMENT ON TABLE "S"."Order ""Items""" IS 'it''s a ''table''';`,
			NewTable{Schema: "S", Name: `Order "Items"`, Columns: []NewColumn{{Name: "Item Id", Type: "text", Default: "'it''s'"}},
				Checks: []string{`"Item Id" <> 'a)b'`}, Comment: "it's a 'table'"}},
		{"unquoted names lower-cased, quoted ones kept",
			`CREATE TABLE Public.Orders (OrderId int, "OrderId" int, PRIMARY KEY (ORDERID), UNIQUE ("OrderId"))`,
			NewTable{Schema: "public", Name: "orders", Columns: []NewColumn{{Name: "orderid", Type: "int", Primary: true}, {Name: "OrderId", Type: "int", Unique: true}}}},
		{"no columns", `CREATE TABLE t ()`, NewTable{Name: "t"}},
		{"a single-column table-level UNIQUE is the column's flag",
			`CREATE TABLE t (a int, b int, UNIQUE (a), UNIQUE (a, b))`,
			NewTable{Name: "t", Columns: []NewColumn{{Name: "a", Type: "int", Unique: true}, col("b", "int")}, Uniques: [][]string{{"a", "b"}}}},
		{"a check with nested parentheses and a string with a parenthesis",
			`CREATE TABLE t (a int, b int, c text CHECK (c <> ')'), CHECK ((a > 0 AND (b < 10)) OR c = ')'))`,
			NewTable{Name: "t", Columns: []NewColumn{col("a", "int"), col("b", "int"), {Name: "c", Type: "text", Check: "c <> ')'"}},
				Checks: []string{"(a > 0 AND (b < 10)) OR c = ')'"}}},
		{"types as typed, with COLLATE, and whitespace runs made one space",
			"CREATE TABLE t (a text COLLATE \"C\" NOT NULL, b numeric  (12,\n  2), c timestamp(3) with time zone, d double precision, e text[], f integer[], g character varying(10))",
			NewTable{Name: "t", Columns: []NewColumn{
				{Name: "a", Type: `text COLLATE "C"`, NotNull: true}, col("b", "numeric (12, 2)"), col("c", "timestamp(3) with time zone"),
				col("d", "double precision"), col("e", "text[]"), col("f", "integer[]"), col("g", "character varying(10)"),
			}}},
		{"a comment between tokens of a type is gone",
			"CREATE TABLE t (a numeric/* precision */(12, 2))",
			NewTable{Name: "t", Columns: []NewColumn{col("a", "numeric (12, 2)")}}},
		{"a comment without the schema the table has",
			"CREATE TABLE s.t (a int);\nCOMMENT ON TABLE t IS 'plain';",
			NewTable{Schema: "s", Name: "t", Columns: []NewColumn{col("a", "int")}, Comment: "plain"}},
		{"a comment with a schema the table has not",
			"CREATE TABLE t (a int);\nCOMMENT ON TABLE s.t IS 'plain';",
			NewTable{Name: "t", Columns: []NewColumn{col("a", "int")}, Comment: "plain"}},
		{"the comment without a semicolon between",
			"CREATE TABLE t (a int)\nCOMMENT ON TABLE t IS NULL",
			NewTable{Name: "t", Columns: []NewColumn{col("a", "int")}}},
		{"table constraints before the columns they name, as Postgres allows",
			`CREATE TABLE t (PRIMARY KEY (a), UNIQUE (b), UNIQUE (a, b), FOREIGN KEY (b) REFERENCES p (id), CHECK (a > 0), a int, b int REFERENCES q (id))`,
			NewTable{Name: "t",
				Columns: []NewColumn{{Name: "a", Type: "int", Primary: true}, {Name: "b", Type: "int", Unique: true}},
				Uniques: [][]string{{"a", "b"}},
				Checks:  []string{"a > 0"},
				ForeignKeys: []NewForeignKey{
					{Columns: []string{"b"}, RefTable: "p", RefColumns: []string{"id"}},
					{Columns: []string{"b"}, RefTable: "q", RefColumns: []string{"id"}},
				}}},
		{"NOT and NULL after a word in a default",
			`CREATE TABLE t (a timestamptz DEFAULT CURRENT_TIMESTAMP NULL, b boolean DEFAULT NOT false NOT NULL, c boolean DEFAULT x NOT IN (1, 2), d int DEFAULT CASE WHEN true THEN NULL ELSE 1 END)`,
			NewTable{Name: "t", Columns: []NewColumn{
				{Name: "a", Type: "timestamptz", Default: "CURRENT_TIMESTAMP"},
				{Name: "b", Type: "boolean", Default: "NOT false", NotNull: true},
				{Name: "c", Type: "boolean", Default: "x NOT IN (1, 2)"},
				{Name: "d", Type: "int", Default: "CASE WHEN true THEN NULL ELSE 1 END"},
			}}},
		{"a primary key of two at the table level and the column's own",
			`CREATE TABLE t (a int, b int, c int PRIMARY KEY, PRIMARY KEY (a, b))`,
			NewTable{Name: "t", Columns: []NewColumn{{Name: "a", Type: "int", Primary: true}, {Name: "b", Type: "int", Primary: true}, {Name: "c", Type: "int", Primary: true}}}},
	}
	for _, c := range cases {
		got, err := ParseCreateTable(c.sql)
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if want := normalise(c.want); !reflect.DeepEqual(normalise(got), want) {
			t.Errorf("%s:\ngot  %+v\nwant %+v", c.name, normalise(got), want)
		}
	}
}

// What the parser refuses: the message, and the line and column of where
// the problem starts.
func TestParseCreateTableErrors(t *testing.T) {
	cases := []struct {
		name         string
		sql          string
		want         string
		line, column int
	}{
		{"TEMP", "CREATE TEMP TABLE t (a int)", "The form can't show TEMP. Make the table in a query tab instead.", 1, 8},
		{"TEMPORARY", "CREATE TEMPORARY TABLE t (a int)", "can't show TEMPORARY", 1, 8},
		{"UNLOGGED", "CREATE UNLOGGED TABLE t (a int)", "can't show UNLOGGED", 1, 8},
		{"GLOBAL", "CREATE GLOBAL TEMPORARY TABLE t (a int)", "can't show GLOBAL", 1, 8},
		{"LOCAL", "CREATE LOCAL TEMP TABLE t (a int)", "can't show LOCAL", 1, 8},
		{"INHERITS", "CREATE TABLE t (a int)\nINHERITS (p)", "can't show INHERITS", 2, 1},
		{"PARTITION BY", "CREATE TABLE t (a int)\n  PARTITION BY RANGE (a)", "can't show PARTITION BY", 2, 3},
		{"WITH", "CREATE TABLE t (a int) WITH (fillfactor = 70)", "can't show WITH.", 1, 24},
		{"WITHOUT OIDS", "CREATE TABLE t (a int) WITHOUT OIDS", "can't show WITHOUT OIDS", 1, 24},
		{"TABLESPACE", "CREATE TABLE t (a int) TABLESPACE x", "can't show TABLESPACE", 1, 24},
		{"ON COMMIT", "CREATE TABLE t (a int) ON COMMIT DROP", "can't show ON COMMIT", 1, 24},
		{"USING", "CREATE TABLE t (a int) USING heap", "can't show USING", 1, 24},
		{"LIKE", "CREATE TABLE t (\n  LIKE p\n)", "can't show LIKE", 2, 3},
		{"EXCLUDE", "CREATE TABLE t (\n  a int,\n  EXCLUDE USING gist (a WITH =)\n)", "can't show EXCLUDE", 3, 3},
		{"DEFERRABLE", "CREATE TABLE t (\n  a int REFERENCES p (id) DEFERRABLE\n)", "can't show DEFERRABLE", 2, 27},
		{"NOT DEFERRABLE", "CREATE TABLE t (\n  a int REFERENCES p (id) NOT DEFERRABLE\n)", "can't show NOT DEFERRABLE", 2, 27},
		{"INITIALLY", "CREATE TABLE t (\n  a int REFERENCES p (id) INITIALLY DEFERRED\n)", "can't show INITIALLY", 2, 27},
		{"DEFERRABLE on a table constraint", "CREATE TABLE t (\n  a int,\n  PRIMARY KEY (a) DEFERRABLE\n)", "can't show DEFERRABLE", 3, 19},
		{"MATCH FULL", "CREATE TABLE t (\n  a int REFERENCES p (id) MATCH FULL\n)", "can't show MATCH FULL", 2, 27},
		{"MATCH PARTIAL", "CREATE TABLE t (\n  a int,\n  FOREIGN KEY (a) REFERENCES p (id) MATCH PARTIAL\n)", "can't show MATCH PARTIAL", 3, 37},
		{"a generated column", "CREATE TABLE t (\n  a int,\n  b int GENERATED ALWAYS AS (a * 2) STORED\n)", "can't show a generated column", 3, 9},
		{"NO INHERIT on a column", "CREATE TABLE t (\n  a int CHECK (a > 0) NO INHERIT\n)", "can't show NO INHERIT", 2, 23},
		{"NO INHERIT on the table", "CREATE TABLE t (\n  a int,\n  CHECK (a > 0) NO INHERIT\n)", "can't show NO INHERIT", 3, 17},
		{"INCLUDE", "CREATE TABLE t (\n  a int,\n  PRIMARY KEY (a) INCLUDE (a)\n)", "can't show INCLUDE", 3, 19},
		{"SET NULL with columns", "CREATE TABLE t (\n  a int REFERENCES p (id) ON DELETE SET NULL (a)\n)", "can't show a column list after SET NULL", 2, 46},
		{"an unknown word after a constraint", "CREATE TABLE t (\n  a int NOT NULL FOO\n)", "The form can't show FOO. Make the table in a query tab instead.", 2, 18},
		{"an unknown word after a table constraint", "CREATE TABLE t (\n  a int,\n  PRIMARY KEY (a) bar\n)", "can't show BAR", 3, 19},
		{"columns count characters, not bytes", "CREATE TABLE t (\n  \"é\" int NOT NULL FOO\n)", "can't show FOO", 2, 20},
		{"two CREATE TABLEs", "CREATE TABLE a (x int);\nCREATE TABLE b (y int);", "The form can show only one CREATE TABLE.", 2, 1},
		{"CREATE INDEX first", "CREATE INDEX i ON t (a)", "The form can show only a CREATE TABLE and its COMMENT ON TABLE.", 1, 1},
		{"INSERT after", "CREATE TABLE t (a int);\n\nINSERT INTO t VALUES (1);", "only a CREATE TABLE and its COMMENT ON TABLE", 3, 1},
		{"ALTER TABLE after", "CREATE TABLE t (a int);\nALTER TABLE t ADD b int;", "only a CREATE TABLE and its COMMENT ON TABLE", 2, 1},
		{"COMMENT ON SCHEMA after", "CREATE TABLE t (a int);\nCOMMENT ON SCHEMA s IS 'x';", "only a CREATE TABLE and its COMMENT ON TABLE", 2, 1},
		{"COMMENT ON COLUMN", "CREATE TABLE t (a int);\nCOMMENT ON COLUMN t.a IS 'x';", "The form can't show COMMENT ON COLUMN. Make the table in a query tab instead.", 2, 1},
		{"two comments", "CREATE TABLE t (a int);\nCOMMENT ON TABLE t IS 'x';\nCOMMENT ON TABLE t IS 'y';", "only one COMMENT ON TABLE", 3, 1},
		{"empty input", "", "Expected CREATE TABLE.", 1, 1},
		{"only comments", "-- nothing here\n/* or here */", "Expected CREATE TABLE.", 2, 14},
		{"a comment first", "COMMENT ON TABLE t IS 'x'", "Expected CREATE TABLE.", 1, 1},
		{"no table name", "CREATE TABLE", "Expected a table name.", 1, 13},
		{"no column list", "CREATE TABLE t", "Expected an opening parenthesis after the table name.", 1, 15},
		{"no column name", "CREATE TABLE t (\n  ,", "Expected a column name.", 2, 3},
		{"no type", "CREATE TABLE t (\n  a\n)", "Expected a type after a.", 3, 1},
		{"no type before a constraint", "CREATE TABLE t (a NOT NULL)", "Expected a type after a.", 1, 19},
		{"no closing parenthesis", "CREATE TABLE t (a int", "Expected a comma or a closing parenthesis.", 1, 22},
		{"a semicolon in the column list", "CREATE TABLE t (a int;", "Expected a comma or a closing parenthesis.", 1, 22},
		{"FOREIGN KEY without columns", "CREATE TABLE t (a int,\n  FOREIGN KEY REFERENCES p)", "Expected a column list after FOREIGN KEY.", 2, 15},
		{"REFERENCES without a table", "CREATE TABLE t (a int,\n  FOREIGN KEY (a) REFERENCES (id))", "Expected a table name after REFERENCES.", 2, 30},
		{"DEFAULT without an expression", "CREATE TABLE t (a int DEFAULT, b int)", "Expected an expression after DEFAULT.", 1, 30},
		{"an unbalanced default", "CREATE TABLE t (a int DEFAULT f(1;", "Expected a closing parenthesis.", 1, 34},
		{"a word after the table", "CREATE TABLE t (a int)\nfoo", "Expected the end of the SQL after the table.", 2, 1},
		{"a word after the comment", "CREATE TABLE t (a int);\nCOMMENT ON TABLE t IS 'x' foo", "Expected the end of the SQL after the comment.", 2, 27},
		{"GENERATED ALWAYS AS something else", "CREATE TABLE t (a int GENERATED ALWAYS AS foo)", "Expected IDENTITY after GENERATED ALWAYS AS.", 1, 43},
		{"GENERATED something", "CREATE TABLE t (a int GENERATED SOMETIMES AS IDENTITY)", "Expected ALWAYS or BY DEFAULT after GENERATED.", 1, 33},
		{"CHECK without parentheses", "CREATE TABLE t (a int CHECK a > 0)", "Expected an opening parenthesis after CHECK.", 1, 29},
		{"CHECK not closed", "CREATE TABLE t (a int CHECK (a > 0", "Expected a closing parenthesis.", 1, 35},
		{"CHECK empty", "CREATE TABLE t (a int CHECK ())", "Expected an expression after CHECK (.", 1, 30},
		{"PRIMARY without KEY", "CREATE TABLE t (a int PRIMARY (a))", "Expected KEY after PRIMARY.", 1, 31},
		{"NOT without NULL", "CREATE TABLE t (a int NOT)", "Expected NULL after NOT.", 1, 26},
		{"UNIQUE without columns", "CREATE TABLE t (a int, UNIQUE a)", "Expected a column list after UNIQUE.", 1, 31},
		{"CONSTRAINT name then nothing known", "CREATE TABLE t (\n  a int,\n  CONSTRAINT c FOO (a)\n)", "Expected PRIMARY KEY, UNIQUE, CHECK or FOREIGN KEY after the constraint name.", 3, 16},
		{"CONSTRAINT name on a column then a comma", "CREATE TABLE t (a int CONSTRAINT c, b int)", "Expected a constraint after the constraint name.", 1, 35},
		{"an odd action", "CREATE TABLE t (a int REFERENCES p (id) ON DELETE EXPLODE)", "Expected NO ACTION, RESTRICT, CASCADE, SET NULL or SET DEFAULT after ON DELETE.", 1, 51},
		{"ON something", "CREATE TABLE t (a int REFERENCES p (id) ON SELECT CASCADE)", "Expected DELETE or UPDATE after ON.", 1, 44},
		{"MATCH something", "CREATE TABLE t (a int REFERENCES p (id) MATCH NOTHING)", "Expected SIMPLE after MATCH.", 1, 47},
		{"a comment without IS", "CREATE TABLE t (a int);\nCOMMENT ON TABLE t 'x';", "Expected IS after the table name.", 2, 20},
		{"a comment without a string", "CREATE TABLE t (a int);\nCOMMENT ON TABLE t IS x;", "Expected a string after IS.", 2, 23},
		{"a comment on another table", "CREATE TABLE s.t (a int);\n\nCOMMENT ON TABLE s.other IS 'x';", "The comment names a different table than the CREATE TABLE.", 3, 18},
		{"a comment on another schema", "CREATE TABLE s.t (a int);\nCOMMENT ON TABLE other.t IS 'x';", "The comment names a different table than the CREATE TABLE.", 2, 18},
		{"a quoted name never closed", `CREATE TABLE "t (a int)`, "A quoted name is never closed.", 1, 14},
		{"a string never closed", "CREATE TABLE t (a text DEFAULT 'abc)", "A string is never closed.", 1, 32},
		{"a comment never closed", "CREATE TABLE t (a int) /* open", "A comment is never closed.", 1, 24},
		{"a nested comment never closed", "CREATE TABLE t (a int) /* open /* inner */", "A comment is never closed.", 1, 24},
		{"PRIMARY KEY on a missing column", "CREATE TABLE t (a int,\n  PRIMARY KEY (b))", "There is no column named b.", 2, 16},
		{"UNIQUE on a missing column", "CREATE TABLE t (a int,\n  UNIQUE (a, c))", "There is no column named c.", 2, 14},
		{"FOREIGN KEY on a missing column", "CREATE TABLE t (a int,\n  FOREIGN KEY (z) REFERENCES p (id))", "There is no column named z.", 2, 16},
		{"two columns of a name", "CREATE TABLE t (a int,\n  a text)", "Two columns are named a.", 2, 3},
		{"a constraint before the columns, on a column that never comes", "CREATE TABLE t (\n  UNIQUE (a, zz),\n  a int\n)", "There is no column named zz.", 2, 14},
		{"a broken column after an unknown one in a constraint: the first problem in the text", "CREATE TABLE t (UNIQUE (zz), a int DEFAULT)", "Expected an expression after DEFAULT.", 1, 43},

		{"two columns of a quoted name", `CREATE TABLE t (A int, "a" text)`, "Two columns are named a.", 1, 24},
	}
	for _, c := range cases {
		_, err := ParseCreateTable(c.sql)
		if err == nil {
			t.Errorf("%s: no error", c.name)
			continue
		}
		var pe *ParseError
		if !errors.As(err, &pe) {
			t.Errorf("%s: not a *ParseError: %v", c.name, err)
			continue
		}
		if !strings.Contains(pe.Message, c.want) || pe.Line != c.line || pe.Column != c.column {
			t.Errorf("%s:\ngot  %q at %d:%d\nwant %q at %d:%d", c.name, pe.Message, pe.Line, pe.Column, c.want, c.line, c.column)
		}
		if !strings.HasSuffix(pe.Message, ".") || strings.Contains(pe.Message, "line ") {
			t.Errorf("%s: the message must be one sentence without the position: %q", c.name, pe.Message)
		}
	}
}

// A CREATE TABLE with every feature, for the tests that cut it up.
const fullCreateTable = `/* every feature */
CREATE TABLE IF NOT EXISTS "My Schema"."Order ""Items""" ( -- the columns
  id bigint GENERATED BY DEFAULT AS IDENTITY (START WITH 1) PRIMARY KEY,
  order_id integer NOT NULL CONSTRAINT fk REFERENCES public.orders (id) MATCH SIMPLE ON DELETE CASCADE ON UPDATE SET NULL,
  sku text NOT NULL UNIQUE CHECK (sku <> 'é)'),
  qty integer NOT NULL DEFAULT 1,
  price numeric(12, 2) DEFAULT 0 NULL,
  note text COLLATE "C",
  tags text[] DEFAULT '{}'::text[],
  ok boolean DEFAULT current_setting('x') IS NOT NULL,
  made_at timestamp(3) with time zone NOT NULL DEFAULT now(),
  CONSTRAINT uq UNIQUE (order_id, sku),
  CHECK ((qty > 0) OR price IS NULL),
  FOREIGN KEY (sku, qty) REFERENCES skus (code, n) ON UPDATE RESTRICT ON DELETE SET DEFAULT
);

COMMENT ON TABLE "My Schema"."Order ""Items""" IS 'What''s in each order';
`

// checkNoPanic runs the parser on the SQL: no panic, and an error is a
// *ParseError with a position.
func checkNoPanic(t *testing.T, what, sql string) {
	t.Helper()
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("%s: panic %v\nin:\n%q", what, r, sql)
		}
	}()
	_, err := ParseCreateTable(sql)
	if err == nil {
		return
	}
	var pe *ParseError
	if !errors.As(err, &pe) {
		t.Fatalf("%s: not a *ParseError: %v\nin:\n%q", what, err, sql)
	}
	if pe.Line < 1 || pe.Column < 1 {
		t.Fatalf("%s: a position below 1: %v\nin:\n%q", what, err, sql)
	}
}

// Cut, mangled and random SQL never makes the parser panic.
func TestParseCreateTableNeverPanics(t *testing.T) {
	if _, err := ParseCreateTable(fullCreateTable); err != nil {
		t.Fatalf("the full SQL must parse: %v", err)
	}
	for i := 0; i <= len(fullCreateTable); i++ {
		checkNoPanic(t, "prefix", fullCreateTable[:i])
	}
	pieces := []string{
		"CREATE", "TABLE", "COMMENT", "ON", "IS", "IF NOT EXISTS", "(", ")", ",", ";", ".", "::", "[", "]",
		`"`, "'", "--", "/*", "*/", "\n", " ", "\t", "NOT", "NULL", "DEFAULT", "PRIMARY", "KEY", "UNIQUE",
		"CHECK", "REFERENCES", "FOREIGN", "CONSTRAINT", "GENERATED", "ALWAYS", "BY", "AS", "IDENTITY",
		"MATCH", "SIMPLE", "DELETE", "UPDATE", "SET", "CASCADE", "NO", "ACTION", "a", "b", "t", "p", "int",
		"text", "1", "1.5e3", ".5", "-", "<>", "é", "\xff", "$", "\\", "\x00",
	}
	r := rand.New(rand.NewSource(7))
	for n := 0; n < 2000; n++ {
		var b strings.Builder
		for k := r.Intn(40); k >= 0; k-- {
			b.WriteString(pieces[r.Intn(len(pieces))])
		}
		checkNoPanic(t, "random", b.String())
	}
	raw := []byte(fullCreateTable)
	for i := range raw {
		mangled := append([]byte(nil), raw...)
		mangled[i] = byte(r.Intn(256))
		checkNoPanic(t, "mangled", string(mangled))
	}
}

// Against SPYDB_TEST_DATABASE: a hand-written CREATE TABLE, parsed and then
// made through CreateTable, comes back from the catalogs as written.
func TestParseThenCreateTable(t *testing.T) {
	s := editFixture(t)
	ctx := t.Context()
	exec(t, s, "CREATE TABLE "+testSchema+".parents (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL)")
	parsed := mustParse(t, `
-- the children of the parents
create table `+testSchema+`.children (
  id bigint generated by default as identity primary key,
  parent_id integer not null references `+testSchema+`.parents (id) on delete cascade,
  name text not null default 'new' check (name <> ''),
  rank integer, /* no rank is fine */
  unique (parent_id, name),
  check (rank IS NULL OR rank > 0)
);
comment on table `+testSchema+`.children is 'the children';
`)
	if err := s.CreateTable(ctx, parsed); err != nil {
		t.Fatal(err)
	}
	d, err := s.DescribeTable(ctx, testSchema, "children")
	if err != nil {
		t.Fatal(err)
	}
	if d.Comment != "the children" || len(d.Columns) != 4 {
		t.Fatalf("described: %+v", d)
	}
	id, parent, name, rank := d.Columns[0], d.Columns[1], d.Columns[2], d.Columns[3]
	if !id.PrimaryKey || id.Identity != "by default" || id.Type != "bigint" || id.Nullable {
		t.Errorf("id: %+v", id)
	}
	if parent.Nullable || parent.Type != "integer" {
		t.Errorf("parent_id: %+v", parent)
	}
	if name.Nullable || name.Default != "'new'::text" {
		t.Errorf("name: %+v", name)
	}
	if !rank.Nullable || rank.Default != "" {
		t.Errorf("rank: %+v", rank)
	}
	cons := table(t, s, `SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = '`+testSchema+`.children'::regclass ORDER BY contype, conname`)
	joined := strings.Join(cons, "\n")
	for _, want := range []string{
		`CHECK ((name <> ''::text))`,
		`CHECK (((rank IS NULL) OR (rank > 0)))`,
		`FOREIGN KEY (parent_id) REFERENCES ` + testSchema + `.parents(id) ON DELETE CASCADE`,
		`PRIMARY KEY (id)`,
		`UNIQUE (parent_id, name)`,
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("no constraint %q in:\n%s", want, joined)
		}
	}
}
