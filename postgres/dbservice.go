// Package postgres is SpyDB's Postgres side: connecting, running SQL,
// table pages, saving edits, import and export. The app's screens call it
// through DBService.
package postgres

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/anujkaushik1/SpyDB/findvalue"
	"github.com/anujkaushik1/SpyDB/reopen"
	"github.com/anujkaushik1/SpyDB/sshtunnel"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgconn/ctxwatch"
	"github.com/jackc/pgx/v5/pgxpool"
)

const connectTimeout = 30 * time.Second // to reach Postgres and say hello; then it fails, not hangs

// How many connections SpyDB keeps to a Postgres server. A connection is a
// whole server process and a slot of max_connections, often on a shared or
// production server, so SpyDB holds as few as it can:
//   - at rest, one: the SQL editor's, held from Connect to Disconnect (its
//     session keeps SET, temp tables and transactions between queries);
//   - while tabs load (rows, columns, foreign keys, triggers, the sidebar),
//     up to maxPoolConns-1 more, shared; a further call waits for one;
//   - a shared connection unused for poolIdleTime closes, so the count goes
//     back to one about a minute after the last load.
//
// pgxpool's own defaults would allow one connection per CPU (10 on a 10-core
// Mac) and keep each idle one for 30 minutes.
const maxPoolConns = 4

// Package variables, not constants, so a test can wait seconds, not minutes.
var (
	poolIdleTime    = time.Minute
	poolHealthCheck = 15 * time.Second // how often the pool closes connections idle too long
)

// DBService holds the open connection between Connect and Disconnect.
type DBService struct {
	// queryMu lets one query run at a time on editor: a single Postgres
	// connection can't run two at once. Always lock queryMu before mu.
	queryMu sync.Mutex

	// mu guards the fields below. Wails runs each frontend call on its own
	// goroutine, so two calls can touch them at the same time.
	mu          sync.Mutex
	pool        *pgxpool.Pool
	tunnel      *sshtunnel.Tunnel // the SSH connection pool's connections go through, or nil
	editor      *pgxpool.Conn     // the query editor's connection, held until Disconnect
	editorLoss  string            // what editor's session holds that a new connection wouldn't (see reconnect.go)
	editorPath  string            // the search_path SET in editor's session, or "": table tabs save with it too (beginRowWrite)
	info        *ConnectionInfo
	cancelQuery context.CancelFunc    // stops the running query, if any
	runs        map[string]*storedRun // latest RunQuery rows per query tab, for FetchRows (see closeLocked)
	runSeq      int                   // last RunID handed out
	cfg         DBConfig              // settings of the open connection, for SwitchDatabase
	generation  uint64                // counts connections opened; rows read over one save only over it (EditTarget.Conn)

	fileMu sync.Mutex // guards connections.json (see connections.go)

	searchSlots findvalue.Slots // Find a value: at most findvalue.Parallel of its queries at once (valuesearch.go)
}

// ConnectionInfo describes an open (or just tested) connection.
type ConnectionInfo struct {
	Host          string `json:"host"`
	Port          int    `json:"port"`
	User          string `json:"user"`
	Database      string `json:"database"`
	ServerVersion string `json:"serverVersion"`
	HasPassword   bool   `json:"hasPassword"` // the connection was made with a password (Copy connection string with password)
	SSLMode       string `json:"sslMode"`     // as asked ("" is prefer), for Copy connection string
	TLS           string `json:"tls"`         // "TLS 1.3" when the connection is encrypted, "" when it isn't
	SSH           string `json:"ssh"`         // "user@host" of the SSH tunnel, or ""
	HostKey       string `json:"hostKey"`     // the SSH server's key (SHA256:…) when it was met for the first time
}

// ServerConnections is the list of client connections on the server.
type ServerConnections struct {
	MaxConnections int                `json:"maxConnections"`
	Connections    []ServerConnection `json:"connections"`
}

// ServerConnection is one row of pg_stat_activity.
type ServerConnection struct {
	PID              int    `json:"pid"`
	User             string `json:"user"`
	Database         string `json:"database"`
	Client           string `json:"client"` // "host:port", "local socket", or "" if hidden
	Application      string `json:"application"`
	State            string `json:"state"` // active, idle, idle in transaction, ...
	ConnectedSeconds int    `json:"connectedSeconds"`
	Query            string `json:"query"`     // current query, or the last one if idle
	IsCurrent        bool   `json:"isCurrent"` // the connection running this list query
}

