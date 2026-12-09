package postgres

import (
	"fmt"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The New table form's SQL pane is editable. ParseCreateTable reads the SQL
// back into a NewTable: the reverse of createTableStatements. It accepts what
// the form can show (a CREATE TABLE with columns, constraints and foreign
// keys, then a COMMENT ON TABLE) and refuses the rest with a message that
// says where the problem starts, so the pane can point at it.
//
// Two small pieces: a tokenizer (words, quoted names, strings, numbers,
// operators, punctuation; whitespace and comments are skipped, but each
// token remembers that something stood before it) and a recursive-descent
// parser over the tokens. Types and expressions are not understood: they
// are rebuilt from their tokens as typed, with one space where whitespace
// or a comment stood between two tokens.

// ParseError says what is wrong with a CREATE TABLE and where it starts.
type ParseError struct {
	Message string // one sentence in plain words, with a full stop
	Line    int    // 1-based
	Column  int    // 1-based
}

func (e *ParseError) Error() string {
	return fmt.Sprintf("%s (line %d, column %d)", e.Message, e.Line, e.Column)
}

// ParseCreateTable reads a CREATE TABLE statement (and an optional COMMENT
// ON TABLE) into a NewTable. Every error it returns is a *ParseError; no
// input makes it panic.
func ParseCreateTable(sql string) (NewTable, error) {
	tokens, err := tokenize(sql)
	if err != nil {
		return NewTable{}, err
	}
	p := &parser{sql: sql, tokens: tokens}
	return p.parse()
}

const (
	onlyCreateAndComment = "The form can show only a CREATE TABLE and its COMMENT ON TABLE."
	queryTabInstead      = "Make the table in a query tab instead."
)

// parseErrorAt makes the error for the byte offset: the line is counted in
// newlines, the column in characters (not bytes) from the line's start.
func parseErrorAt(sql string, offset int, message string) *ParseError {
	offset = max(0, min(offset, len(sql)))
	before := sql[:offset]
	lineStart := strings.LastIndexByte(before, '\n') + 1
	return &ParseError{
		Message: message,
		Line:    1 + strings.Count(before, "\n"),
		Column:  1 + utf8.RuneCountInString(before[lineStart:]),
	}
}

// --- tokens ---

type tokenKind int

const (
	tokEOF    tokenKind = iota
	tokWord             // an unquoted name or a keyword
	tokQuoted           // "a name"
	tokString           // 'text'
	tokNumber           // 12, 1.5, 2e3
	tokOp               // a run of operator characters: -, ::, <>, ->>
	tokPunct            // one of ( ) , ; . : [ ]
	tokOther            // any other character, on its own
)

type token struct {
	kind   tokenKind
	text   string // as typed
	value  string // a word lower-cased, a quoted name or a string unescaped; else the text
	offset int    // bytes from the start of the SQL
	space  bool   // whitespace or a comment stood just before it
}

// is says whether the token is the keyword, in any case.
func (t token) is(keyword string) bool {
	return t.kind == tokWord && strings.EqualFold(t.text, keyword)
}

func (t token) isPunct(p string) bool { return t.kind == tokPunct && t.text == p }

// isName says whether the token can name a table, a column or a constraint.
func (t token) isName() bool { return t.kind == tokWord || t.kind == tokQuoted }

// textOf rebuilds a type or an expression from its tokens, as typed.
func textOf(tokens []token) string {
	var b strings.Builder
	for i, t := range tokens {
		if i > 0 && t.space {
			b.WriteByte(' ')
		}
		b.WriteString(t.text)
	}
	return b.String()
}

func isOpChar(c byte) bool { return strings.IndexByte("+-*/<>=~!@#%^&|`?", c) >= 0 }

func isSpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v'
}

