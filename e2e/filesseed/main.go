// Command filesseed makes the files the Files end-to-end test opens
// (e2e/duckdb.mjs), and reads a DuckDB database file back to check what the
// app wrote, on every system:
//
//	filesseed make <dir>              (sales.csv, people.json, events.parquet, data.tsv, latin1.csv, book.xlsx, shop.duckdb, notes.docx)
//	filesseed query <file.duckdb> <sql>   (the rows, one a line, values split by " | ", NULL as NULL; read-only)
//
// It only writes in <dir>.
package main

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	_ "github.com/duckdb/duckdb-go/v2"
	"github.com/xuri/excelize/v2"
)

func main() {
	if len(os.Args) < 3 {
		fail("usage: filesseed make <dir> | filesseed query <file.duckdb> <sql>")
	}
	switch os.Args[1] {
	case "make":
		makeFiles(os.Args[2])
	case "query":
		if len(os.Args) < 4 {
			fail("query needs a file and the SQL")
		}
		query(os.Args[2], os.Args[3])
	default:
		fail("no command " + os.Args[1])
	}
}

func fail(msg string) {
	fmt.Fprintln(os.Stderr, msg)
	os.Exit(1)
}

func check(err error) {
	if err != nil {
		fail(err.Error())
	}
}

func write(dir, name string, data []byte) string {
	path := filepath.Join(dir, name)
	check(os.WriteFile(path, data, 0o644))
	return path
}

func makeFiles(dir string) {
	check(os.MkdirAll(dir, 0o755))
	// 12 sales: id, name (one with a comma, in quotes), amount (one empty), day.
	var csv strings.Builder
	csv.WriteString("id,name,amount,day\n")
	names := []string{"Ann", "Bob", "\"Cy, Jr\"", "Dee", "Eve", "Fay", "Gus", "Hal", "Ivy", "Jon", "Kim", "Lou"}
	for i, n := range names {
		amount := fmt.Sprintf("%d.5", (i+1)*10)
		if i == 1 {
			amount = ""
		}
		fmt.Fprintf(&csv, "%d,%s,%s,2024-01-%02d\n", i+1, n, amount, i+1)
	}
	write(dir, "sales.csv", []byte(csv.String()))
	write(dir, "people.json", []byte(`[{"id": 1, "name": "Asha", "tags": ["a", "b"], "addr": {"city": "Pune"}}, {"id": 2, "name": "Ravi", "tags": [], "addr": null}, {"id": 3, "name": "Meera", "tags": ["c"], "addr": {"city": "Goa"}}]`))
	write(dir, "data.tsv", []byte("code\tlabel\nA1\tfirst one\nB2\tsecond one\n"))
	write(dir, "latin1.csv", append([]byte("city,note\nParis,caf"), 0xe9, '\n'))
	write(dir, "notes.docx", []byte("not a table"))

	// An Excel workbook with two sheets and an empty one.
	f := excelize.NewFile()
	f.SetSheetName("Sheet1", "Q1")
	f.SetSheetRow("Q1", "A1", &[]any{"region", "revenue"})
	f.SetSheetRow("Q1", "A2", &[]any{"North", 120})
	f.SetSheetRow("Q1", "A3", &[]any{"South", 80})
	f.NewSheet("Q2")
	f.SetSheetRow("Q2", "A1", &[]any{"region", "revenue"})
	f.SetSheetRow("Q2", "A2", &[]any{"East", 55})
	f.NewSheet("Empty")
	check(f.SaveAs(filepath.Join(dir, "book.xlsx")))

	// Parquet (2,500 events) and a DuckDB database, written by DuckDB itself.
	db, err := sql.Open("duckdb", "")
	check(err)
	parquet := filepath.Join(dir, "events.parquet")
	_, err = db.Exec(fmt.Sprintf(`COPY (SELECT i AS id, 'kind ' || (i %% 3) AS kind, TIMESTAMP '2024-01-01' + INTERVAL (i) MINUTE AS at FROM range(1, 2501) t(i)) TO '%s' (FORMAT parquet)`, quote(parquet)))
	check(err)
	db.Close()
	shop := filepath.Join(dir, "shop.duckdb")
	os.Remove(shop)
	db, err = sql.Open("duckdb", shop)
	check(err)
	_, err = db.Exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, name VARCHAR NOT NULL, price DECIMAL(8,2)); INSERT INTO items VALUES (1, 'pen', 1.50), (2, 'book', 12.00), (3, 'bag', NULL)`)
	check(err)
	check(db.Close())
	fmt.Println(dir)
}

func quote(s string) string { return strings.ReplaceAll(s, "'", "''") }

func query(file, q string) {
	db, err := sql.Open("duckdb", file+"?access_mode=read_only")
	check(err)
	defer db.Close()
	rows, err := db.Query("SELECT COLUMNS(*)::VARCHAR FROM (\n" + q + "\n)") // every value as DuckDB writes it
	check(err)
	defer rows.Close()
	cols, err := rows.Columns()
	check(err)
	for rows.Next() {
		vals := make([]sql.NullString, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		check(rows.Scan(ptrs...))
		out := make([]string, len(cols))
		for i, v := range vals {
			if v.Valid {
				out[i] = v.String
			} else {
				out[i] = "NULL"
			}
		}
		fmt.Println(strings.Join(out, " | "))
	}
	check(rows.Err())
}
