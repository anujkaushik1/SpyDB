// Package inlist reads the value of an "in" filter: the values a column
// must be one of, separated by commas.
package inlist

import "strings"

// Split is the values in s, which are separated by commas. Spaces around
// a value are dropped, and so are empty values ("1,,2" is two values). A
// value in double or single quotes keeps its commas and spaces ("Smith,
// John"), and a doubled quote inside it is one quote ("say ""hi"""). A
// quote only counts at the start of a value, so O'Brien is itself. Quotes
// are the only way to list the empty string: "".
func Split(s string) []string {
	var values []string
	for s != "" {
		s = strings.TrimLeft(s, " \t\r\n")
		if s == "" {
			break
		}
		var value string
		var quoted bool
		if s[0] == '"' || s[0] == '\'' {
			value, s = readQuoted(s)
			quoted = true
			// Up to the comma after the closing quote, anything is ignored.
			if i := strings.IndexByte(s, ','); i >= 0 {
				s = s[i+1:]
			} else {
				s = ""
			}
		} else if i := strings.IndexByte(s, ','); i >= 0 {
			value, s = strings.TrimSpace(s[:i]), s[i+1:]
		} else {
			value, s = strings.TrimSpace(s), ""
		}
		if quoted || value != "" {
			values = append(values, value)
		}
	}
	return values
}

// readQuoted reads the value in quotes at the start of s (s[0] is the
// quote), and returns what follows the closing quote. Without a closing
// quote, the value runs to the end.
func readQuoted(s string) (string, string) {
	quote := s[0]
	var sb strings.Builder
	for i := 1; i < len(s); i++ {
		if s[i] != quote {
			sb.WriteByte(s[i])
			continue
		}
		if i+1 < len(s) && s[i+1] == quote {
			sb.WriteByte(quote)
			i++
			continue
		}
		return sb.String(), s[i+1:]
	}
	return sb.String(), ""
}