// tokenize cuts the SQL into tokens. The last token is always tokEOF, at the
// end of the SQL, so the parser can look ahead without a bounds check.
func tokenize(sql string) ([]token, error) {
	var tokens []token
	space := false
	add := func(kind tokenKind, start, end int, value string) {
		tokens = append(tokens, token{kind: kind, text: sql[start:end], value: value, offset: start, space: space})
		space = false
	}
	i := 0
	for i < len(sql) {
		c := sql[i]
		switch {
		case isSpace(c):
			i++
			space = true
		case c == '-' && i+1 < len(sql) && sql[i+1] == '-':
			// a line comment: to the end of the line
			if end := strings.IndexByte(sql[i:], '\n'); end < 0 {
				i = len(sql)
			} else {
				i += end
			}
			space = true
		case c == '/' && i+1 < len(sql) && sql[i+1] == '*':
			// a block comment; they nest, as in Postgres
			start := i
			i += 2
			depth := 1
			for depth > 0 {
				if i+1 >= len(sql) {
					return nil, parseErrorAt(sql, start, "A comment is never closed.")
				}
				switch {
				case sql[i] == '/' && sql[i+1] == '*':
					depth++
					i += 2
				case sql[i] == '*' && sql[i+1] == '/':
					depth--
					i += 2
				default:
					i++
				}
			}
			space = true
		case c == '"' || c == '\'':
			// a quoted name or a string; a doubled quote is one quote
			start := i
			i++
			var b strings.Builder
			closed := false
			for i < len(sql) {
				if sql[i] != c {
					b.WriteByte(sql[i])
					i++
					continue
				}
				if i+1 < len(sql) && sql[i+1] == c {
					b.WriteByte(c)
					i += 2
					continue
				}
				i++
				closed = true
				break
			}
			if !closed {
				if c == '"' {
					return nil, parseErrorAt(sql, start, "A quoted name is never closed.")
				}
				return nil, parseErrorAt(sql, start, "A string is never closed.")
			}
			kind := tokString
			if c == '"' {
				kind = tokQuoted
			}
			add(kind, start, i, b.String())
		case isDigit(c) || (c == '.' && i+1 < len(sql) && isDigit(sql[i+1])):
			start := i
			for i < len(sql) && (isDigit(sql[i]) || sql[i] == '.') {
				i++
			}
			if i < len(sql) && (sql[i] == 'e' || sql[i] == 'E') {
				j := i + 1
				if j < len(sql) && (sql[j] == '+' || sql[j] == '-') {
					j++
				}
				if j < len(sql) && isDigit(sql[j]) {
					for i = j; i < len(sql) && isDigit(sql[i]); i++ {
					}
				}
			}
			add(tokNumber, start, i, sql[start:i])
		case strings.IndexByte("(),;.:[]", c) >= 0:
			add(tokPunct, i, i+1, sql[i:i+1])
			i++
		case isOpChar(c):
			// a run of operator characters; a comment start ends it
			start := i
			for i < len(sql) && isOpChar(sql[i]) {
				if i+1 < len(sql) && ((sql[i] == '-' && sql[i+1] == '-') || (sql[i] == '/' && sql[i+1] == '*')) {
					break
				}
				i++
			}
			if i == start {
				i++ // not reachable (a comment start is taken above), but the loop must always go forward
			}
			add(tokOp, start, i, sql[start:i])
		default:
			r, size := utf8.DecodeRuneInString(sql[i:])
			if r != '_' && !unicode.IsLetter(r) {
				add(tokOther, i, i+size, sql[i:i+size])
				i += size
				break
			}
			start := i
			i += size
			for i < len(sql) {
				r, size = utf8.DecodeRuneInString(sql[i:])
				if r != '_' && r != '$' && !unicode.IsLetter(r) && !unicode.IsDigit(r) {
					break
				}
				i += size
			}
			// an unquoted name is lower-cased, as Postgres does
			add(tokWord, start, i, strings.ToLower(sql[start:i]))
		}
	}
	tokens = append(tokens, token{kind: tokEOF, offset: len(sql), space: space})
	return tokens, nil
}

// --- the parser ---

