package filesdb

import (
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/duckdb/duckdb-go/v2"
)

// textOf writes a query result's value as text, as DuckDB's CAST(… AS
// VARCHAR) writes it (so a query and a table tab show the same thing):
// typ is the column's type as DuckDB names it. nil is NULL.
func textOf(v any, typ string) *string {
	if v == nil {
		return nil
	}
	s := valueText(v, typ, false)
	return &s
}

// valueText is one value as text, typ its DuckDB type (as DuckDB names
// it; "" when unknown); nested is true inside a list, struct or map, where
// DuckDB quotes text that would read back wrong.
func valueText(v any, typ string, nested bool) string {
	upper := strings.ToUpper(typ)
	quote := func(s string) string {
		if nested {
			return nestedQuote(s)
		}
		return s
	}
	switch x := v.(type) {
	case nil:
		return "NULL"
	case string:
		return quote(x)
	case bool:
		if x {
			return "true"
		}
		return "false"
	case int8, int16, int32, int64, int, uint8, uint16, uint32, uint64, uint:
		return fmt.Sprint(x)
	case float32:
		return floatText(float64(x), 32)
	case float64:
		return floatText(x, 64)
	case *big.Int:
		return x.String()
	case duckdb.Decimal:
		return decimalText(x)
	case time.Time:
		return quote(timeText(x, upper))
	case duckdb.Interval:
		return intervalText(x)
	case []byte:
		if strings.HasPrefix(upper, "UUID") && len(x) == 16 {
			return fmt.Sprintf("%x-%x-%x-%x-%x", x[0:4], x[4:6], x[6:8], x[8:10], x[10:16])
		}
		return quote(blobText(x))
	case duckdb.UUID:
		b := x[:]
		return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
	case []any:
		if strings.HasPrefix(upper, "JSON") {
			b, _ := json.Marshal(x)
			return string(b)
		}
		inner := elementType(typ)
		parts := make([]string, len(x))
		for i, e := range x {
			parts[i] = valueText(e, inner, true)
		}
		return "[" + strings.Join(parts, ", ") + "]"
	case duckdb.OrderedMap:
		return mapText(&x, typ)
	case *duckdb.OrderedMap:
		return mapText(x, typ)
	case duckdb.Map:
		keys := make([]string, 0, len(x))
		vals := map[string]string{}
		for k, val := range x {
			ks := valueText(k, "", true)
			keys = append(keys, ks)
			vals[ks] = valueText(val, "", true)
		}
		sort.Strings(keys)
		parts := make([]string, len(keys))
		for i, k := range keys {
			parts[i] = k + "=" + vals[k]
		}
		return "{" + strings.Join(parts, ", ") + "}"
	case map[string]any:
		if strings.HasPrefix(upper, "JSON") {
			b, _ := json.Marshal(x)
			return string(b)
		}
		return structText(x, typ)
	case duckdb.Union:
		return valueText(x.Value, "", nested)
	case json.Number:
		return x.String()
	}
	if strings.HasPrefix(upper, "JSON") {
		if b, err := json.Marshal(v); err == nil {
			return string(b)
		}
	}
	return fmt.Sprint(v)
}

// floatText is a float as DuckDB writes it (as Python's repr does): the
// shortest digits that read back as the same number, 100.0 with its .0,
// and an exponent below 1e-4 or from 1e16 (1e+16, 1e-05); inf, -inf, nan.
func floatText(f float64, bits int) string {
	switch {
	case math.IsInf(f, 1):
		return "inf"
	case math.IsInf(f, -1):
		return "-inf"
	case math.IsNaN(f):
		return "nan"
	}
	e := strconv.FormatFloat(f, 'e', -1, bits) // d.ddde±XX
	at := strings.IndexByte(e, 'e')
	exp, _ := strconv.Atoi(e[at+1:])
	if exp < -4 || exp >= 16 {
		mant := e[:at]
		sign := "+"
		if exp < 0 {
			sign, exp = "-", -exp
		}
		return fmt.Sprintf("%se%s%02d", mant, sign, exp)
	}
	out := strconv.FormatFloat(f, 'f', -1, bits)
	if !strings.ContainsAny(out, ".") {
		out += ".0"
	}
	return out
}

