// Package findvalue holds what "Find a value in every table" shares across
// the engines: what a typed value looks like (its Shape), the limits that
// keep a search gentle on a big database, and the slots that let at most a
// few of its queries run at once. Each engine decides on its own which of
// its column types can hold a value of a shape.
package findvalue

import (
	"context"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Shape is what a typed value looks like. It decides which columns can
// hold it: a UUID can be in a uuid column or a text column, never in a
// number column.
type Shape int

const (
	Text    Shape = iota // anything else: only text columns can hold it
	Integer              // 42, -7: integer, decimal and text columns
	Decimal              // 3.14, 1e5: decimal, float and text columns
	UUID                 // 8-4-4-4-12 hex digits: uuid and text columns
)

func (s Shape) String() string {
	switch s {
	case Integer:
		return "integer"
	case Decimal:
		return "decimal"
	case UUID:
		return "uuid"
	}
	return "text"
}

var (
	uuidText    = regexp.MustCompile(`^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$`)
	integerText = regexp.MustCompile(`^[+-]?[0-9]+$`)
	decimalText = regexp.MustCompile(`^[+-]?([0-9]+\.[0-9]*|\.[0-9]+|[0-9]+)([eE][+-]?[0-9]+)?$`)
	hexText     = regexp.MustCompile(`^[0-9A-Fa-f-]+$`)
)

// ShapeOf says what value looks like. The value is taken as it is: Clean
// trims it first.
func ShapeOf(value string) Shape {
	switch {
	case uuidText.MatchString(value):
		return UUID
	case integerText.MatchString(value):
		return Integer
	case decimalText.MatchString(value):
		return Decimal
	}
	return Text
}

// HexPart says whether value can be a part of a UUID's text (only hex
// digits and hyphens), so a part match also looks in uuid columns.
func HexPart(value string) bool {
	return hexText.MatchString(value)
}

// Clean is the value as the search uses it: without spaces at its ends (a
// PAN copied from a document often has one).
func Clean(value string) string {
	return strings.TrimSpace(value)
}

const (
	// DefaultRowLimit is the size above which a table is searched only in
	// its indexed columns: a column without an index means a read of every row.
	DefaultRowLimit = 200_000
	// DefaultTimeout is how long one query may run before the database stops it.
	DefaultTimeout = 5 * time.Second
	// MaxTimeout is the longest time limit a caller can ask for.
	MaxTimeout = 60 * time.Second
	// CountCap is where a count stops: 1001 means "1,000+".
	CountCap = 1001
	// Parallel is how many search queries can run at once on one connection.
	Parallel = 3
)

// Limits are the size limit and the time limit a search uses, with the
// defaults for zero values.
func Limits(rowLimit int64, timeoutMs int) (int64, time.Duration) {
	if rowLimit <= 0 {
		rowLimit = DefaultRowLimit
	}
	timeout := time.Duration(timeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	if timeout > MaxTimeout {
		timeout = MaxTimeout
	}
	return rowLimit, timeout
}

// EscapeLike makes %, _ and \ in a value match themselves in LIKE / ILIKE.
func EscapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// Contains is the ILIKE pattern for a value anywhere in the text.
func Contains(value string) string {
	return "%" + EscapeLike(value) + "%"
}

// Slots lets at most Parallel search queries run at once. The zero value
// is ready to use.
type Slots struct {
	once sync.Once
	ch   chan struct{}
}

// Take waits for a free slot, or for ctx to end. Call the release function
// it returns when the query is done.
func (s *Slots) Take(ctx context.Context) (release func(), err error) {
	s.once.Do(func() { s.ch = make(chan struct{}, Parallel) })
	select {
	case s.ch <- struct{}{}:
		return func() { <-s.ch }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