// Client backends only (no autovacuum, checkpointer, ...). Without superuser or
// pg_read_all_stats, other users' rows show NULLs or "<insufficient privilege>".
const activityQuery = `
SELECT pid,
       coalesce(usename, ''),
       coalesce(datname, ''),
       CASE WHEN client_port = -1 THEN 'local socket'
            WHEN client_addr IS NULL THEN ''
            ELSE host(client_addr) || ':' || client_port END,
       coalesce(application_name, ''),
       coalesce(state, ''),
       coalesce(extract(epoch FROM now() - backend_start)::int, 0),
       coalesce(left(query, 500), ''),
       pid = pg_backend_pid()
FROM pg_stat_activity
WHERE backend_type = 'client backend'
ORDER BY pid = pg_backend_pid() DESC, coalesce(state, '') = 'active' DESC, backend_start`

// DefaultConfig returns the values that pre-fill the connection form.
func (s *DBService) DefaultConfig() (DBConfig, error) {
	return loadDBConfig()
}

// TestConnection opens a connection with cfg, runs SELECT 1 and closes it again.
// A nil error means the database is reachable; the error text is shown in the UI.
func (s *DBService) TestConnection(cfg DBConfig) (string, error) {
	if err := cfg.validate(); err != nil {
		return "", err
	}

	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()

	conn, tunnel, done, err := connectOnce(ctx, cfg)
	if err != nil {
		return "", &ConnectionError{Summary: describeConnectError(err, cfg), Detail: err.Error()}
	}
	defer done()

	info, err := selectOne(ctx, conn)
	if err != nil {
		return "", err
	}
	if tunnel != nil {
		info.SSH, info.HostKey = tunnel.Via(), tunnel.NewHostKey()
	}
	return fmt.Sprintf("Connected to %s on %s:%d as %s", info.Database, info.Host, info.Port, info.User) + securityNote(info), nil
}

// securityNote is the end of Test's message: how the connection is made
// (", over TLS 1.3, through ubuntu@bastion") and a first-seen SSH host key.
func securityNote(info ConnectionInfo) string {
	note := ", without TLS"
	if info.TLS != "" {
		note = ", over " + info.TLS
	}
	if info.SSH != "" {
		note += ", through " + info.SSH
	}
	if info.HostKey != "" {
		note += ". First connection to this SSH server: SpyDB keeps its key " + info.HostKey + " and refuses a different one later"
	}
	return note
}

// Connect opens a connection pool with cfg and keeps it open until Disconnect.
// It also takes one connection out of the pool for the query editor, so every
// RunQuery uses the same session. The new connection is opened before any
// open one is closed, so a failed Connect (or database switch) leaves the
// current connection as it was. A successful Connect is added to Recent.
func (s *DBService) Connect(cfg DBConfig) (ConnectionInfo, error) {
	if err := cfg.validate(); err != nil {
		return ConnectionInfo{}, err
	}
	opened, err := openConnection(cfg)
	if err != nil {
		return ConnectionInfo{}, err
	}

	// Swap it in: stop a running query, hold queryMu so none starts, close the old one.
	s.stopRunningQuery()
	s.queryMu.Lock()
	defer s.queryMu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeLocked()
	s.pool = opened.pool
	s.tunnel = opened.tunnel
	s.editor = opened.editor
	s.info = &opened.info
	s.cfg = cfg
	s.generation++

	s.recordRecent(cfg) // best effort: a failed write doesn't fail the connect
	reopen.Keep(reopenName, cfg)
	return opened.info, nil
}

// reopenName is Postgres's entry in the connections SpyDB reopens (reopen).
const reopenName = "postgres"

// Reopen connects again to the database that was open when SpyDB quit
// (reopen): nil when none was. When a connection is open (the window
// reloaded), it is that one. A failed connect keeps the entry, so the next
// start tries again (a VPN that was off, a server that was down).
func (s *DBService) Reopen() (*ConnectionInfo, error) {
	if info := s.ActiveConnection(); info != nil {
		return info, nil
	}
	var cfg DBConfig
	if !reopen.Entry(reopenName, &cfg) {
		return nil, nil
	}
	info, err := s.Connect(cfg)
	if err != nil {
		return nil, fmt.Errorf("Couldn't reopen %s@%s:%d/%s: %s", cfg.User, cfg.Host, cfg.Port, cfg.Database, err.Error())
	}
	return &info, nil
}