// decimalText is a DECIMAL with exactly its scale's digits: 12.30, 0.00.
func decimalText(d duckdb.Decimal) string {
	if d.Value == nil {
		return "0"
	}
	digits := new(big.Int).Abs(d.Value).String()
	sign := ""
	if d.Value.Sign() < 0 {
		sign = "-"
	}
	scale := int(d.Scale)
	if scale == 0 {
		return sign + digits
	}
	for len(digits) <= scale {
		digits = "0" + digits
	}
	return sign + digits[:len(digits)-scale] + "." + digits[len(digits)-scale:]
}

// timeText writes a DATE, TIME or TIMESTAMP as DuckDB does: 2024-01-02,
// 10:11:12.5, 2024-01-02 03:04:05.123456; a TIMESTAMPTZ in this computer's
// time zone with its offset (+05:30), as DuckDB's session shows it.
func timeText(t time.Time, typ string) string {
	frac := func(t time.Time) string {
		if t.Nanosecond() == 0 {
			return ""
		}
		us := fmt.Sprintf("%06d", t.Nanosecond()/1000)
		return "." + strings.TrimRight(us, "0")
	}
	switch {
	case typ == "DATE":
		return t.Format("2006-01-02")
	case strings.HasPrefix(typ, "TIME WITH TIME ZONE") || typ == "TIMETZ":
		return t.Format("15:04:05") + frac(t) + offsetText(t)
	case typ == "TIME":
		return t.Format("15:04:05") + frac(t)
	case strings.HasPrefix(typ, "TIMESTAMP WITH TIME ZONE") || typ == "TIMESTAMPTZ":
		l := t.Local()
		return l.Format("2006-01-02 15:04:05") + frac(l) + offsetText(l)
	}
	return t.UTC().Format("2006-01-02 15:04:05") + frac(t)
}

// offsetText is a zone offset as DuckDB writes it: +05:30, -08, +00.
func offsetText(t time.Time) string {
	_, off := t.Zone()
	sign := "+"
	if off < 0 {
		sign, off = "-", -off
	}
	h, m := off/3600, off%3600/60
	if m == 0 {
		return fmt.Sprintf("%s%02d", sign, h)
	}
	return fmt.Sprintf("%s%02d:%02d", sign, h, m)
}

// intervalText writes an INTERVAL as DuckDB does: 1 year 2 months 3 days 04:05:06.5.
func intervalText(iv duckdb.Interval) string {
	var parts []string
	unit := func(n int64, one, many string) {
		if n == 0 {
			return
		}
		if n == 1 || n == -1 {
			parts = append(parts, fmt.Sprintf("%d %s", n, one))
		} else {
			parts = append(parts, fmt.Sprintf("%d %s", n, many))
		}
	}
	unit(int64(iv.Months/12), "year", "years")
	unit(int64(iv.Months%12), "month", "months")
	unit(int64(iv.Days), "day", "days")
	if iv.Micros != 0 {
		us := iv.Micros
		sign := ""
		if us < 0 {
			sign, us = "-", -us
		}
		h, m, sec, rest := us/3_600_000_000, us/60_000_000%60, us/1_000_000%60, us%1_000_000
		t := fmt.Sprintf("%s%02d:%02d:%02d", sign, h, m, sec)
		if rest != 0 {
			t += "." + strings.TrimRight(fmt.Sprintf("%06d", rest), "0")
		}
		parts = append(parts, t)
	}
	if len(parts) == 0 {
		return "00:00:00"
	}
	return strings.Join(parts, " ")
}

// blobText writes a BLOB as DuckDB does: printable ASCII as it is, any
// other byte as \xHH.
func blobText(b []byte) string {
	var sb strings.Builder
	for _, c := range b {
		if c >= 32 && c < 127 && c != '\\' && c != '\'' && c != '"' {
			sb.WriteByte(c)
		} else {
			fmt.Fprintf(&sb, `\x%02X`, c)
		}
	}
	return sb.String()
}

