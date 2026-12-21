// Package clickhouse is SpyDB's ClickHouse side: connecting, running SQL,
// table pages, saving edits, export. The app's screens call it through
// Service, over ClickHouse's HTTP interface.
package clickhouse

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"

	"github.com/anujkaushik1/SpyDB/findvalue"
	"github.com/anujkaushik1/SpyDB/reopen"
	"github.com/anujkaushik1/SpyDB/sshtunnel"
)

// Config is the connection form. Only exported fields reach the frontend,
// under the names in their json tags.
type Config struct {
	Host     string `json:"host"`
	Port     int    `json:"port"` // 8123 for HTTP, 8443 for HTTPS (ClickHouse Cloud)
	User     string `json:"user"` // "" is ClickHouse's default user
	Password string `json:"password"`
	Database string `json:"database"` // "" is the user's default database
	Secure   bool   `json:"secure"`   // HTTPS

	// With Secure: how the server's certificate is checked, and SpyDB's own.
	CACert     string `json:"caCert"`     // the CA's certificate file; "" uses the system's CAs
	ClientCert string `json:"clientCert"` // a client certificate file, with ClientKey, for servers that ask for one
	ClientKey  string `json:"clientKey"`
	SkipVerify bool   `json:"skipVerify"` // don't check the certificate (a self-signed one); still encrypted

	SSH sshtunnel.Config `json:"ssh"` // reach ClickHouse through an SSH server (Host is then as that server sees it)
}

func (c Config) validate() error {
	if strings.TrimSpace(c.Host) == "" {
		return errors.New("Host is required.")
	}
	if c.Port < 1 || c.Port > 65535 {
		return fmt.Errorf("Port must be between 1 and 65535, got %d.", c.Port)
	}
	if c.Secure {
		if (strings.TrimSpace(c.ClientCert) == "") != (strings.TrimSpace(c.ClientKey) == "") {
			return errors.New("A client certificate needs its key file too (and a key its certificate).")
		}
		for _, f := range []struct{ what, path string }{{"CA certificate", c.CACert}, {"client certificate", c.ClientCert}, {"client key", c.ClientKey}} {
			if p := sshtunnel.ExpandHome(f.path); p != "" {
				if _, err := os.Stat(p); err != nil {
					return fmt.Errorf("Can't read the %s file %s.", f.what, p)
				}
			}
		}
	}
	return c.SSH.Validate()
}

// ConnectionInfo describes an open (or just tested) connection.
type ConnectionInfo struct {
	Host          string `json:"host"`
	Port          int    `json:"port"`
	User          string `json:"user"`     // as ClickHouse names it (currentUser())
	Database      string `json:"database"` // the connection's database (currentDatabase())
	ServerVersion string `json:"serverVersion"`
	Secure        bool   `json:"secure"`      // HTTPS
	HasPassword   bool   `json:"hasPassword"` // the connection was made with a password (Copy connection string with password)
	SkipVerify    bool   `json:"skipVerify"`  // HTTPS whose certificate isn't checked
	SSH           string `json:"ssh"`         // "user@host" of the SSH tunnel, or ""
	HostKey       string `json:"hostKey"`     // the SSH server's key (SHA256:…) when it was met for the first time
}

// Service holds the open connection between Connect and Disconnect.
type Service struct {
	// queryMu lets one query run at a time in the editor's session: a
	// session can't run two at once. Always lock queryMu before mu.
	queryMu sync.Mutex

	// mu guards the fields below. Wails runs each frontend call on its own
	// goroutine, so two calls can touch them at the same time.
	mu          sync.Mutex
	client      *client
	info        *ConnectionInfo
	cfg         Config
	session     string                // the query editor's session on the server (SET and USE carry over in it)
	sessionUsed bool                  // a query has run in it, so it holds its own database (USE)
	cancelQuery context.CancelFunc    // stops the running query, if any
	runs        map[string]*storedRun // latest RunQuery rows per query tab, for FetchRows
	runSeq      int                   // last RunID handed out
	generation  uint64                // counts connections opened; rows read over one save only over it (EditTarget.Conn)

	fileMu sync.Mutex // guards clickhouse-connections.json (see connections.go)

	searchSlots findvalue.Slots // Find a value: at most findvalue.Parallel of its queries at once (valuesearch.go)
}

