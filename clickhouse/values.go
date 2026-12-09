package clickhouse

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// checkValue refuses text that ClickHouse would read as another value
// without an error, so an edit, a new row or a filter never stores or
// matches something other than what was typed:
//   - a date that isn't one: 2024-13-45 reads as 1970-01-01 and 2024-02-30
//     as 2024-03-01, so dates and times must be real ones, written as the
//     grid shows them (YYYY-MM-DD, YYYY-MM-DD hh:mm:ss[.fraction]);
//   - more decimals than a Decimal keeps: 12.345 into Decimal(10, 2) reads
//     as 12.34;
//   - more decimals than a DateTime64 keeps (its precision);
//   - a float out of range: 1e999 reads as inf.
//
// Everything else ClickHouse checks itself (accurateCast refuses 200 for
// Int8, abc for a number, a bad UUID, an unknown Enum name, text too long
// for a FixedString). typ may be Nullable or LowCardinality: the type
// inside is what counts.
func checkValue(typ, value string) error {
	t := baseType(typ)
	switch {
	case t == "Date" || t == "Date32":
		if _, err := time.Parse("2006-01-02", value); err != nil {
			return fmt.Errorf("%s isn't a date: write it as YYYY-MM-DD (ClickHouse would store another date)", strconv.Quote(value))
		}
	case strings.HasPrefix(t, "DateTime64"):
		return checkDateTime(value, dateTime64Precision(t))
	case strings.HasPrefix(t, "DateTime"):
		return checkDateTime(value, 0)
	case strings.HasPrefix(t, "Decimal"):
		scale, ok := decimalScale(t)
		if !ok {
			return nil
		}
		if n := decimals(value); n > scale {
			return fmt.Errorf("%s has %d decimals, but %s keeps %d (ClickHouse would cut the rest off)", value, n, t, scale)
		}
	case t == "Float32" || t == "Float64":
		bits := 64
		if t == "Float32" {
			bits = 32
		}
		if _, err := strconv.ParseFloat(strings.TrimSpace(value), bits); err != nil && errors.Is(err, strconv.ErrRange) {
			return fmt.Errorf("%s is out of range for %s (ClickHouse would store inf or 0)", value, t)
		}
	}
	return nil
}

// checkDateTime: a real date and time, as YYYY-MM-DD or YYYY-MM-DD
// hh:mm:ss with at most precision decimals of a second.
func checkDateTime(value string, precision int) error {
	whole, fraction, hasFraction := strings.Cut(value, ".")
	_, errDate := time.Parse("2006-01-02", whole)
	_, errTime := time.Parse("2006-01-02 15:04:05", whole)
	if (errDate != nil && errTime != nil) || (hasFraction && errTime != nil) {
		return fmt.Errorf("%s isn't a date and time: write it as YYYY-MM-DD hh:mm:ss (ClickHouse would store another time)", strconv.Quote(value))
	}
	if hasFraction {
		if fraction == "" || strings.Trim(fraction, "0123456789") != "" {
			return fmt.Errorf("%s isn't a date and time: the part after the point must be digits", strconv.Quote(value))
		}
		if n := len(strings.TrimRight(fraction, "0")); n > precision {
			return fmt.Errorf("%s has %d decimals of a second, but this column keeps %d (ClickHouse would cut the rest off)", value, n, precision)
		}
	}
	return nil
}

var (
	decimalWithScale = regexp.MustCompile(`^Decimal\(\s*\d+\s*,\s*(\d+)\s*\)$`)
	decimalN         = regexp.MustCompile(`^Decimal(32|64|128|256)\(\s*(\d+)\s*\)$`)
	decimalP         = regexp.MustCompile(`^Decimal\(\s*\d+\s*\)$`) // Decimal(P): scale 0
	dateTime64       = regexp.MustCompile(`^DateTime64\(\s*(\d+)`)
)

// decimalScale is the S of Decimal(P, S) or DecimalN(S) (0 for
// Decimal(P)), through Nullable and LowCardinality.
func decimalScale(t string) (int, bool) {
	t = baseType(t)
	if m := decimalWithScale.FindStringSubmatch(t); m != nil {
		n, err := strconv.Atoi(m[1])
		return n, err == nil
	}
	if m := decimalN.FindStringSubmatch(t); m != nil {
		n, err := strconv.Atoi(m[2])
		return n, err == nil
	}
	if decimalP.MatchString(t) {
		return 0, true
	}
	return 0, false
}

// dateTime64Precision is the P of DateTime64(P[, timezone]).
func dateTime64Precision(t string) int {
	if m := dateTime64.FindStringSubmatch(t); m != nil {
		if n, err := strconv.Atoi(m[1]); err == nil {
			return n
		}
	}
	return 3
}

// decimals is how many digits a plain decimal number has after its point,
// trailing zeros not counted (1.50 has 1). A number written otherwise (an
// exponent) counts as 0: ClickHouse checks it.
func decimals(value string) int {
	v := strings.TrimSpace(value)
	if strings.ContainsAny(v, "eE") {
		return 0
	}
	_, fraction, ok := strings.Cut(v, ".")
	if !ok {
		return 0
	}
	return len(strings.TrimRight(fraction, "0"))
}

// checkCompound asks ClickHouse how it reads an Array, Map or Tuple value,
// and refuses one it would store differently from what was typed: inside
// them ClickHouse wraps numbers ([300] into Array(Int8) reads as [44]) and
// moves dates (['2024-13-45'] reads as ['1970-01-01']) without an error.
// The text must match ClickHouse's own (as the grid shows it), spaces
// outside quotes aside. JSON and other dynamic types are left to
// ClickHouse: it keeps what it reads there.
func checkCompound(ctx context.Context, c *client, typ, value string) error {
	if !compound(typ) || dynamic(typ) {
		return nil
	}
	p := &params{}
	rows, _, err := c.rows(ctx, request{sql: "SELECT toString(" + p.addTyped(value, typ) + ")", params: p.m, settings: map[string]string{"readonly": "1"}})
	if err != nil {
		return errors.New(sentenceless(toQueryError(err).Error()))
	}
	if len(rows) != 1 || len(rows[0]) != 1 || rows[0][0] == nil {
		return nil
	}
	if stored := *rows[0][0]; withoutSpaces(stored) != withoutSpaces(value) {
		return fmt.Errorf("ClickHouse would store %s for %s: check each value fits %s (write it as ClickHouse shows it)", stored, value, typ)
	}
	return nil
}

// withoutSpaces is text without the spaces outside its quoted parts.
func withoutSpaces(text string) string {
	var sb strings.Builder
	var quote rune
	escaped := false
	for _, r := range text {
		switch {
		case quote != 0:
			sb.WriteRune(r)
			if escaped {
				escaped = false
			} else if r == '\\' {
				escaped = true
			} else if r == quote {
				quote = 0
			}
		case r == '\'' || r == '"':
			quote = r
			sb.WriteRune(r)
		case r == ' ' || r == '\t' || r == '\n' || r == '\r':
		default:
			sb.WriteRune(r)
		}
	}
	return sb.String()
}

// sentenceless is a message without its final period, to go inside another sentence.
func sentenceless(s string) string { return strings.TrimSuffix(strings.TrimSpace(s), ".") }