type parser struct {
	sql    string
	tokens []token
	i      int // the current token; never past the tokEOF at the end
	// What a table constraint does with its columns, run after the whole
	// column list: Postgres lets a constraint come before the columns it
	// names, so the names can be checked only at the end.
	later []func(*NewTable) error
}

func (p *parser) peek() token { return p.tokens[p.i] }

// peekAt is the token n after the current one, or the tokEOF.
func (p *parser) peekAt(n int) token {
	if p.i+n >= len(p.tokens) {
		return p.tokens[len(p.tokens)-1]
	}
	return p.tokens[p.i+n]
}

func (p *parser) next() token {
	t := p.tokens[p.i]
	if t.kind != tokEOF {
		p.i++
	}
	return t
}

func (p *parser) accept(keyword string) bool {
	if p.peek().is(keyword) {
		p.i++
		return true
	}
	return false
}

func (p *parser) acceptPunct(punct string) bool {
	if p.peek().isPunct(punct) {
		p.i++
		return true
	}
	return false
}

func (p *parser) errAt(t token, message string) error {
	return parseErrorAt(p.sql, t.offset, message)
}

// expected is the error for the current token: "Expected <what>."
func (p *parser) expected(what string) error {
	return p.errAt(p.peek(), "Expected "+what+".")
}

// cantShow refuses what the form has no place for.
func (p *parser) cantShow(t token, what string) error {
	return p.errAt(t, "The form can't show "+what+". "+queryTabInstead)
}

// refuseWord refuses the keyword at the current token, named as the user
// knows it: some go with the word after them (NOT DEFERRABLE, ON COMMIT).
func (p *parser) refuseWord() error {
	t, n := p.peek(), p.peekAt(1)
	word := strings.ToUpper(t.text)
	switch {
	case t.is("NOT") && n.is("DEFERRABLE"):
		word = "NOT DEFERRABLE"
	case t.is("NO") && n.is("INHERIT"):
		word = "NO INHERIT"
	case t.is("MATCH") && (n.is("FULL") || n.is("PARTIAL")):
		word = "MATCH " + strings.ToUpper(n.text)
	case t.is("ON") && n.is("COMMIT"):
		word = "ON COMMIT"
	case t.is("PARTITION"):
		word = "PARTITION BY"
	case t.is("WITHOUT"):
		word = "WITHOUT OIDS"
	}
	return p.cantShow(t, word)
}

// parse reads the statements: a CREATE TABLE, then an optional COMMENT ON
// TABLE, with any number of semicolons between and after them.
func (p *parser) parse() (NewTable, error) {
	for p.acceptPunct(";") {
	}
	t := p.peek()
	switch {
	case t.is("CREATE"):
	case t.kind == tokWord && !t.is("COMMENT"):
		return NewTable{}, p.errAt(t, onlyCreateAndComment)
	default: // nothing, a comment before its table, or something odd
		return NewTable{}, p.expected("CREATE TABLE")
	}
	table, err := p.parseCreateTable()
	if err != nil {
		return NewTable{}, err
	}
	hasComment, afterSemicolon := false, false
	for {
		t := p.peek()
		switch {
		case t.kind == tokEOF:
			return table, nil
		case t.isPunct(";"):
			p.next()
			afterSemicolon = true
		case t.is("CREATE"):
			n := p.peekAt(1)
			if n.is("TABLE") || n.is("TEMP") || n.is("TEMPORARY") || n.is("UNLOGGED") || n.is("GLOBAL") || n.is("LOCAL") {
				return NewTable{}, p.errAt(t, "The form can show only one CREATE TABLE.")
			}
			return NewTable{}, p.errAt(t, onlyCreateAndComment)
		case t.is("COMMENT"):
			if hasComment {
				return NewTable{}, p.errAt(t, "The form can show only one COMMENT ON TABLE.")
			}
			if err := p.parseComment(&table); err != nil {
				return NewTable{}, err
			}
			hasComment, afterSemicolon = true, false
		case t.kind == tokWord && afterSemicolon:
			return NewTable{}, p.errAt(t, onlyCreateAndComment)
		case hasComment:
			return NewTable{}, p.expected("the end of the SQL after the comment")
		default:
			return NewTable{}, p.expected("the end of the SQL after the table")
		}
	}
}