// SwitchDatabase reconnects to another database on the same server, with the
// same login. If it fails, the current connection stays open.
func (s *DBService) SwitchDatabase(database string) (ConnectionInfo, error) {
	s.mu.Lock()
	cfg := s.cfg
	connected := s.pool != nil
	s.mu.Unlock()
	if !connected {
		return ConnectionInfo{}, errors.New("Not connected.")
	}
	cfg.Database = database
	return s.Connect(cfg)
}

// ListDatabases returns the databases on the server that the user can connect to.
func (s *DBService) ListDatabases() ([]string, error) {
	s.mu.Lock()
	pool := s.pool
	s.mu.Unlock()
	if pool == nil {
		return nil, errors.New("Not connected.")
	}
	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()

	rows, err := pool.Query(ctx, `
		SELECT datname FROM pg_database
		WHERE datallowconn AND NOT datistemplate AND has_database_privilege(datname, 'CONNECT')
		ORDER BY datname`)
	if err != nil {
		return nil, toQueryError(err)
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

type openedConnection struct {
	pool   *pgxpool.Pool
	tunnel *sshtunnel.Tunnel // nil without SSH
	editor *pgxpool.Conn
	info   ConnectionInfo
}

// openConnection creates the pool for cfg, takes the editor's connection from
// it and checks it with SELECT 1. It touches no DBService state.
func openConnection(cfg DBConfig) (*openedConnection, error) {
	poolCfg, err := pgxpool.ParseConfig(cfg.connString())
	if err != nil {
		return nil, &ConnectionError{Summary: describeConnectError(err, cfg), Detail: err.Error()}
	}
	// See maxPoolConns. MinConns stays 0: the editor's connection, held from
	// here to Disconnect, is the one kept open. (MinConns 1 made pgxpool open
	// one more in the background while Acquire opened the editor's: two at
	// Connect, the spare idle for MaxConnIdleTime.)
	poolCfg.MaxConns = maxPoolConns
	poolCfg.MinConns = 0
	poolCfg.MaxConnIdleTime = poolIdleTime
	poolCfg.HealthCheckPeriod = poolHealthCheck
	// When a query's context is cancelled, ask Postgres to stop the query so
	// the connection stays usable. pgx's default closes the connection instead.
	poolCfg.ConnConfig.BuildContextWatcherHandler = func(c *pgconn.PgConn) ctxwatch.Handler {
		return &pgconn.CancelRequestContextWatcherHandler{Conn: c, DeadlineDelay: 5 * time.Second}
	}

	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()

	tunnel, err := openTunnel(ctx, cfg)
	if err != nil {
		return nil, &ConnectionError{Summary: describeConnectError(err, cfg), Detail: err.Error()}
	}
	closeTunnel := func() {
		if tunnel != nil {
			tunnel.Close()
		}
	}
	if tunnel != nil {
		throughTunnel(&poolCfg.ConnConfig.Config, tunnel)
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		closeTunnel()
		return nil, err
	}
	editor, err := pool.Acquire(ctx)
	if err != nil {
		pool.Close()
		closeTunnel()
		return nil, &ConnectionError{Summary: describeConnectError(err, cfg), Detail: err.Error()}
	}
	info, err := selectOne(ctx, editor.Conn())
	if err != nil {
		editor.Release()
		pool.Close()
		closeTunnel()
		return nil, err
	}
	info.HasPassword = cfg.Password != ""
	info.SSLMode = cfg.SSLMode
	if tunnel != nil {
		info.SSH, info.HostKey = tunnel.Via(), tunnel.NewHostKey()
	}
	return &openedConnection{pool: pool, tunnel: tunnel, editor: editor, info: info}, nil
}

// Disconnect stops a running query and closes the open connection. It does
// nothing if none is open.
// The next start opens nothing for Postgres (reopen).
func (s *DBService) Disconnect() {
	reopen.Forget(reopenName)
	s.disconnect()
}

// disconnect is Disconnect without forgetting the connection: SpyDB quits,
// and its next start reopens it.
func (s *DBService) disconnect() {
	s.stopRunningQuery()
	s.queryMu.Lock() // wait for the stopped query to return
	defer s.queryMu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeLocked()
}

// stopRunningQuery cancels the running query, if any, without waiting for it.
func (s *DBService) stopRunningQuery() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cancelQuery != nil {
		s.cancelQuery()
	}
}

// ActiveConnection returns the open connection, or nil when disconnected. The
// frontend calls it on load, since a page reload doesn't reset the Go side.
func (s *DBService) ActiveConnection() *ConnectionInfo {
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
func (s *DBService) ConnectionPassword() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pool == nil {
		return "", errors.New("Not connected.")
	}
	return s.cfg.Password, nil
}

// ActiveConnections lists the server's client connections. When connected it
// uses the open pool and ignores cfg; otherwise, like TestConnection, it opens
// a temporary connection with cfg and closes it afterwards.
func (s *DBService) ActiveConnections(cfg DBConfig) (ServerConnections, error) {
	// Hold the lock only to read s.pool. The pool itself is safe to use from
	// many goroutines, so the query runs without blocking Connect/Disconnect.
	// If Disconnect closes the pool meanwhile, the query returns an error.
	s.mu.Lock()
	pool := s.pool
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()

	if pool != nil {
		return listConnections(ctx, pool)
	}

	if err := cfg.validate(); err != nil {
		return ServerConnections{}, err
	}
	conn, _, done, err := connectOnce(ctx, cfg)
	if err != nil {
		return ServerConnections{}, &ConnectionError{Summary: describeConnectError(err, cfg), Detail: err.Error()}
	}
	defer done()
	return listConnections(ctx, conn)
}

// querier is the part of *pgxpool.Pool and *pgx.Conn that listConnections uses.
type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func listConnections(ctx context.Context, q querier) (ServerConnections, error) {
	result := ServerConnections{Connections: []ServerConnection{}}
	if err := q.QueryRow(ctx, "SELECT current_setting('max_connections')::int").Scan(&result.MaxConnections); err != nil {
		return ServerConnections{}, err
	}

	rows, err := q.Query(ctx, activityQuery)
	if err != nil {
		return ServerConnections{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var c ServerConnection
		if err := rows.Scan(&c.PID, &c.User, &c.Database, &c.Client, &c.Application,
			&c.State, &c.ConnectedSeconds, &c.Query, &c.IsCurrent); err != nil {
			return ServerConnections{}, err
		}
		result.Connections = append(result.Connections, c)
	}
	if err := rows.Err(); err != nil {
		return ServerConnections{}, err
	}
	return result, nil
}

// ServiceShutdown is called by Wails when the app quits.
func (s *DBService) ServiceShutdown() error {
	s.disconnect()
	return nil
}

// closeLocked returns the editor connection and closes the pool. The caller
// must hold queryMu (so no query is using editor) and mu.
func (s *DBService) closeLocked() {
	if s.editor != nil {
		// Closed, not handed back to the pool: until the pool closes, a save,
		// delete or table page could take it and run with whatever the editor
		// SET (a role, session_replication_role = replica turning foreign keys
		// off…). A lost one may also still be closing (see liveEditor).
		conn := s.editor.Hijack()
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		conn.Close(ctx)
		cancel()
	}
	if s.pool != nil {
		// In the background: after the network changed, pgx can take up to a
		// minute to finish closing the pool's silent connections, and nothing
		// needs to wait for that (no one can reach this pool any more). The
		// tunnel closes after it, so each connection can say goodbye first.
		pool, tunnel := s.pool, s.tunnel
		go func() {
			pool.Close()
			if tunnel != nil {
				tunnel.Close()
			}
		}()
	}
	s.tunnel = nil
	s.editor = nil
	s.editorLoss = ""
	s.editorPath = ""
	s.pool = nil
	s.info = nil
	s.cfg = DBConfig{}
	// s.runs stays: each connection's tabs stay open while another one is in
	// use, and their results page from here when you switch back. Closing a
	// tab frees its rows (ForgetRun).
}

// selectOne runs SELECT 1 on conn and describes the connection.
func selectOne(ctx context.Context, conn *pgx.Conn) (ConnectionInfo, error) {
	var one int
	if err := conn.QueryRow(ctx, "SELECT 1").Scan(&one); err != nil {
		return ConnectionInfo{}, &ConnectionError{Summary: "Connected, but SELECT 1 failed.", Detail: err.Error()}
	}
	pg := conn.Config()
	return ConnectionInfo{
		Host:          pg.Host,
		Port:          int(pg.Port),
		User:          pg.User,
		Database:      pg.Database,
		ServerVersion: conn.PgConn().ParameterStatus("server_version"),
		TLS:           tlsVersion(conn),
	}, nil
}
