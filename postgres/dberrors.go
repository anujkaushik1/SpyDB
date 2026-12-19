package postgres

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/anujkaushik1/SpyDB/sshtunnel"
	"github.com/jackc/pgx/v5/pgconn"
)

// ConnectionError is returned when a connection test fails. Wails JSON-encodes
// the error into the rejected promise's `cause`, so the UI shows Summary and
// keeps pgx's raw text as Detail.
type ConnectionError struct {
	Summary string `json:"summary"`
	Detail  string `json:"detail"`
}

func (e *ConnectionError) Error() string { return e.Summary }

// Hints appended to Postgres server errors, keyed by SQLSTATE.
var pgErrorHints = map[string]string{
	"28P01": "Check the user and password.",
	"28000": "Check the user name.",
	"3D000": "Check the database name.",
}

// describeConnectError turns a pgx connect error into a plain sentence.
func describeConnectError(err error, cfg DBConfig) string {
	addr := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))

	// The SSH tunnel's own words: the server, the sign-in, its host key, or
	// the database unreachable from the SSH server.
	var tunnelErr *sshtunnel.Error
	if errors.As(err, &tunnelErr) {
		return tunnelErr.Message
	}
	if msg := describeTLSError(err, cfg); msg != "" {
		return msg
	}

	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		msg := sentence(pgErr.Message)
		if hint, ok := pgErrorHints[pgErr.Code]; ok {
			msg += " " + hint
		}
		return msg
	}

	var dnsErr *net.DNSError
	var netErr net.Error
	switch {
	case errors.As(err, &dnsErr):
		return fmt.Sprintf("Can't find host %q. Check the spelling.", cfg.Host)
	case isAny(err, connRefused):
		return fmt.Sprintf("Nothing is accepting connections on %s. Is Postgres running on that port?", addr)
	case isAny(err, hostUnreachable):
		return fmt.Sprintf("Can't reach %s from this machine.", cfg.Host)
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &netErr) && netErr.Timeout():
		return fmt.Sprintf("Timed out connecting to %s. Check the host, port and any firewall.", addr)
	}
	return fmt.Sprintf("Couldn't connect to %s.", addr)
}

// describeTLSError says what went wrong with SSL, or "" when it wasn't SSL.
func describeTLSError(err error, cfg DBConfig) string {
	var unknownCA x509.UnknownAuthorityError
	var badHost x509.HostnameError
	var invalid x509.CertificateInvalidError
	msg := err.Error()
	switch {
	case strings.Contains(msg, "server refused TLS connection"):
		return fmt.Sprintf("%s doesn't take SSL connections. Choose SSL: Prefer or Disable, or turn SSL on in the server.", cfg.Host)
	case errors.As(err, &badHost):
		return fmt.Sprintf("The server's certificate isn't for %q (%s). Connect with the name on the certificate, or choose SSL: Verify CA.", cfg.Host, sentence(badHost.Error()))
	case errors.As(err, &unknownCA):
		if strings.TrimSpace(cfg.SSLRootCert) == "" {
			return "The server's certificate isn't signed by a CA this computer trusts. Choose the CA certificate file your provider gives (for Amazon RDS, its global bundle), or choose SSL: Require."
		}
		return "The server's certificate isn't signed by the CA certificate chosen. Check the CA file."
	case errors.As(err, &invalid):
		return "The server's certificate isn't valid: " + sentence(invalid.Error())
	case strings.Contains(msg, "unable to read CA") || strings.Contains(msg, "unable to add CA"):
		return "SpyDB couldn't read the CA certificate file. Choose a PEM file (.crt or .pem)."
	case strings.Contains(msg, "unable to read cert") || strings.Contains(msg, "unable to load cert") || strings.Contains(msg, "sslkey") || strings.Contains(msg, "decrypt key"):
		return "SpyDB couldn't read the client certificate or its key. Choose the PEM files (a key with a passphrase isn't supported)."
	case strings.Contains(msg, "certificate required") || strings.Contains(msg, "bad certificate"):
		return "The server asks for a client certificate. Choose the client certificate and key files."
	}
	return ""
}

// isAny says whether err is one of targets (errors.Is).
func isAny(err error, targets []error) bool {
	for _, target := range targets {
		if errors.Is(err, target) {
			return true
		}
	}
	return false
}

// sentence capitalises s and ends it with a full stop.
func sentence(s string) string {
	s = strings.TrimSpace(s)
	r, size := utf8.DecodeRuneInString(s)
	s = string(unicode.ToUpper(r)) + s[size:]
	if !strings.HasSuffix(s, ".") {
		s += "."
	}
	return s
}