// parseCreateTable reads from CREATE to the closing parenthesis of the
// column list, and refuses the table options that can follow it.
func (p *parser) parseCreateTable() (NewTable, error) {
	create := p.next()
	t := p.peek()
	switch {
	case t.is("TABLE"):
		p.next()
	case t.is("TEMP"), t.is("TEMPORARY"), t.is("UNLOGGED"), t.is("GLOBAL"), t.is("LOCAL"):
		return NewTable{}, p.cantShow(t, strings.ToUpper(t.text))
	default:
		return NewTable{}, p.errAt(create, onlyCreateAndComment)
	}
	if p.peek().is("IF") && p.peekAt(1).is("NOT") && p.peekAt(2).is("EXISTS") {
		p.i += 3
	}
	schema, name, _, err := p.parseQualifiedName("a table name")
	if err != nil {
		return NewTable{}, err
	}
	// Empty slices, not nil: the form's JSON reads better with [] than null.
	table := NewTable{Schema: schema, Name: name, Columns: []NewColumn{}, Uniques: [][]string{}, Checks: []string{}, ForeignKeys: []NewForeignKey{}}
	if !p.acceptPunct("(") {
		return NewTable{}, p.expected("an opening parenthesis after the table name")
	}
	if !p.acceptPunct(")") {
		for {
			if err := p.parseTableElement(&table); err != nil {
				return NewTable{}, err
			}
			if p.acceptPunct(",") {
				continue
			}
			if p.acceptPunct(")") {
				break
			}
			if p.peek().kind == tokWord {
				return NewTable{}, p.refuseWord()
			}
			return NewTable{}, p.expected("a comma or a closing parenthesis")
		}
	}
	for _, do := range p.later {
		if err := do(&table); err != nil {
			return NewTable{}, err
		}
	}
	t = p.peek()
	if t.is("WITH") || t.is("WITHOUT") || t.is("INHERITS") || t.is("PARTITION") || t.is("TABLESPACE") || t.is("ON") || t.is("USING") {
		return NewTable{}, p.refuseWord()
	}
	return table, nil
}

// parseQualifiedName reads name or schema.name. The token is the first part,
// for an error that points at the name.
func (p *parser) parseQualifiedName(what string) (schema, name string, first token, err error) {
	first = p.peek()
	if !first.isName() {
		return "", "", first, p.expected(what)
	}
	p.next()
	name = first.value
	if p.acceptPunct(".") {
		second := p.peek()
		if !second.isName() {
			return "", "", first, p.expected(what + " after the dot")
		}
		p.next()
		schema, name = name, second.value
	}
	return schema, name, first, nil
}

// parseTableElement reads one item of the column list: a column or a table
// constraint, the latter with an optional CONSTRAINT name.
func (p *parser) parseTableElement(table *NewTable) error {
	t := p.peek()
	switch {
	case t.is("CONSTRAINT"):
		p.next()
		if !p.peek().isName() {
			return p.expected("a constraint name after CONSTRAINT")
		}
		p.next() // the form has no constraint names, so the name is dropped
		k := p.peek()
		if !(k.is("PRIMARY") || k.is("UNIQUE") || k.is("CHECK") || k.is("FOREIGN") || k.is("EXCLUDE")) {
			return p.expected("PRIMARY KEY, UNIQUE, CHECK or FOREIGN KEY after the constraint name")
		}
		return p.parseTableConstraint(table)
	case t.is("PRIMARY"), t.is("UNIQUE"), t.is("CHECK"), t.is("FOREIGN"), t.is("EXCLUDE"):
		return p.parseTableConstraint(table)
	case t.is("LIKE"):
		return p.cantShow(t, "LIKE")
	default:
		return p.parseColumn(table)
	}
}