func mapText(m *duckdb.OrderedMap, typ string) string {
	kt, vt := "", ""
	if parts := typeArgs(typ, "MAP"); len(parts) == 2 {
		kt, vt = parts[0], parts[1]
	}
	keys, vals := m.Keys(), m.Values()
	parts := make([]string, len(keys))
	for i := range keys {
		parts[i] = valueText(keys[i], kt, true) + "=" + valueText(vals[i], vt, true)
	}
	return "{" + strings.Join(parts, ", ") + "}"
}

// structText writes a STRUCT as DuckDB does, {'a': 1, 'b': x}, its fields in
// the type's order (a Go map has none), each written as its own type.
func structText(m map[string]any, typ string) string {
	fields := structFields(typ)
	if len(fields) != len(m) {
		fields = fields[:0]
		for k := range m {
			fields = append(fields, [2]string{k, ""})
		}
		sort.Slice(fields, func(i, j int) bool { return fields[i][0] < fields[j][0] })
	}
	parts := make([]string, 0, len(fields))
	for _, f := range fields {
		parts = append(parts, "'"+strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(f[0])+"': "+valueText(m[f[0]], f[1], true))
	}
	return "{" + strings.Join(parts, ", ") + "}"
}

// structFields reads STRUCT("a" INTEGER, b VARCHAR, …): each field's name
// and type, in order.
func structFields(typ string) [][2]string {
	var out [][2]string
	for _, part := range typeArgs(typ, "STRUCT") {
		name, rest := "", ""
		if strings.HasPrefix(part, `"`) {
			var b strings.Builder
			i := 1
			for i < len(part) {
				if part[i] == '"' {
					if i+1 < len(part) && part[i+1] == '"' {
						b.WriteByte('"')
						i += 2
						continue
					}
					break
				}
				b.WriteByte(part[i])
				i++
			}
			name, rest = b.String(), strings.TrimSpace(part[min(i+1, len(part)):])
		} else if sp := strings.IndexByte(part, ' '); sp > 0 {
			name, rest = part[:sp], strings.TrimSpace(part[sp+1:])
		} else {
			name = part
		}
		out = append(out, [2]string{name, rest})
	}
	return out
}

// typeArgs splits KIND(a, b(c, d), …) into its top-level arguments.
func typeArgs(typ, kind string) []string {
	t := strings.TrimSpace(typ)
	if len(t) < len(kind)+2 || !strings.EqualFold(t[:len(kind)+1], kind+"(") || !strings.HasSuffix(t, ")") {
		return nil
	}
	inner := t[len(kind)+1 : len(t)-1]
	var parts []string
	depth, start, inQuote := 0, 0, false
	for i := 0; i < len(inner); i++ {
		switch c := inner[i]; {
		case c == '"':
			inQuote = !inQuote
		case inQuote:
		case c == '(' || c == '[':
			depth++
		case c == ')' || c == ']':
			depth--
		case c == ',' && depth == 0:
			parts = append(parts, strings.TrimSpace(inner[start:i]))
			start = i + 1
		}
	}
	return append(parts, strings.TrimSpace(inner[start:]))
}

// nestedQuote is text inside a list, struct or map as DuckDB writes it:
// as it is, or in quotes (with \' and \\ inside) when it would read back
// wrong: empty, space at either end, a character that means something in
// nested text, or the word NULL.
func nestedQuote(s string) string {
	needs := s == "" || strings.TrimSpace(s) != s || strings.EqualFold(s, "null") ||
		strings.ContainsAny(s, ",:='\"[]{}()\\")
	if !needs {
		return s
	}
	return "'" + strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(s) + "'"
}

// elementType is the type of a list's items: INTEGER[] → INTEGER.
func elementType(typ string) string {
	if strings.HasSuffix(typ, "[]") {
		return strings.TrimSuffix(typ, "[]")
	}
	if strings.HasSuffix(typ, "]") {
		if at := strings.LastIndexByte(typ, '['); at > 0 {
			return typ[:at]
		}
	}
	return ""
}
