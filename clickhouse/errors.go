package clickhouse

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/anujkaushik1/SpyDB/sshtunnel"
)

// QueryError is what a failed query returns. Wails JSON-encodes it into the
// rejected promise's `cause`, so the UI can show the hint and the error
// position; the field names match the Postgres side's QueryError.
type QueryError struct {
	Message  string `json:"message"`
	Detail   string `json:"detail"`
	Hint     string `json:"hint"`
	Code     string `json:"code"`     // ClickHouse's error name, e.g. "SYNTAX_ERROR", with its number: "62 SYNTAX_ERROR"
	Position int    `json:"position"` // 1-based character in the SQL; 0 if unknown
	number   int    // the error number alone, for the code to act on (sessionNotFound…)
}

func (e *QueryError) Error() string { return e.Message }

// ConnectionError is returned when a connection (test) fails: Summary is a
// plain sentence, Detail ClickHouse's own text.
type ConnectionError struct {
	Summary string `json:"summary"`
	Detail  string `json:"detail"`
}

func (e *ConnectionError) Error() string { return e.Summary }

// ClickHouse's error numbers this package acts on.
const (
	errUnknownDatabase  = 81
	errAuthentication   = 516
	errRequiredPassword = 194 // the default user with a wrong password
	errSessionNotFound  = 372
	errSessionIsLocked  = 373
	errQueryCancelled   = 394
	errReadonly         = 164
	errCannotParseText  = 6
	errCannotParseInput = 27
	errNotImplemented   = 48  // "Table engine X doesn't support mutations"
	errSyntax           = 62  // DELETE FROM on a ClickHouse too old to know it
	errBadArguments     = 36  // "DELETE query is not supported for table" (Memory)
	errUnknownSetting   = 115 // lightweight_deletes_sync on a ClickHouse too old to have it
)

// ClickHouse's exception text over HTTP:
//
//	Code: 62. DB::Exception: Syntax error: failed at position 16 (probe): probe.t. Expected alias cannot be here. (SYNTAX_ERROR) (version 25.3.14.14 (official build))
var (
	exceptionHead     = regexp.MustCompile(`^Code: (\d+)\. DB::Exception: `)
	exceptionTail     = regexp.MustCompile(`(?s)\s*\(([A-Z_0-9]+)\)\s*(\(version .*\))?\s*$`)
	exceptionPosition = regexp.MustCompile(`failed at position (\d+)`)
)

// parseException turns ClickHouse's exception text into a QueryError: the
// message without the "Code: N. DB::Exception:" head and the version tail,
// the error's name and number, and where in the SQL it failed, if it says.
func parseException(text string) *QueryError {
	text = strings.TrimSpace(text)
	e := &QueryError{Message: text}
	if m := exceptionHead.FindStringSubmatch(text); m != nil {
		e.number, _ = strconv.Atoi(m[1])
		e.Code = m[1]
		text = text[len(m[0]):]
	}
	if m := exceptionTail.FindStringSubmatchIndex(text); m != nil {
		name := text[m[2]:m[3]]
		if e.Code != "" {
			e.Code += " " + name
		} else {
			e.Code = name
		}
		text = text[:m[0]]
	}
	if m := exceptionPosition.FindStringSubmatch(text); m != nil {
		e.Position, _ = strconv.Atoi(m[1])
	}
	// "Cannot parse string 'abc' as UInt32: syntax error at begin of string.
	// Note: there are toUInt32OrZero… functions…: In scope SELECT …" — the
	// scope is detail, the note a hint.
	if at := strings.Index(text, ": In scope "); at >= 0 {
		e.Detail = strings.TrimSpace(text[at+2:])
		text = text[:at]
	}
	if at := strings.Index(text, " Note: "); at >= 0 {
		e.Hint = strings.TrimSpace(text[at+1:])
		text = text[:at]
	}
	if e.number == errQueryCancelled {
		e.Message = "Query cancelled."
		return e
	}
	e.Message = sentence(text)
	return e
}

// toQueryError makes any error a QueryError, keeping one that already is.
func toQueryError(err error) *QueryError {
	var qe *QueryError
	if errors.As(err, &qe) {
		return qe
	}
	if errors.Is(err, context.Canceled) {
		return &QueryError{Message: "Query cancelled."}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &QueryError{Message: "Timed out waiting for ClickHouse."}
	}
	return &QueryError{Message: sentence(err.Error())}
}

// describeConnectError turns a failed connect into a plain sentence.
func describeConnectError(err error, cfg Config) string {
	addr := net.JoinHostPort(strings.TrimSpace(cfg.Host), strconv.Itoa(cfg.Port))
	// The SSH tunnel's own words: the server, the sign-in, its host key, or
	// ClickHouse unreachable from the SSH server.
	var tunnelErr *sshtunnel.Error
	if errors.As(err, &tunnelErr) {
		return tunnelErr.Message
	}
	var unknownCA x509.UnknownAuthorityError
	var badHost x509.HostnameError
	switch {
	case errors.As(err, &badHost):
		return fmt.Sprintf("The server's certificate isn't for %q. Connect with the name on the certificate, or tick Don't check the certificate.", cfg.Host)
	case errors.As(err, &unknownCA):
		if strings.TrimSpace(cfg.CACert) == "" {
			return "The server's certificate isn't signed by a CA this computer trusts. Choose its CA certificate file, or tick Don't check the certificate (a self-signed one)."
		}
		return "The server's certificate isn't signed by the CA certificate chosen. Check the CA file."
	case strings.Contains(err.Error(), "certificate required") || strings.Contains(err.Error(), "bad certificate"):
		return "The server asks for a client certificate. Choose the client certificate and key files."
	}
	var qe *QueryError
	if errors.As(err, &qe) {
		switch qe.number {
		case errAuthentication, errRequiredPassword:
			return "ClickHouse didn't accept the user and password. Check both."
		case errUnknownDatabase:
			return fmt.Sprintf("There's no database %q on %s. Check the database name.", cfg.Database, addr)
		}
		return qe.Message
	}
	var dnsErr *net.DNSError
	var netErr net.Error
	switch {
	case errors.As(err, &dnsErr):
		return fmt.Sprintf("Can't find host %q. Check the spelling.", cfg.Host)
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &netErr) && netErr.Timeout(),
		strings.Contains(strings.ToLower(err.Error()), "timeout"), strings.Contains(err.Error(), "deadline exceeded"):
		return fmt.Sprintf("Timed out connecting to %s. Check the host, port and any firewall.", addr)
	case strings.Contains(err.Error(), "connection refused"), strings.Contains(err.Error(), "actively refused"): // Windows: "actively refused it"
		return fmt.Sprintf("Nothing is accepting connections on %s. Is ClickHouse running on that port (8123 for HTTP, 8443 for HTTPS)?", addr)
	case strings.Contains(err.Error(), "tls") || strings.Contains(err.Error(), "certificate") || strings.Contains(err.Error(), "malformed HTTP"):
		if cfg.Secure {
			return fmt.Sprintf("Couldn't make a secure (HTTPS) connection to %s. Is that port the HTTPS one (8443), and its certificate valid?", addr)
		}
		return fmt.Sprintf("%s didn't answer like ClickHouse's HTTP port. Turn on Secure (HTTPS) if the server needs it.", addr)
	}
	return fmt.Sprintf("Couldn't connect to %s.", addr)
}

// sentence capitalises s and ends it with a full stop.
func sentence(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return s
	}
	r, size := utf8.DecodeRuneInString(s)
	s = string(unicode.ToUpper(r)) + s[size:]
	if !strings.HasSuffix(s, ".") {
		s += "."
	}
	return s
}