// parseTableConstraint reads PRIMARY KEY, UNIQUE, CHECK or FOREIGN KEY at
// the table level, and refuses EXCLUDE.
func (p *parser) parseTableConstraint(table *NewTable) error {
	t := p.next()
	switch {
	case t.is("PRIMARY"):
		if !p.accept("KEY") {
			return p.expected("KEY after PRIMARY")
		}
		columns, err := p.parseOwnColumnList("PRIMARY KEY")
		if err != nil {
			return err
		}
		p.later = append(p.later, func(table *NewTable) error {
			for i := range table.Columns {
				if slices.Contains(columns, table.Columns[i].Name) {
					table.Columns[i].Primary = true
				}
			}
			return nil
		})
		return p.refuseIndexOptions()
	case t.is("UNIQUE"):
		columns, err := p.parseOwnColumnList("UNIQUE")
		if err != nil {
			return err
		}
		p.later = append(p.later, func(table *NewTable) error {
			// one column: the column's own flag, as the form shows it
			if len(columns) == 1 {
				for i := range table.Columns {
					if table.Columns[i].Name == columns[0] {
						table.Columns[i].Unique = true
					}
				}
			} else {
				table.Uniques = append(table.Uniques, columns)
			}
			return nil
		})
		return p.refuseIndexOptions()
	case t.is("CHECK"):
		expr, err := p.parseCheck()
		if err != nil {
			return err
		}
		table.Checks = append(table.Checks, expr)
		if p.peek().is("NO") {
			return p.refuseWord()
		}
		return nil
	case t.is("FOREIGN"):
		if !p.accept("KEY") {
			return p.expected("KEY after FOREIGN")
		}
		// The foreign key goes in now, so the form lists the foreign keys in
		// the order of the SQL; its columns are checked later.
		columns, err := p.parseOwnColumnList("FOREIGN KEY")
		if err != nil {
			return err
		}
		if !p.peek().is("REFERENCES") {
			return p.expected("REFERENCES after the column list")
		}
		fk, err := p.parseReferences(columns)
		if err != nil {
			return err
		}
		table.ForeignKeys = append(table.ForeignKeys, fk)
		return nil
	default: // EXCLUDE
		return p.cantShow(t, strings.ToUpper(t.text))
	}
}

// refuseIndexOptions refuses what can follow PRIMARY KEY (…) or UNIQUE (…).
func (p *parser) refuseIndexOptions() error {
	t := p.peek()
	if t.is("INCLUDE") || t.is("WITH") || t.is("USING") {
		return p.refuseWord()
	}
	return nil
}

// parseOwnColumnList reads ( cols ) of a table constraint. Every column must
// be one of the table's; that check runs after the whole column list (see
// parser.later), and the error points at the name.
func (p *parser) parseOwnColumnList(after string) ([]string, error) {
	columns, tokens, err := p.parseColumnList(after)
	if err != nil {
		return nil, err
	}
	p.later = append(p.later, func(table *NewTable) error {
		for i, name := range columns {
			if !slices.ContainsFunc(table.Columns, func(c NewColumn) bool { return c.Name == name }) {
				return p.errAt(tokens[i], "There is no column named "+name+".")
			}
		}
		return nil
	})
	return columns, nil
}

// parseColumnList reads ( name, name… ), with each name's token.
func (p *parser) parseColumnList(after string) ([]string, []token, error) {
	if !p.acceptPunct("(") {
		return nil, nil, p.expected("a column list after " + after)
	}
	var names []string
	var tokens []token
	for {
		t := p.peek()
		if !t.isName() {
			return nil, nil, p.expected("a column name")
		}
		p.next()
		names, tokens = append(names, t.value), append(tokens, t)
		if p.acceptPunct(",") {
			continue
		}
		if p.acceptPunct(")") {
			return names, tokens, nil
		}
		return nil, nil, p.expected("a comma or a closing parenthesis")
	}
}