// TestConnection reaches the server with cfg and asks who it is. A nil
// error means the database is reachable; the error text is shown in the UI.
func (s *Service) TestConnection(cfg Config) (string, error) {
	if err := cfg.validate(); err != nil {
		return "", err
	}
	c, err := openClient(cfg)
	if err != nil {
		return "", err
	}
	defer c.close()
	info, err := hello(c, cfg)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("Connected to %s on %s:%d as %s (ClickHouse %s)", info.Database, info.Host, info.Port, info.User, info.ServerVersion) + securityNote(info), nil
}

// securityNote is the end of Test's message: how the connection is made
// (", over HTTPS, through ubuntu@bastion") and a first-seen SSH host key.
func securityNote(info ConnectionInfo) string {
	note := ", over HTTP"
	if info.Secure {
		note = ", over HTTPS"
		if info.SkipVerify {
			note += " (certificate not checked)"
		}
	}
	if info.SSH != "" {
		note += ", through " + info.SSH
	}
	if info.HostKey != "" {
		note += ". First connection to this SSH server: SpyDB keeps its key " + info.HostKey + " and refuses a different one later"
	}
	return note
}

// hello checks cfg reaches ClickHouse and describes the connection.
func hello(c *client, cfg Config) (ConnectionInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()
	rows, _, err := c.rows(ctx, request{sql: "SELECT version(), currentUser(), currentDatabase()"})
	if err != nil {
		return ConnectionInfo{}, &ConnectionError{Summary: describeConnectError(err, cfg), Detail: err.Error()}
	}
	if len(rows) != 1 || len(rows[0]) != 3 {
		return ConnectionInfo{}, &ConnectionError{Summary: "Connected, but the server's answer made no sense.", Detail: fmt.Sprint(rows)}
	}
	text := func(v *string) string {
		if v == nil {
			return ""
		}
		return *v
	}
	return ConnectionInfo{
		Host: strings.TrimSpace(cfg.Host), Port: cfg.Port,
		User: text(rows[0][1]), Database: text(rows[0][2]), ServerVersion: text(rows[0][0]),
		Secure: cfg.Secure, HasPassword: cfg.Password != "", SkipVerify: cfg.Secure && cfg.SkipVerify,
		SSH: c.tunnel.Via(), HostKey: c.tunnel.NewHostKey(),
	}, nil
}

// Connect checks cfg reaches ClickHouse and keeps it as the open connection
// until Disconnect. The query editor gets a fresh session. A failed Connect
// (or database switch) leaves the current connection as it was. A
// successful Connect is added to Recent.
func (s *Service) Connect(cfg Config) (ConnectionInfo, error) {
	if err := cfg.validate(); err != nil {
		return ConnectionInfo{}, err
	}
	c, err := openClient(cfg)
	if err != nil {
		return ConnectionInfo{}, err
	}
	info, err := hello(c, cfg)
	if err != nil {
		c.close()
		return ConnectionInfo{}, err
	}

	s.stopRunningQuery()
	s.queryMu.Lock()
	defer s.queryMu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeLocked()
	s.client = c
	s.info = &info
	s.cfg = cfg
	s.session = newID()
	s.sessionUsed = false
	s.generation++

	s.recordRecent(cfg) // best effort: a failed write doesn't fail the connect
	reopen.Keep(reopenName, cfg)
	return info, nil
}

// reopenName is ClickHouse's entry in the connections SpyDB reopens (reopen).
const reopenName = "clickhouse"

