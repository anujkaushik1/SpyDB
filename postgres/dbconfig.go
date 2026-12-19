package postgres

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strconv"
	"strings"

	"github.com/anujkaushik1/SpyDB/sshtunnel"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// dbConfigFile optionally pre-fills the connection form. It is gitignored
// because it can hold a password; see db.config.example.json for the format.
// The path is relative to the working directory, which is the project root
// under `wails3 dev`.
const dbConfigFile = "db.config.json"

// appName is sent to Postgres as application_name.
const appName = "SpyDB"

// DBConfig is the connection form. Only exported fields reach the frontend,
// under the names in their json tags. A connection saved before SSL and SSH
// were added reads as SSLMode "" (prefer, as before) and no tunnel.
type DBConfig struct {
	Host     string `json:"host"`
	Port     int    `json:"port"`
	User     string `json:"user"`
	Password string `json:"password"`
	Database string `json:"database"`

	// SSL, as libpq names it: "" or prefer (TLS when the server has it, the
	// certificate unchecked), require (TLS always; with a CA file, checked
	// as verify-ca), verify-ca (TLS, signed by the CA), verify-full (and for
	// this host name), disable.
	SSLMode     string `json:"sslMode"`
	SSLRootCert string `json:"sslRootCert"` // the CA's certificate file; "" uses the system's CAs
	SSLCert     string `json:"sslCert"`     // a client certificate file, with SSLKey, for servers that ask for one
	SSLKey      string `json:"sslKey"`

	SSH sshtunnel.Config `json:"ssh"` // reach Postgres through an SSH server (Host is then as that server sees it)
}

var defaultDBConfig = DBConfig{Host: "localhost", Port: 5432, SSH: sshtunnel.Config{Port: sshtunnel.DefaultPort}}

// sslModes are the modes SpyDB takes ("" is prefer).
var sslModes = map[string]bool{"": true, "disable": true, "allow": true, "prefer": true, "require": true, "verify-ca": true, "verify-full": true}

// loadDBConfig returns dbConfigFile's values, or defaultDBConfig if it doesn't exist.
func loadDBConfig() (DBConfig, error) {
	cfg := defaultDBConfig
	data, err := os.ReadFile(dbConfigFile)
	if errors.Is(err, fs.ErrNotExist) {
		return cfg, nil
	}
	if err != nil {
		return cfg, err
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return defaultDBConfig, fmt.Errorf("parse %s: %w", dbConfigFile, err)
	}
	return cfg, nil
}

func (c DBConfig) validate() error {
	if strings.TrimSpace(c.Host) == "" {
		return errors.New("host is required")
	}
	if c.Port < 1 || c.Port > 65535 {
		return fmt.Errorf("port must be between 1 and 65535, got %d", c.Port)
	}
	if !sslModes[c.SSLMode] {
		return fmt.Errorf("SSL mode %q isn't one of disable, allow, prefer, require, verify-ca, verify-full", c.SSLMode)
	}
	if c.SSLMode != "disable" {
		if (strings.TrimSpace(c.SSLCert) == "") != (strings.TrimSpace(c.SSLKey) == "") {
			return errors.New("A client certificate needs its key file too (and a key its certificate).")
		}
		for _, f := range []struct{ what, path string }{{"CA certificate", c.SSLRootCert}, {"client certificate", c.SSLCert}, {"client key", c.SSLKey}} {
			if p := sshtunnel.ExpandHome(f.path); p != "" {
				if _, err := os.Stat(p); err != nil {
					return fmt.Errorf("Can't read the %s file %s.", f.what, p)
				}
			}
		}
	}
	return c.SSH.Validate()
}

// connString builds a keyword/value DSN. Empty fields are left out so libpq
// defaults apply: no user means the OS user, no database means the user's name.
func (c DBConfig) connString() string {
	var parts []string
	add := func(key, value string) {
		if value != "" {
			parts = append(parts, key+"="+quoteDSNValue(value))
		}
	}
	add("host", strings.TrimSpace(c.Host))
	add("port", strconv.Itoa(c.Port))
	add("user", c.User)
	add("password", c.Password)
	add("dbname", c.Database)
	// Labels our connections in pg_stat_activity (see ActiveConnections).
	add("application_name", appName)
	add("sslmode", c.SSLMode)
	if c.SSLMode != "disable" {
		add("sslrootcert", sshtunnel.ExpandHome(c.SSLRootCert))
		add("sslcert", sshtunnel.ExpandHome(c.SSLCert))
		add("sslkey", sshtunnel.ExpandHome(c.SSLKey))
	}
	return strings.Join(parts, " ")
}

// throughTunnel points pgx at tunnel: every connection (and the cancel
// request a stopped query sends) is dialled through it, and the host name
// is left for the SSH server to look up. pgx's fallbacks (prefer: TLS
// first, then plain) dial with the same functions.
func throughTunnel(cfg *pgconn.Config, tunnel *sshtunnel.Tunnel) {
	cfg.DialFunc = tunnel.DialContext
	cfg.LookupFunc = sshtunnel.PassThroughLookup
}

// openTunnel signs in to cfg's SSH server, or is nil without a tunnel.
func openTunnel(ctx context.Context, cfg DBConfig) (*sshtunnel.Tunnel, error) {
	if !cfg.SSH.Enabled {
		return nil, nil
	}
	return sshtunnel.Open(ctx, cfg.SSH)
}

// connectOnce opens one connection with cfg (through its SSH tunnel when it
// has one), for Test and the Active connections panel before Connect. done
// closes both.
func connectOnce(ctx context.Context, cfg DBConfig) (conn *pgx.Conn, tunnel *sshtunnel.Tunnel, done func(), err error) {
	connCfg, err := pgx.ParseConfig(cfg.connString())
	if err != nil {
		return nil, nil, nil, err
	}
	if tunnel, err = openTunnel(ctx, cfg); err != nil {
		return nil, nil, nil, err
	}
	if tunnel != nil {
		throughTunnel(&connCfg.Config, tunnel)
	}
	conn, err = pgx.ConnectConfig(ctx, connCfg)
	if err != nil {
		if tunnel != nil {
			tunnel.Close()
		}
		return nil, nil, nil, err
	}
	return conn, tunnel, func() {
		conn.Close(context.Background())
		if tunnel != nil {
			tunnel.Close()
		}
	}, nil
}

// tlsVersion is "TLS 1.3" for a connection over TLS, "" for a plain one.
func tlsVersion(conn *pgx.Conn) string {
	if tc, ok := conn.PgConn().Conn().(*tls.Conn); ok {
		return tls.VersionName(tc.ConnectionState().Version)
	}
	return ""
}

// quoteDSNValue single-quotes a DSN value, escaping backslashes and quotes.
func quoteDSNValue(v string) string {
	return "'" + strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(v) + "'"
}