// parseColumn reads name type [constraints…] and adds the column (and any
// REFERENCES as a foreign key) to the table.
func (p *parser) parseColumn(table *NewTable) error {
	nameTok := p.peek()
	if !nameTok.isName() {
		return p.expected("a column name")
	}
	p.next()
	name := nameTok.value
	for _, c := range table.Columns {
		if c.Name == name {
			return p.errAt(nameTok, "Two columns are named "+name+".")
		}
	}
	typeTokens, err := p.collect(false)
	if err != nil {
		return err
	}
	if len(typeTokens) == 0 {
		return p.expected("a type after " + name)
	}
	col := NewColumn{Name: name, Type: textOf(typeTokens)}
	for {
		t := p.peek()
		switch {
		case t.isPunct(",") || t.isPunct(")"):
			table.Columns = append(table.Columns, col)
			return nil
		case t.is("CONSTRAINT"):
			p.next()
			if !p.peek().isName() {
				return p.expected("a constraint name after CONSTRAINT")
			}
			p.next() // the form has no constraint names, so the name is dropped
			if !isColumnConstraintStart(p.peek()) {
				return p.expected("a constraint after the constraint name")
			}
		case t.is("NOT"):
			p.next()
			n := p.peek()
			switch {
			case n.is("NULL"):
				p.next()
				col.NotNull = true
			case n.is("DEFERRABLE"):
				return p.cantShow(t, "NOT DEFERRABLE")
			default:
				return p.expected("NULL after NOT")
			}
		case t.is("NULL"):
			p.next()
		case t.is("DEFAULT"):
			p.next()
			tokens, err := p.collect(true)
			if err != nil {
				return err
			}
			if len(tokens) == 0 {
				return p.expected("an expression after DEFAULT")
			}
			col.Default = textOf(tokens)
		case t.is("PRIMARY"):
			p.next()
			if !p.accept("KEY") {
				return p.expected("KEY after PRIMARY")
			}
			col.Primary = true
		case t.is("UNIQUE"):
			p.next()
			col.Unique = true
		case t.is("GENERATED"):
			identity, err := p.parseGenerated()
			if err != nil {
				return err
			}
			col.Identity = identity
		case t.is("CHECK"):
			p.next()
			expr, err := p.parseCheck()
			if err != nil {
				return err
			}
			col.Check = expr
		case t.is("REFERENCES"):
			fk, err := p.parseReferences([]string{name})
			if err != nil {
				return err
			}
			table.ForeignKeys = append(table.ForeignKeys, fk)
		case t.kind == tokWord:
			return p.refuseWord()
		default:
			return p.expected("a comma or a closing parenthesis")
		}
	}
}

func isColumnConstraintStart(t token) bool {
	for _, k := range []string{"NOT", "NULL", "DEFAULT", "PRIMARY", "UNIQUE", "GENERATED", "CHECK", "REFERENCES"} {
		if t.is(k) {
			return true
		}
	}
	return false
}

// constraintWords end a type or a DEFAULT expression at parenthesis depth 0.
var constraintWords = map[string]bool{
	"not": true, "null": true, "default": true, "primary": true, "unique": true,
	"generated": true, "check": true, "references": true, "constraint": true,
	"deferrable": true, "initially": true,
}

// collect gathers the tokens of a type (or, with expression, of a DEFAULT
// expression): up to a constraint keyword, a comma or a closing parenthesis
// at depth 0, or a semicolon or the end. In an expression, some NOTs and
// NULLs are the expression's own (see inExpression). The parentheses inside
// must balance.
func (p *parser) collect(expression bool) ([]token, error) {
	var tokens []token
	depth := 0
	for {
		t := p.peek()
		if t.kind == tokEOF || t.isPunct(";") {
			break
		}
		if depth == 0 {
			if t.isPunct(",") || t.isPunct(")") {
				break
			}
			if t.kind == tokWord && constraintWords[t.value] && !(expression && inExpression(t, p.peekAt(1), tokens)) {
				break
			}
		}
		if t.isPunct("(") {
			depth++
		} else if t.isPunct(")") {
			depth--
		}
		tokens = append(tokens, t)
		p.next()
	}
	if depth > 0 {
		return nil, p.expected("a closing parenthesis")
	}
	return tokens, nil
}