// Reopen connects again to the database that was open when SpyDB quit
// (reopen): nil when none was. When a connection is open (the window
// reloaded), it is that one. A failed connect keeps the entry, so the next
// start tries again.
func (s *Service) Reopen() (*ConnectionInfo, error) {
	if info := s.ActiveConnection(); info != nil {
		return info, nil
	}
	var cfg Config
	if !reopen.Entry(reopenName, &cfg) {
		return nil, nil
	}
	info, err := s.Connect(cfg)
	if err != nil {
		return nil, fmt.Errorf("Couldn't reopen ClickHouse %s:%d/%s: %s", cfg.Host, cfg.Port, cfg.Database, err.Error())
	}
	return &info, nil
}

// SwitchDatabase connects to another database on the same server, with the
// same login. If it fails, the current connection stays open.
func (s *Service) SwitchDatabase(database string) (ConnectionInfo, error) {
	s.mu.Lock()
	cfg := s.cfg
	connected := s.client != nil
	s.mu.Unlock()
	if !connected {
		return ConnectionInfo{}, errors.New("Not connected.")
	}
	cfg.Database = database
	return s.Connect(cfg)
}

// ListDatabases returns the databases on the server (the user sees the ones
// it may), without the two INFORMATION_SCHEMA views of the catalog.
func (s *Service) ListDatabases() ([]string, error) {
	c, err := s.connected()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()
	rows, _, err := c.rows(ctx, request{sql: "SELECT name FROM system.databases WHERE name NOT IN ('INFORMATION_SCHEMA', 'information_schema') ORDER BY name"})
	if err != nil {
		return nil, toQueryError(err)
	}
	names := make([]string, 0, len(rows))
	for _, row := range rows {
		if row[0] != nil {
			names = append(names, *row[0])
		}
	}
	return names, nil
}

// Disconnect stops a running query and forgets the open connection. It
// does nothing if none is open.
// The next start opens nothing for ClickHouse (reopen).
func (s *Service) Disconnect() {
	reopen.Forget(reopenName)
	s.disconnect()
}

// disconnect is Disconnect without forgetting the connection: SpyDB quits,
// and its next start reopens it.
func (s *Service) disconnect() {
	s.stopRunningQuery()
	s.queryMu.Lock() // wait for the stopped query to return
	defer s.queryMu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeLocked()
}

// stopRunningQuery cancels the running query, if any, without waiting for it.
func (s *Service) stopRunningQuery() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cancelQuery != nil {
		s.cancelQuery()
	}
}

// ActiveConnection returns the open connection, or nil when disconnected.
// The frontend calls it on load, since a page reload doesn't reset the Go side.
func (s *Service) ActiveConnection() *ConnectionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.info == nil {
		return nil
	}
	info := *s.info
	return &info
}

// ConnectionPassword is the password of the open connection ("" if it has
// none), for Copy connection string with password. The frontend asks for it
// only for that copy. Never log it.
func (s *Service) ConnectionPassword() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.client == nil {
		return "", errors.New("Not connected.")
	}
	return s.cfg.Password, nil
}

// ServiceShutdown is called by Wails when the app quits.
func (s *Service) ServiceShutdown() error {
	s.disconnect()
	return nil
}

// connected is the open client, or an error.
func (s *Service) connected() (*client, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.client == nil {
		return nil, errors.New("Not connected.")
	}
	return s.client, nil
}

// closeLocked forgets the connection. The caller holds queryMu and mu.
// Nothing is open on the server: HTTP keeps no connection, and the editor's
// session dies on its own (sessionSeconds after its last query).
func (s *Service) closeLocked() {
	if s.client != nil {
		s.client.close()
	}
	s.client = nil
	s.info = nil
	s.cfg = Config{}
	s.session = ""
	s.sessionUsed = false
	// s.runs stays: each connection's tabs stay open while another one is in
	// use, and their results page from here when you switch back. Closing a
	// tab frees its rows (ForgetRun).
}

// catalogContext is a context for a quick catalog query.
func catalogContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithTimeout(ctx, connectTimeout)
}
