// Package sheetfile reads a sheet of an Excel workbook (.xlsx, .xlsm) row
// by row, as text a database reads back exactly: raw values (no thousands
// separators or rounding from the cell's number format), true / false for
// boolean cells, and ISO dates and times for numbers shown with a date or
// time format. Postgres's import (postgres/importer.go) and the DuckDB file
// workspace (filesdb/) both read sheets with it.
package sheetfile

import (
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode"

	"github.com/xuri/excelize/v2"
)

// Kind is what a cell's number format shows: a plain number, a date, a date
// and time, or a time of day.
type Kind int

const (
	Plain Kind = iota
	Date
	DateTime
	Time
)

// XLSX reads one sheet; Read returns io.EOF after the last row.
type XLSX struct {
	f        *excelize.File
	sheet    string
	sheets   []string
	rows     [][]string
	next     int
	date1904 bool
	kinds    map[int]Kind // per style
}

// Open opens path and reads sheet ("" for the first one) into memory.
func Open(path, sheet string) (*XLSX, error) {
	f, err := excelize.OpenFile(path)
	if err != nil {
		return nil, fmt.Errorf("Can't read the Excel file: %v", err)
	}
	sheets := f.GetSheetList()
	if len(sheets) == 0 {
		f.Close()
		return nil, errors.New("The Excel file has no sheets.")
	}
	if sheet == "" {
		sheet = sheets[0]
	} else if idx, _ := f.GetSheetIndex(sheet); idx < 0 {
		f.Close()
		return nil, fmt.Errorf("The file has no sheet %q.", sheet)
	}
	rows, err := f.GetRows(sheet, excelize.Options{RawCellValue: true})
	if err != nil {
		f.Close()
		return nil, fmt.Errorf("Can't read sheet %q: %v", sheet, err)
	}
	x := &XLSX{f: f, sheet: sheet, sheets: sheets, rows: rows, kinds: map[int]Kind{}}
	if props, err := f.GetWorkbookProps(); err == nil && props.Date1904 != nil {
		x.date1904 = *props.Date1904
	}
	return x, nil
}

// Sheets is every sheet of the workbook, in order; Sheet the one being read.
func (x *XLSX) Sheets() []string { return x.sheets }
func (x *XLSX) Sheet() string    { return x.sheet }

// Rows is how many rows the sheet has (blank rows at its end not counted).
func (x *XLSX) Rows() int { return len(x.rows) }

func (x *XLSX) Close() error { return x.f.Close() }

// Read returns the next row, each cell converted (Cell).
func (x *XLSX) Read() ([]string, error) {
	if x.next >= len(x.rows) {
		return nil, io.EOF
	}
	row := x.rows[x.next]
	x.next++
	out := make([]string, len(row))
	for j, v := range row {
		out[j] = x.cell(x.next, j+1, v)
	}
	return out, nil
}

// cell converts one raw value: true/false for boolean cells, ISO dates and
// times for numbers shown with a date or time format.
func (x *XLSX) cell(row, col int, raw string) string {
	if raw == "" {
		return raw
	}
	serial, err := strconv.ParseFloat(raw, 64)
	if err != nil {
		return raw // text, or an error value like #DIV/0!
	}
	name, err := excelize.CoordinatesToCellName(col, row)
	if err != nil {
		return raw
	}
	if raw == "0" || raw == "1" {
		if t, err := x.f.GetCellType(x.sheet, name); err == nil && t == excelize.CellTypeBool {
			return map[string]string{"0": "false", "1": "true"}[raw]
		}
	}
	style, err := x.f.GetCellStyle(x.sheet, name)
	if err != nil {
		return raw
	}
	kind, ok := x.kinds[style]
	if !ok {
		kind = Plain
		if st, err := x.f.GetStyle(style); err == nil {
			custom := ""
			if st.CustomNumFmt != nil {
				custom = *st.CustomNumFmt
			}
			kind = FormatKind(st.NumFmt, custom)
		}
		x.kinds[style] = kind
	}
	if kind == Plain {
		return raw
	}
	t, err := excelize.ExcelDateToTime(serial, x.date1904)
	if err != nil {
		return raw
	}
	whole := serial == float64(int64(serial))
	switch {
	case kind == Time:
		return t.Format("15:04:05")
	case kind == Date && whole:
		return t.Format("2006-01-02")
	case t.Nanosecond() != 0:
		return t.Format("2006-01-02 15:04:05.000")
	default:
		return t.Format("2006-01-02 15:04:05")
	}
}

// FormatKind tells date, date-time and time number formats from the rest:
// Excel's built-in format ids, or a custom format's letters.
func FormatKind(id int, custom string) Kind {
	switch {
	case id == 22:
		return DateTime
	case id >= 14 && id <= 17, id >= 27 && id <= 31, id >= 34 && id <= 36, id >= 50 && id <= 58:
		return Date
	case id >= 18 && id <= 21, id == 32, id == 33, id >= 45 && id <= 47:
		return Time
	case custom == "":
		return Plain
	}
	// Drop quoted text, escaped characters and [colour]/[$-locale] parts.
	var b strings.Builder
	quoted := false
	for i := 0; i < len(custom); i++ {
		c := custom[i]
		switch {
		case c == '"':
			quoted = !quoted
		case quoted:
		case c == '\\' || c == '_' || c == '*':
			i++
		case c == '[':
			end := strings.IndexByte(custom[i:], ']')
			if end < 0 {
				i = len(custom)
				continue
			}
			inner := strings.ToLower(custom[i+1 : i+end])
			if strings.Trim(inner, "hms") == "" { // [h], [mm], [ss]: elapsed time
				b.WriteString(inner)
			}
			i += end
		default:
			b.WriteByte(byte(unicode.ToLower(rune(c))))
		}
	}
	f := b.String()
	date := strings.ContainsAny(f, "yd")
	clock := strings.ContainsAny(f, "hs")
	switch {
	case date && clock:
		return DateTime
	case date:
		return Date
	case clock:
		return Time
	}
	return Plain
}

// SnakeName turns a header into a column name: lower case, words joined by _
// ("CUSTOMER ID" → customer_id, "Amount (₹)" → amount). The Postgres
// importer and the Files workspace name columns so, to need no quotes in SQL.
func SnakeName(s string) string {
	var b strings.Builder
	underscore := false
	for _, r := range strings.TrimSpace(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || unicode.IsMark(r) { // marks: vowel signs, accents
			if underscore && b.Len() > 0 {
				b.WriteByte('_')
			}
			underscore = false
			b.WriteRune(unicode.ToLower(r))
		} else {
			underscore = true
		}
	}
	return b.String()
}