// inExpression says whether the constraint keyword t (with next after it) is
// still part of the DEFAULT expression gathered so far.
//   - NOT starts a constraint only as NOT NULL or NOT DEFERRABLE; IS NOT NULL,
//     NOT IN, NOT LIKE and NOT b are the expression's.
//   - NULL is the expression's at its start (DEFAULT NULL) and after IS, NOT,
//     AND, OR, a CASE word or an operator; after a value (1, 'x', now(),
//     CURRENT_TIMESTAMP) it is the NULL constraint.
func inExpression(t, next token, sofar []token) bool {
	var prev token // the zero token (a tokEOF) when there is none: it matches no word
	if len(sofar) > 0 {
		prev = sofar[len(sofar)-1]
	}
	switch {
	case t.is("NOT"):
		return prev.is("IS") || !(next.is("NULL") || next.is("DEFERRABLE"))
	case t.is("NULL"):
		if len(sofar) == 0 || prev.kind == tokOp {
			return true
		}
		for _, w := range []string{"IS", "NOT", "AND", "OR", "WHEN", "THEN", "ELSE"} {
			if prev.is(w) {
				return true
			}
		}
	}
	return false
}

// parseGenerated reads GENERATED { ALWAYS | BY DEFAULT } AS IDENTITY [(…)]
// and refuses a generated column (… AS ( expr ) STORED).
func (p *parser) parseGenerated() (string, error) {
	generated := p.next()
	var identity, phrase string
	switch {
	case p.accept("ALWAYS"):
		identity, phrase = "always", "GENERATED ALWAYS"
	case p.accept("BY"):
		if !p.accept("DEFAULT") {
			return "", p.expected("DEFAULT after GENERATED BY")
		}
		identity, phrase = "by default", "GENERATED BY DEFAULT"
	default:
		return "", p.expected("ALWAYS or BY DEFAULT after GENERATED")
	}
	if !p.accept("AS") {
		return "", p.expected("AS after " + phrase)
	}
	t := p.peek()
	switch {
	case t.is("IDENTITY"):
		p.next()
		if p.peek().isPunct("(") {
			// the sequence options; the form has no place for them
			if err := p.skipParentheses(); err != nil {
				return "", err
			}
		}
		return identity, nil
	case t.isPunct("("):
		return "", p.cantShow(generated, "a generated column")
	default:
		return "", p.expected("IDENTITY after " + phrase + " AS")
	}
}

// skipParentheses skips a balanced ( … ) group that starts at the current token.
func (p *parser) skipParentheses() error {
	depth := 0
	for {
		t := p.peek()
		if t.kind == tokEOF || t.isPunct(";") {
			return p.expected("a closing parenthesis")
		}
		p.next()
		if t.isPunct("(") {
			depth++
		} else if t.isPunct(")") {
			depth--
			if depth == 0 {
				return nil
			}
		}
	}
}

// parseCheck reads ( expr ) after CHECK and gives the expression as typed.
func (p *parser) parseCheck() (string, error) {
	if !p.acceptPunct("(") {
		return "", p.expected("an opening parenthesis after CHECK")
	}
	var tokens []token
	depth := 0
	for {
		t := p.peek()
		if t.kind == tokEOF || t.isPunct(";") {
			return "", p.expected("a closing parenthesis")
		}
		if t.isPunct("(") {
			depth++
		} else if t.isPunct(")") {
			if depth == 0 {
				break
			}
			depth--
		}
		tokens = append(tokens, t)
		p.next()
	}
	if len(tokens) == 0 {
		return "", p.expected("an expression after CHECK (")
	}
	p.next() // the closing parenthesis
	return strings.TrimSpace(textOf(tokens)), nil
}

// parseReferences reads REFERENCES [schema.]table [( cols )] and the foreign
// key's options, for the given columns of this table.
func (p *parser) parseReferences(columns []string) (NewForeignKey, error) {
	p.next() // REFERENCES
	schema, table, _, err := p.parseQualifiedName("a table name after REFERENCES")
	if err != nil {
		return NewForeignKey{}, err
	}
	fk := NewForeignKey{Columns: columns, RefSchema: schema, RefTable: table, RefColumns: []string{}}
	if p.peek().isPunct("(") {
		if fk.RefColumns, _, err = p.parseColumnList("REFERENCES " + table); err != nil {
			return NewForeignKey{}, err
		}
	}
	for {
		t := p.peek()
		switch {
		case t.is("MATCH"):
			p.next()
			n := p.peek()
			switch {
			case n.is("SIMPLE"):
				p.next()
			case n.is("FULL"), n.is("PARTIAL"):
				return NewForeignKey{}, p.cantShow(t, "MATCH "+strings.ToUpper(n.text))
			default:
				return NewForeignKey{}, p.expected("SIMPLE after MATCH")
			}
		case t.is("ON"):
			p.next()
			event := p.peek()
			var target *string
			switch {
			case event.is("DELETE"):
				target = &fk.OnDelete
			case event.is("UPDATE"):
				target = &fk.OnUpdate
			default:
				return NewForeignKey{}, p.expected("DELETE or UPDATE after ON")
			}
			p.next()
			action, err := p.parseAction("ON " + strings.ToUpper(event.text))
			if err != nil {
				return NewForeignKey{}, err
			}
			*target = action
		case t.is("DEFERRABLE"), t.is("INITIALLY"), t.is("NOT") && p.peekAt(1).is("DEFERRABLE"):
			return NewForeignKey{}, p.refuseWord()
		default:
			return fk, nil
		}
	}
}

// parseAction reads a foreign key action, as the form spells it: "" for NO
// ACTION, else RESTRICT, CASCADE, SET NULL or SET DEFAULT.
func (p *parser) parseAction(after string) (string, error) {
	t := p.peek()
	switch {
	case t.is("NO"):
		p.next()
		if !p.accept("ACTION") {
			return "", p.expected("ACTION after NO")
		}
		return "", nil
	case t.is("RESTRICT"), t.is("CASCADE"):
		p.next()
		return strings.ToUpper(t.text), nil
	case t.is("SET"):
		p.next()
		n := p.peek()
		var action string
		switch {
		case n.is("NULL"):
			action = "SET NULL"
		case n.is("DEFAULT"):
			action = "SET DEFAULT"
		default:
			return "", p.expected("NULL or DEFAULT after SET")
		}
		p.next()
		if p.peek().isPunct("(") {
			return "", p.cantShow(p.peek(), "a column list after "+action)
		}
		return action, nil
	default:
		return "", p.expected("NO ACTION, RESTRICT, CASCADE, SET NULL or SET DEFAULT after " + after)
	}
}

// parseComment reads COMMENT ON TABLE [schema.]name IS 'text' for the table
// just read; the same table, or the error points at the comment's name.
func (p *parser) parseComment(table *NewTable) error {
	comment := p.next()
	if !p.accept("ON") {
		return p.expected("ON after COMMENT")
	}
	t := p.peek()
	switch {
	case t.is("TABLE"):
		p.next()
	case t.is("COLUMN"):
		return p.cantShow(comment, "COMMENT ON COLUMN")
	default:
		return p.errAt(comment, onlyCreateAndComment)
	}
	schema, name, nameTok, err := p.parseQualifiedName("a table name after COMMENT ON TABLE")
	if err != nil {
		return err
	}
	if name != table.Name || (schema != "" && table.Schema != "" && schema != table.Schema) {
		return p.errAt(nameTok, "The comment names a different table than the CREATE TABLE.")
	}
	if !p.accept("IS") {
		return p.expected("IS after the table name")
	}
	t = p.peek()
	switch {
	case t.kind == tokString:
		p.next()
		table.Comment = t.value
	case t.is("NULL"):
		p.next()
		table.Comment = ""
	default:
		return p.expected("a string after IS")
	}
	return nil
}
